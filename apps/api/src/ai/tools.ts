import {
  type AiToolCall,
  type AiToolName,
  DIAGNOSTIC_NAMES,
  DIAGNOSTICS,
  type DiagnosticName,
  isMetricName,
  LOG_LEVELS,
  METRIC_NAMES,
  metricDefinition,
} from '@infrapilot/contracts';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Commands } from '../agent/commands.js';
import { formatValue } from '../alerts/conditions.js';
import { type Actor, Audit } from '../common/audit.js';
import { Db } from '../common/db.js';
import { truncate } from '../common/text.js';
import { Metrics } from '../metrics/metrics.js';
import { Servers } from '../servers/servers.js';
import { EvidenceBuilder, evidenceItem, lastMinutes, type NewEvidence } from './evidence.js';

export const ASSISTANT: Actor = { id: null, label: 'assistant', ip: null };
const MAX_DIAGNOSTICS = 5;

/** What each tool may look at is fixed here. The server is not an argument the model can choose. */
export interface ToolContext {
  serverId: string;
  incidentId: string | null;
  diagnosticsUsed: number;
}

/** Shown to the model, so it can correct itself. */
export class ToolError extends Error {}

const minutes = z.number().int().min(5).max(1440);
const text = z.string().trim().min(1).max(200);
const limit = z.number().int().min(1).max(100);

const ARGS = {
  get_metric: z.object({ metric: text, subject: text.nullable(), minutes: minutes.nullable() }),
  list_services: z.object({}),
  list_checks: z.object({}),
  list_backups: z.object({}),
  search_logs: z.object({
    query: text.nullable(),
    level: z.enum(LOG_LEVELS).nullable(),
    subject: text.nullable(),
    minutes: minutes.nullable(),
    limit: limit.nullable(),
  }),
  list_events: z.object({ minutes: minutes.nullable() }),
  past_incidents: z.object({}),
  run_diagnostic: z.object({ diagnostic: text, subject: text.nullable(), limit: limit.nullable() }),
} satisfies Record<AiToolName, z.ZodObject>;

export const TOOL_GUIDE = `
- get_metric: metric (required, one of: ${METRIC_NAMES.join(', ')}), subject (mount, container, check or interface; null for all), minutes (5-1440).
- list_services, list_checks, list_backups, past_incidents: no arguments.
- search_logs: query (plain substring), level (minimum: ${LOG_LEVELS.join(', ')}), subject (log source), minutes, limit (max 100).
- list_events: minutes.
- run_diagnostic: read-only check on the live server. diagnostic is one of:
  top_processes (subject "cpu" or "memory"), filesystem_usage, socket_states, container_state (subject = container),
  container_logs (subject = container, limit = lines), run_check (subject = check id), directory_sizes (subject = directory id).
Set every argument a tool does not use to null.`.trim();

@Injectable()
export class Tools {
  constructor(
    private readonly db: Db,
    private readonly evidence: EvidenceBuilder,
    private readonly metrics: Metrics,
    private readonly servers: Servers,
    private readonly commands: Commands,
    private readonly audit: Audit,
  ) {}

  /** Keeps only the arguments the tool knows, checked and typed. */
  static arguments(call: AiToolCall): Record<string, unknown> {
    const parsed = ARGS[call.tool].safeParse(call);
    if (parsed.success) return parsed.data;
    const issue = parsed.error.issues[0]!;
    throw new ToolError(`${issue.path.join('.')}: ${issue.message}`);
  }

  async run(tool: AiToolName, raw: Record<string, unknown>, context: ToolContext): Promise<NewEvidence> {
    const { serverId, incidentId } = context;
    switch (tool) {
      case 'list_services':
        return present(
          await this.evidence.services(serverId),
          'The server reports no containers or services',
        );
      case 'list_checks':
        return present(await this.evidence.checks(serverId), 'No checks are configured');
      case 'list_backups':
        return present(await this.evidence.backups(serverId), 'No backups are monitored');
      case 'past_incidents':
        return present(
          await this.evidence.pastIncidents({ serverId, incidentId, ...lastMinutes(1) }),
          'There are no earlier incidents',
        );
      case 'list_events': {
        const args = ARGS.list_events.parse(raw);
        const range = lastMinutes(args.minutes ?? 120);
        return present(await this.evidence.events({ serverId, incidentId, ...range }, 80), 'Nothing changed');
      }
      case 'get_metric':
        return this.metric(serverId, ARGS.get_metric.parse(raw));
      case 'search_logs':
        return this.logs(serverId, ARGS.search_logs.parse(raw));
      case 'run_diagnostic':
        return this.diagnostic(context, ARGS.run_diagnostic.parse(raw));
    }
  }

  private async metric(serverId: string, args: z.output<typeof ARGS.get_metric>): Promise<NewEvidence> {
    if (!isMetricName(args.metric)) throw new ToolError(`unknown metric "${truncate(args.metric, 60)}"`);
    const { from, to } = lastMinutes(args.minutes ?? 60);
    const data = await this.metrics.range(serverId, {
      names: [args.metric],
      from,
      to,
      points: 30,
      ...(args.subject ? { subject: args.subject } : {}),
    });
    if (data.series.length === 0) throw new ToolError('no data for this metric, subject and period');
    const { title, unit } = metricDefinition(args.metric);
    const lines = data.series.slice(0, 12).map((s) => {
      const points = s.avg.flatMap((v, i) =>
        v === null
          ? []
          : [`${new Date(data.ts[i]! * 1000).toISOString().slice(11, 16)}=${formatValue(v, unit)}`],
      );
      const peak = Math.max(...s.max.filter((v) => v !== null));
      return `${s.subject ?? 'server'}: peak ${formatValue(peak, unit)}; ${points.join(' ')}`;
    });
    return evidenceItem('metric', `${title}, one value per ${data.stepSeconds} s (UTC)`, lines, false);
  }

  private async logs(serverId: string, args: z.output<typeof ARGS.search_logs>): Promise<NewEvidence> {
    const { items } = await this.servers.logs(serverId, {
      ...lastMinutes(args.minutes ?? 60),
      limit: args.limit ?? 50,
      ...(args.query ? { q: args.query } : {}),
      ...(args.level ? { level: args.level } : {}),
      ...(args.subject ? { source: args.subject } : {}),
    });
    const lines = items
      .reverse()
      .map(
        (l) =>
          `${(l.ts as Date).toISOString().slice(5, 19).replace('T', ' ')} ${l.level} ${l.source}: ${truncate(String(l.message), 500)}${Number(l.count) > 1 ? ` (${l.count}x)` : ''}`,
      );
    if (lines.length === 0) throw new ToolError('no matching log lines');
    return evidenceItem('logs', 'Log lines, oldest first', lines, true);
  }

  private async diagnostic(
    context: ToolContext,
    args: z.output<typeof ARGS.run_diagnostic>,
  ): Promise<NewEvidence> {
    const name = DIAGNOSTIC_NAMES.find((n) => n === args.diagnostic);
    if (!name) throw new ToolError(`unknown diagnostic; use one of ${DIAGNOSTIC_NAMES.join(', ')}`);
    if (context.diagnosticsUsed >= MAX_DIAGNOSTICS)
      throw new ToolError('no live diagnostics left, use stored data');
    const agent = await this.db.maybe<{ allowed: string[]; online: boolean }>(
      `select array(select jsonb_array_elements_text(capabilities->'diagnostics')) as allowed, s.status = 'online' as online
       from agents a join servers s on s.id = a.server_id where a.server_id = $1 and a.revoked_at is null`,
      [context.serverId],
    );
    if (!agent?.online) throw new ToolError('the server is offline, only stored data is available');
    if (!agent.allowed.includes(name)) throw new ToolError('the agent does not offer this diagnostic');
    const params = diagnosticParams(name, args.subject, args.limit);
    context.diagnosticsUsed += 1;
    await this.audit.write(ASSISTANT, 'diagnostic.run', context.serverId, { name, params });
    const result = await this.commands.run({
      serverId: context.serverId,
      kind: 'diagnostic',
      name,
      params,
      ttlSeconds: 25,
      requestedBy: null,
    });
    if (!result) throw new ToolError('the agent did not answer in time');
    if (!result.ok) throw new ToolError(`the agent refused: ${result.error?.message ?? 'unknown reason'}`);
    return evidenceItem(
      'diagnostic',
      `Live: ${name}${args.subject ? ` (${args.subject})` : ''}`,
      [toLines(result.data)],
      true,
    );
  }
}

function present(found: NewEvidence | null, otherwise: string): NewEvidence {
  if (!found) throw new ToolError(otherwise);
  return found;
}

/** The model has one "subject" argument; each diagnostic names it differently and validates it itself. */
function diagnosticParams(
  name: DiagnosticName,
  subject: string | null,
  limit: number | null,
): Record<string, unknown> {
  const input: Record<string, unknown> = {
    top_processes: {
      ...(subject ? { sort: subject } : {}),
      ...(limit ? { limit: Math.min(limit, 20) } : {}),
    },
    filesystem_usage: {},
    socket_states: {},
    directory_sizes: { directory: subject },
    container_state: { container: subject },
    container_logs: { container: subject, ...(limit ? { lines: limit } : {}) },
    run_check: { check: subject },
  }[name];
  const parsed = DIAGNOSTICS[name].safeParse(input);
  if (!parsed.success) throw new ToolError(`subject is wrong for ${name}`);
  return parsed.data;
}

/** One compact line per list entry reads better than indented JSON and costs less. */
function toLines(data: unknown): string {
  if (Array.isArray(data)) return data.map((entry) => JSON.stringify(entry)).join('\n');
  if (data && typeof data === 'object') {
    return Object.entries(data)
      .map(([key, value]) =>
        Array.isArray(value) ? `${key}:\n${toLines(value)}` : `${key}: ${JSON.stringify(value)}`,
      )
      .join('\n');
  }
  return String(data);
}
