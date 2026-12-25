import {
  DEFAULT_RULES,
  incidentCategory,
  RuleSpec,
  type Severity,
  severityRank,
} from '@infrapilot/contracts';
import { Injectable, Logger } from '@nestjs/common';
import { FRESH_MS } from '../agent/ingest.js';
import { Audit, SYSTEM } from '../common/audit.js';
import { Db, type Queryable } from '../common/db.js';
import {
  evaluateRule,
  type Finding,
  missingAfterSeconds,
  RETURN_SECONDS,
  type ServerContext,
} from './conditions.js';
import { type AlertRow, Incidents } from './incidents.js';

interface RuleRow {
  id: string;
  name: string;
  spec: RuleSpec;
}

interface StateRow {
  rule_id: string;
  subject: string;
  pending_since: Date | null;
  clearing_since: Date | null;
}

export interface Outcome {
  fired: string[];
  resolved: string[];
}

const holdSeconds = (spec: RuleSpec) => ('forSeconds' in spec ? spec.forSeconds : 0);
const clearSeconds = (spec: RuleSpec) => ('clearForSeconds' in spec ? spec.clearForSeconds : 0);

/** Shown instead of a rule's finding when the subject stopped existing. */
const GONE = 'It is no longer reported by the server.';
const RULE_OFF = 'Its rule was changed, disabled or deleted.';

@Injectable()
export class AlertEngine {
  private readonly logger = new Logger('alerts');
  private readonly watchingSince = Date.now();

  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
    private readonly incidents: Incidents,
  ) {}

  /** Installs the default rules once. Rules an admin deleted stay deleted. */
  async seedRules(): Promise<void> {
    await this.db.tx(async (tx) => {
      await tx.query('lock table alert_rules in exclusive mode');
      if (await tx.maybe("select 1 from audit_log where action = 'rules.seeded' limit 1")) return;
      for (const rule of DEFAULT_RULES) {
        // Inside one transaction now() stands still, and the list is shown in the order of creation.
        await tx.query(
          'insert into alert_rules (name, spec, created_at) values ($1, $2, clock_timestamp())',
          [rule.name, JSON.stringify(rule.spec)],
        );
      }
      await this.audit.write(SYSTEM, 'rules.seeded', 'alert rules', { count: DEFAULT_RULES.length }, tx);
    });
  }

  /** Servers that went silent, plus the ones whose silence may be over. */
  async sweepHeartbeats(now = Date.now()): Promise<void> {
    const silent = await this.db.query<{ id: string; last_seen_at: Date }>(
      `update servers s set status = 'offline' from agents a
       where a.server_id = s.id and a.revoked_at is null and s.status = 'online' and s.archived_at is null
         and case when s.last_seen_at >= to_timestamp($2::float8 / 1000) then s.last_seen_at
                  else to_timestamp($2::float8 / 1000) + make_interval(secs => $3) end
             < to_timestamp($1::float8 / 1000) - make_interval(secs => greatest(60, a.interval_seconds * 3))
       returning s.id, s.last_seen_at`,
      [now, this.watchingSince, RETURN_SECONDS],
    );
    for (const { id } of silent) {
      await this.db.query(
        "insert into events (server_id, ts, kind, subject, message) values ($1, now(), 'agent_offline', 'agent', 'The agent stopped reporting')",
        [id],
      );
    }
    const candidates = await this.db.query<{ id: string }>(
      `select id from servers s where archived_at is null and last_seen_at is not null
         and (last_seen_at < to_timestamp($1::float8 / 1000) - interval '30 seconds'
              or exists (select 1 from alerts where server_id = s.id and type = 'heartbeat' and status = 'firing'))`,
      [now],
    );
    for (const { id } of candidates) await this.evaluate(id, now);
  }

  async evaluate(serverId: string, now = Date.now()): Promise<Outcome> {
    const outcome: Outcome = { fired: [], resolved: [] };
    const notify = await this.db.tx(async (tx) => {
      // Two workers never judge the same server at the same time.
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 7))', [serverId]);
      const row = await tx.maybe<{
        name: string;
        last_seen_at: Date | null;
        last_tick_at: Date | null;
        interval_seconds: number | null;
      }>(
        `select s.name, s.last_seen_at, s.last_tick_at, a.interval_seconds from servers s
         left join agents a on a.server_id = s.id and a.revoked_at is null
         where s.id = $1 and s.archived_at is null`,
        [serverId],
      );
      if (!row?.last_seen_at) return [];
      const server: ServerContext = {
        id: serverId,
        name: row.name,
        lastSeenAt: row.last_seen_at.getTime(),
        intervalSeconds: row.interval_seconds ?? 15,
        watchingSince: this.watchingSince,
        now,
      };
      const freshFor = Math.max(FRESH_MS, missingAfterSeconds(60, server.intervalSeconds) * 1000);
      const fresh = now - (row.last_tick_at?.getTime() ?? 0) < freshFor;
      const rules = await tx.query<RuleRow>(
        'select id, name, spec from alert_rules where enabled and (server_id is null or server_id = $1) order by created_at, id',
        [serverId],
      );
      const states = new Map(
        (
          await tx.query<StateRow>(
            'select rule_id, subject, pending_since, clearing_since from alert_states where server_id = $1',
            [serverId],
          )
        ).map((s) => [`${s.rule_id}:${s.subject}`, s]),
      );
      const firing = new Map(
        (
          await tx.query<AlertRow>("select * from alerts where server_id = $1 and status = 'firing'", [
            serverId,
          ])
        ).map((a) => [`${a.rule_id}:${a.subject}`, a]),
      );
      const step = new Step(tx, this.incidents, server, outcome, states);
      for (const rule of rules) {
        const parsed = RuleSpec.safeParse(rule.spec);
        if (!parsed.success) {
          this.logger.error(`rule ${rule.id} is stored in an unknown format and was skipped`);
          continue;
        }
        const spec = parsed.data;
        // Old data must not raise alarms, so without fresh ticks only silence itself is judged.
        const judged = spec.type === 'heartbeat' || fresh;
        const findings = judged ? await evaluateRule(tx, spec, server) : [];
        const seen = new Set<string>();
        for (const finding of findings) {
          const key = `${rule.id}:${finding.subject}`;
          seen.add(key);
          await step.apply({ ...rule, spec }, finding, firing.get(key));
        }
        for (const [key, alert] of firing) {
          if (alert.rule_id !== rule.id) continue;
          if (judged && !seen.has(key)) await step.resolve(alert, GONE);
          firing.delete(key);
        }
      }
      for (const alert of firing.values()) await step.resolve(alert, RULE_OFF);
      return this.incidents.settle(tx, serverId);
    });
    await this.incidents.dispatch(notify);
    return outcome;
  }
}

/** One evaluation of one server: the pending → firing → clearing → resolved state machine. */
class Step {
  constructor(
    private readonly tx: Queryable,
    private readonly incidents: Incidents,
    private readonly server: ServerContext,
    private readonly outcome: Outcome,
    private readonly states: Map<string, StateRow>,
  ) {}

  async apply(rule: RuleRow, finding: Finding, alert: AlertRow | undefined): Promise<void> {
    const { now } = this.server;
    const state = this.states.get(`${rule.id}:${finding.subject}`);
    if (!alert) {
      if (!finding.breach) {
        if (state) await this.setState(rule.id, finding.subject, null, null);
        return;
      }
      const pendingSince = state?.pending_since?.getTime() ?? Math.min(finding.since ?? now, now);
      if (now - pendingSince < holdSeconds(rule.spec) * 1000) {
        if (!state?.pending_since) await this.setState(rule.id, finding.subject, pendingSince, null);
        return;
      }
      await this.setState(rule.id, finding.subject, null, null);
      await this.fire(rule, finding, finding.breach);
      return;
    }

    if (finding.breach) {
      if (state?.clearing_since) await this.setState(rule.id, finding.subject, null, null);
      const raised = severityRank(finding.breach) > severityRank(alert.severity);
      await this.tx.query(
        'update alerts set title = $2, summary = $3, severity = $4, updated_at = now() where id = $1',
        [alert.id, finding.title, finding.summary, raised ? finding.breach : alert.severity],
      );
      if (raised) await this.incidents.raised(this.tx, { ...alert, ...finding, severity: finding.breach });
      return;
    }
    if (!finding.recovered) {
      if (state?.clearing_since) await this.setState(rule.id, finding.subject, null, null);
      return;
    }
    const clearingSince = state?.clearing_since?.getTime() ?? now;
    if (now - clearingSince < clearSeconds(rule.spec) * 1000) {
      if (!state?.clearing_since) await this.setState(rule.id, finding.subject, null, clearingSince);
      return;
    }
    await this.setState(rule.id, finding.subject, null, null);
    await this.resolve(alert);
  }

  private async fire(rule: RuleRow, finding: Finding, severity: Severity): Promise<void> {
    const alert = await this.tx.maybe<AlertRow>(
      `insert into alerts (fingerprint, rule_id, rule_name, type, server_id, subject, severity, title, summary)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (fingerprint) where status = 'firing' do nothing returning *`,
      [
        `${rule.id}:${this.server.id}:${finding.subject}`,
        rule.id,
        rule.name,
        rule.spec.type,
        this.server.id,
        finding.subject,
        severity,
        finding.title,
        finding.summary,
      ],
    );
    if (!alert) return;
    this.outcome.fired.push(alert.id);
    await this.incidents.attach(this.tx, alert, incidentCategory(rule.spec.type));
  }

  async resolve(alert: AlertRow, reason?: string): Promise<void> {
    await this.tx.query(
      "update alerts set status = 'resolved', resolved_at = now(), updated_at = now() where id = $1",
      [alert.id],
    );
    this.outcome.resolved.push(alert.id);
    if (alert.incident_id) {
      const message = `Recovered: ${alert.title}${reason ? `. ${reason}` : ''}`;
      await this.incidents.record(this.tx, alert.incident_id, 'alert_resolved', message);
    }
  }

  private async setState(
    ruleId: string,
    subject: string,
    pending: number | null,
    clearing: number | null,
  ): Promise<void> {
    if (pending === null && clearing === null) {
      await this.tx.query('delete from alert_states where rule_id = $1 and server_id = $2 and subject = $3', [
        ruleId,
        this.server.id,
        subject,
      ]);
      return;
    }
    await this.tx.query(
      `insert into alert_states (rule_id, server_id, subject, pending_since, clearing_since)
       values ($1, $2, $3, to_timestamp($4::float8 / 1000), to_timestamp($5::float8 / 1000))
       on conflict (rule_id, server_id, subject)
       do update set pending_since = excluded.pending_since, clearing_since = excluded.clearing_since`,
      [ruleId, this.server.id, subject, pending, clearing],
    );
  }
}
