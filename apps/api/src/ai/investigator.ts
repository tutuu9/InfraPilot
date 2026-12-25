import {
  AI_PROVIDER_LABELS,
  type AiProviderName,
  type AiReport,
  type AiStatus,
  AiTurn,
  type AiUsage,
  type EvidenceItem,
  type InvestigationKind,
  type InvestigationStep,
  type ValidatedReport,
} from '@infrapilot/contracts';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Actions } from '../actions/actions.js';
import { Incidents } from '../alerts/incidents.js';
import { CONFIG, type Config } from '../common/config.js';
import { Db } from '../common/db.js';
import { ApiException, conflict } from '../common/errors.js';
import { Jobs } from '../common/jobs.js';
import { redactor, truncate } from '../common/text.js';
import {
  EvidenceBuilder,
  type Facts,
  incidentWindow,
  lastDays,
  lastMinutes,
  type NewEvidence,
  type Scope,
} from './evidence.js';
import { buildPrompt, SYSTEM_PROMPT } from './prompt.js';
import { type Provider, ProviderError, Providers, type TurnResponse } from './providers.js';
import { ASSISTANT, type ToolContext, ToolError, Tools } from './tools.js';
import { validateReport } from './validate.js';

const MAX_CALLS_PER_TURN = 4;
const TOTAL_LIMIT_MS = 15 * 60_000;

export interface NewInvestigation {
  kind: InvestigationKind;
  serverId: string;
  incidentId?: string | null;
  question?: string | null;
  trigger: 'auto' | 'manual' | 'schedule';
  provider?: string | null;
  createdBy?: string | null;
}

interface Row {
  id: string;
  kind: InvestigationKind;
  server_id: string;
  incident_id: string | null;
  question: string | null;
  trigger: string;
  provider: AiProviderName;
}

@Injectable()
export class Investigator {
  private readonly logger = new Logger('ai');

  constructor(
    private readonly db: Db,
    private readonly jobs: Jobs,
    private readonly providers: Providers,
    private readonly evidence: EvidenceBuilder,
    private readonly tools: Tools,
    private readonly actions: Actions,
    private readonly incidents: Incidents,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async status(): Promise<AiStatus> {
    const [first] = this.providers.all;
    return {
      enabled: first !== undefined,
      defaultProvider: first?.name ?? null,
      providers: this.providers.all.map(({ name, cloud }) => ({
        name,
        label: AI_PROVIDER_LABELS[name],
        cloud,
      })),
      usedToday: await this.usedToday(),
      dailyLimit: this.config.AI_DAILY_LIMIT,
    };
  }

  private async usedToday(): Promise<number> {
    const row = await this.db.one<{ count: number }>(
      "select count(*) as count from investigations where created_at >= date_trunc('day', now(), 'UTC')",
    );
    return row.count;
  }

  /** Checks policy and limits, then queues the work. */
  async create(input: NewInvestigation): Promise<string> {
    const server = await this.db.one<{ local_llm_only: boolean }>(
      'select local_llm_only from servers where id = $1',
      [input.serverId],
    );
    const provider = this.providers.choose(input.provider ?? null, server.local_llm_only);
    if (this.providers.all.length === 0) throw conflict('The assistant is not configured', 'ai_disabled');
    if (provider === 'unknown') throw conflict('This provider is not configured', 'unknown_provider');
    if (provider === 'not_allowed') {
      throw conflict(
        'This server allows only a local model, and none was chosen or configured',
        'local_only',
      );
    }
    if ((await this.usedToday()) >= this.config.AI_DAILY_LIMIT) {
      throw new ApiException(
        429,
        'daily_limit',
        `The daily limit of ${this.config.AI_DAILY_LIMIT} analyses is used up`,
      );
    }
    const row = await this.db.maybe<{ id: string }>(
      `insert into investigations (kind, server_id, incident_id, question, trigger, provider, created_by)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict (incident_id) where status in ('queued', 'running') and incident_id is not null
       do nothing returning id`,
      [
        input.kind,
        input.serverId,
        input.incidentId ?? null,
        input.question ?? null,
        input.trigger,
        provider.name,
        input.createdBy ?? null,
      ],
    );
    if (!row) throw conflict('This incident is already being analysed', 'already_running');
    await this.jobs.investigate(row.id);
    return row.id;
  }

  /** Critical incidents get one analysis by themselves, after a short wait for related signals. */
  async startAutomatic(): Promise<void> {
    if (!this.config.AI_AUTO_INVESTIGATE || this.providers.all.length === 0) return;
    const due = await this.db.query<{ id: string; server_id: string }>(
      `select i.id, i.server_id from incidents i join servers s on s.id = i.server_id and s.archived_at is null
       where i.severity = 'critical' and i.status <> 'resolved' and i.opened_at < now() - interval '30 seconds'
         and i.last_alert_at > now() - interval '1 hour'
         and not exists (select 1 from investigations where incident_id = i.id)`,
    );
    for (const { id, server_id: serverId } of due) {
      try {
        await this.create({ kind: 'incident', serverId, incidentId: id, trigger: 'auto' });
      } catch (error) {
        if (!(error instanceof ApiException)) throw error;
        this.logger.warn(`no automatic analysis of incident ${id}: ${error.message}`);
      }
    }
  }

  /** One report per server and period, at the configured hour. */
  async startScheduled(now = new Date()): Promise<void> {
    if (this.config.AI_REPORT_HOUR === undefined || now.getUTCHours() !== this.config.AI_REPORT_HOUR) return;
    const kinds: InvestigationKind[] = now.getUTCDay() === 1 ? ['weekly'] : ['daily'];
    for (const kind of kinds) {
      const servers = await this.db.query<{ id: string }>(
        `select id from servers s where archived_at is null and last_seen_at > now() - interval '1 day'
           and not exists (select 1 from investigations where server_id = s.id and trigger = 'schedule'
                           and kind = $1 and created_at > now() - interval '12 hours')`,
        [kind],
      );
      for (const { id } of servers) {
        await this.create({ kind, serverId: id, trigger: 'schedule' }).catch((error: Error) =>
          this.logger.warn(`no ${kind} report: ${error.message}`),
        );
      }
    }
  }

  /** Work lost with a crashed worker must not block an incident forever. */
  async recover(): Promise<void> {
    await this.db.query(
      `update investigations set status = 'failed', error = 'The analysis was interrupted', finished_at = now()
       where status = 'running' and started_at < now() - interval '20 minutes'`,
    );
    const queued = await this.db.query<{ id: string }>(
      "select id from investigations where status = 'queued' and created_at < now() - interval '1 minute'",
    );
    for (const { id } of queued) await this.jobs.investigate(id);
  }

  async run(id: string): Promise<void> {
    const row = await this.db.maybe<Row>(
      `update investigations set status = 'running', started_at = now() where id = $1 and status = 'queued'
       returning id, kind, server_id, incident_id, question, trigger, provider`,
      [id],
    );
    if (!row) return;
    const provider = this.providers.get(row.provider);
    try {
      if (!provider) throw new ProviderError('this provider is no longer configured');
      const scope = await this.scope(row);
      const report = await new Session(
        row,
        scope,
        provider,
        this.config,
        this.db,
        this.evidence,
        this.tools,
      ).run();
      if (row.kind === 'incident') await this.propose(row, report);
      else report.proposed_actions = [];
      await this.db.query(
        "update investigations set status = 'succeeded', report = $2, finished_at = now() where id = $1",
        [id, JSON.stringify(report)],
      );
      await this.announce(row, report);
    } catch (error) {
      const expected = error instanceof ProviderError;
      const message = expected ? truncate(error.message, 500) : 'internal error, see the worker log';
      if (!expected) this.logger.error(`investigation ${id}: ${(error as Error).stack ?? error}`);
      await this.db.query(
        "update investigations set status = 'failed', error = $2, finished_at = now() where id = $1",
        [id, message],
      );
      if (row.incident_id) {
        await this.incidents.record(
          this.db,
          row.incident_id,
          'investigation',
          `AI analysis failed: ${message}`,
        );
      }
    }
  }

  private async scope(row: Row): Promise<Scope> {
    const base = { serverId: row.server_id, incidentId: row.incident_id };
    if (row.incident_id) {
      const incident = await this.db.one<{ opened_at: Date; resolved_at: Date | null }>(
        'select opened_at, resolved_at from incidents where id = $1',
        [row.incident_id],
      );
      return { ...base, ...incidentWindow(incident.opened_at, incident.resolved_at) };
    }
    if (row.kind === 'question') return { ...base, ...lastMinutes(120) };
    return { ...base, ...lastDays(row.kind === 'daily' ? 1 : 7) };
  }

  /** Suggestions become proposals only if the agent's own configuration allows them. */
  private async propose(row: Row, report: ValidatedReport): Promise<void> {
    for (const suggestion of report.proposed_actions) {
      if (report.injection_suspected) {
        suggestion.note = 'Not offered for approval because the data looks manipulated.';
        continue;
      }
      try {
        const action =
          suggestion.kind === 'image_prune'
            ? {
                kind: suggestion.kind,
                imageIds: (await this.actions.unusedImages(row.server_id, null))
                  .slice(0, 100)
                  .map((i) => i.id),
              }
            : { kind: suggestion.kind, container: suggestion.container };
        suggestion.actionId = await this.actions.propose(action, {
          origin: 'assistant',
          actor: ASSISTANT,
          serverId: row.server_id,
          incidentId: row.incident_id,
          investigationId: row.id,
          reason: suggestion.reason || 'Suggested by the assistant',
        });
      } catch (error) {
        suggestion.note =
          error instanceof ApiException ? error.message : 'This is not possible on this server.';
      }
    }
  }

  private async announce(row: Row, report: ValidatedReport): Promise<void> {
    if (!row.incident_id) return;
    await this.incidents.record(this.db, row.incident_id, 'investigation', `AI analysis: ${report.headline}`);
    if (row.trigger !== 'auto') return;
    const payload = { headline: report.headline, confidence: report.confidence };
    const id = await this.incidents.enqueue(this.db, row.incident_id, 'ai_report_ready', row.id, payload);
    if (id) await this.incidents.dispatch([{ id, delayMs: 0 }]);
  }
}

/** One conversation: evidence, turns, tool calls, report. */
class Session {
  private readonly evidence: EvidenceItem[] = [];
  private readonly steps: InvestigationStep[] = [];
  private readonly usage: AiUsage = { inputTokens: 0, outputTokens: 0, costUsd: null };
  private readonly answered = new Map<string, string>();
  private readonly context: ToolContext;
  private readonly deadline = Date.now() + TOTAL_LIMIT_MS;

  constructor(
    private readonly row: Row,
    private readonly scope: Scope,
    private readonly provider: Provider,
    private readonly config: Config,
    private readonly db: Db,
    private readonly builder: EvidenceBuilder,
    private readonly tools: Tools,
  ) {
    this.context = { serverId: row.server_id, incidentId: row.incident_id, diagnosticsUsed: 0 };
  }

  async run(): Promise<ValidatedReport> {
    const { kind } = this.row;
    const pack =
      kind === 'incident'
        ? await this.builder.forIncident(this.scope)
        : kind === 'question'
          ? await this.builder.forQuestion(this.scope)
          : await this.builder.forReport(this.scope);
    for (const item of pack) this.add(item);
    // Saved before the first model call: the evidence stays useful when the provider is down.
    await this.save();
    const facts = await this.builder.facts(this.scope);

    for (let turn = 1; turn <= this.config.AI_MAX_STEPS; turn++) {
      const turnsLeft = this.config.AI_MAX_STEPS - turn + 1;
      const report = await this.turn(turn, turnsLeft, facts);
      await this.save();
      if (report) return validateReport(report, this.evidence);
      if (Date.now() > this.deadline) throw new ProviderError('the analysis took too long');
    }
    throw new ProviderError('the model did not reach a conclusion within its turns');
  }

  private async turn(index: number, turnsLeft: number, facts: Facts): Promise<AiReport | null> {
    const started = Date.now();
    let complaint: string | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const prompt = buildPrompt({
        kind: this.row.kind,
        question: this.row.question && redactor.redact(this.row.question),
        evidence: this.evidence,
        steps: this.steps,
        turnsLeft,
        complaint,
        maxChars: this.provider.maxChars - SYSTEM_PROMPT.length,
      });
      const response = await this.provider.turn({
        system: SYSTEM_PROMPT,
        prompt,
        context: { kind: this.row.kind, evidence: this.evidence, steps: this.steps, facts },
      });
      this.count(response);
      const parsed = AiTurn.safeParse(response.output);
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        complaint = `it does not match the schema (${issue.path.join('.') || 'root'}: ${issue.message}).`;
        continue;
      }
      const { action, report, tool_calls: calls, thought_summary: thought } = parsed.data;
      if (action === 'final' && report) return report;
      if (action === 'final') {
        complaint = 'action is "final" but report is null.';
        continue;
      }
      if (turnsLeft === 1) {
        complaint = 'there are no turns left for tools; give the final report now.';
        continue;
      }
      if (calls.length === 0) {
        complaint = 'action is "call_tools" but tool_calls is empty.';
        continue;
      }
      const used: InvestigationStep['tools'] = [];
      for (const call of calls.slice(0, MAX_CALLS_PER_TURN)) used.push(await this.call(call));
      this.steps.push({
        index,
        thought: truncate(redactor.redact(thought), 500),
        tools: used,
        durationMs: Date.now() - started,
      });
      return null;
    }
    throw new ProviderError(`the model gave an unusable reply twice: ${complaint}`);
  }

  private async call(call: AiTurn['tool_calls'][number]): Promise<InvestigationStep['tools'][number]> {
    const entry = { name: call.tool, args: {} as Record<string, unknown>, evidenceId: null, error: null };
    try {
      const args = Tools.arguments(call);
      entry.args = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
      const key = `${call.tool} ${JSON.stringify(entry.args)}`;
      const earlier = this.answered.get(key);
      if (earlier) return { ...entry, evidenceId: earlier };
      const id = this.add(await this.tools.run(call.tool, args, this.context));
      this.answered.set(key, id);
      return { ...entry, evidenceId: id };
    } catch (error) {
      // Bad arguments and refusals go back to the model; anything else is a bug and stops the run.
      if (error instanceof ToolError) return { ...entry, error: error.message };
      if (error instanceof ApiException) return { ...entry, error: error.message };
      throw error;
    }
  }

  private add(item: NewEvidence): string {
    const id = `E${this.evidence.length + 1}`;
    this.evidence.push({ id, ...item });
    return id;
  }

  private count({ model, usage }: TurnResponse): void {
    this.model = model ?? this.model;
    this.usage.inputTokens += usage.inputTokens;
    this.usage.outputTokens += usage.outputTokens;
    if (usage.costUsd !== null) this.usage.costUsd = (this.usage.costUsd ?? 0) + usage.costUsd;
  }
  private model: string | null = null;

  private async save(): Promise<void> {
    await this.db.query(
      'update investigations set evidence = $2, steps = $3, usage = $4, model = $5 where id = $1',
      [
        this.row.id,
        JSON.stringify(this.evidence),
        JSON.stringify(this.steps),
        JSON.stringify(this.usage),
        this.model,
      ],
    );
  }
}
