import { type IncidentStatus, type Severity, severityRank } from '@infrapilot/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type Config } from '../common/config.js';
import type { Queryable } from '../common/db.js';
import { Jobs } from '../common/jobs.js';

/** Alerts this close together share an incident; an incident this recently closed reopens. */
const GROUP_MINUTES = 10;

export interface AlertRow {
  id: string;
  fingerprint: string;
  rule_id: string | null;
  server_id: string;
  incident_id: string | null;
  type: string;
  subject: string;
  severity: Severity;
  title: string;
  summary: string;
  status: 'firing' | 'resolved';
}

interface IncidentRow {
  id: string;
  severity: Severity;
  status: IncidentStatus;
  reopen_count: number;
}

export type NotificationKind =
  'opened' | 'severity_raised' | 'reopened' | 'resolved' | 'reminder' | 'ai_report_ready';

export interface PendingNotification {
  id: string;
  delayMs: number;
}

@Injectable()
export class Incidents {
  constructor(
    private readonly jobs: Jobs,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  get notificationsEnabled(): boolean {
    return !!this.config.TELEGRAM_BOT_TOKEN;
  }

  async record(
    tx: Queryable,
    incidentId: string,
    kind: string,
    message: string,
    actorId: string | null = null,
  ): Promise<void> {
    await tx.query(
      'insert into incident_events (incident_id, kind, message, actor_id) values ($1, $2, $3, $4)',
      [incidentId, kind, message, actorId],
    );
  }

  /** Finds the incident a new alert belongs to, or opens one. */
  async attach(tx: Queryable, alert: AlertRow, category: 'operational' | 'maintenance'): Promise<void> {
    const recent = `now() - interval '${GROUP_MINUTES} minutes'`;
    const incident =
      // The same problem came back.
      (await tx.maybe<IncidentRow>(
        `select i.id, i.severity, i.status, i.reopen_count from alerts a join incidents i on i.id = a.incident_id
         where a.fingerprint = $1 and a.id <> $2 and (i.status <> 'resolved' or i.resolved_at > ${recent})
         order by a.opened_at desc limit 1`,
        [alert.fingerprint, alert.id],
      )) ??
      // Something else broke on this server moments ago.
      (await tx.maybe<IncidentRow>(
        `select id, severity, status, reopen_count from incidents
         where server_id = $1 and category = $2 and status <> 'resolved' and last_alert_at > ${recent}
         order by opened_at desc limit 1`,
        [alert.server_id, category],
      ));

    if (!incident) {
      const created = await tx.one<{ id: string }>(
        'insert into incidents (server_id, title, severity, category) values ($1, $2, $3, $4) returning id',
        [alert.server_id, alert.title, alert.severity, category],
      );
      await tx.query('update alerts set incident_id = $2 where id = $1', [alert.id, created.id]);
      await this.record(tx, created.id, 'opened', alert.title);
      await this.enqueue(tx, created.id, 'opened', '0');
      return;
    }

    await tx.query('update alerts set incident_id = $2 where id = $1', [alert.id, incident.id]);
    const raised = severityRank(alert.severity) > severityRank(incident.severity);
    const reopened = incident.status === 'resolved';
    await tx.query(
      `update incidents set last_alert_at = now(),
         severity = case when $2 then $3 else severity end,
         title = case when $2 then $4 else title end,
         status = case when $5 or $2 then 'open' else status end,
         resolved_at = null,
         reopen_count = reopen_count + case when $5 then 1 else 0 end
       where id = $1`,
      [incident.id, raised, alert.severity, alert.title, reopened],
    );
    await this.record(tx, incident.id, reopened ? 'reopened' : 'alert_fired', alert.title);
    if (reopened) await this.enqueue(tx, incident.id, 'reopened', String(incident.reopen_count + 1));
    else if (raised)
      await this.enqueue(tx, incident.id, 'severity_raised', `${incident.reopen_count}:${alert.severity}`);
  }

  /** An alert that is already part of an incident got worse. */
  async raised(tx: Queryable, alert: AlertRow): Promise<void> {
    if (!alert.incident_id) return;
    await this.record(tx, alert.incident_id, 'severity_raised', `Now ${alert.severity}: ${alert.title}`);
    const incident = await tx.one<IncidentRow>(
      'select id, severity, status, reopen_count from incidents where id = $1 for update',
      [alert.incident_id],
    );
    if (severityRank(alert.severity) <= severityRank(incident.severity)) return;
    // Worse than what was acknowledged, so it needs a fresh look.
    await tx.query(
      "update incidents set severity = $2, title = $3, status = 'open', acknowledged_at = null, acknowledged_by = null where id = $1",
      [incident.id, alert.severity, alert.title],
    );
    await this.enqueue(tx, incident.id, 'severity_raised', `${incident.reopen_count}:${alert.severity}`);
  }

  /** Closes incidents without firing alerts and returns the messages created in this transaction. */
  async settle(tx: Queryable, serverId: string): Promise<PendingNotification[]> {
    const closed = await tx.query<{ id: string; reopen_count: number }>(
      `update incidents i set status = 'resolved', resolved_at = now()
       where server_id = $1 and status <> 'resolved'
         and not exists (select 1 from alerts where incident_id = i.id and status = 'firing')
       returning id, reopen_count`,
      [serverId],
    );
    for (const { id, reopen_count: round } of closed) {
      await this.record(tx, id, 'resolved', 'Every alert has recovered');
      await this.enqueue(tx, id, 'resolved', String(round));
    }
    return tx.query<PendingNotification>(
      `select n.id, greatest(0, extract(epoch from n.not_before - now()) * 1000)::float8 as "delayMs"
       from notifications n join incidents i on i.id = n.incident_id
       where i.server_id = $1 and n.created_at = now()`,
      [serverId],
    );
  }

  /** Writes one outbox row. The unique key makes a repeated call harmless. */
  async enqueue(
    tx: Queryable,
    incidentId: string,
    kind: NotificationKind,
    round: string,
    payload: Record<string, unknown> = {},
  ): Promise<string | null> {
    if (!this.notificationsEnabled) return null;
    // The first message is rendered when it is sent, so a short wait collects related alerts in it.
    const wait = kind === 'opened' ? this.config.NOTIFY_GROUP_WAIT_SECONDS : 0;
    if (
      kind === 'severity_raised' &&
      (await tx.maybe(
        "select 1 from notifications where incident_id = $1 and kind in ('opened', 'reopened') and status = 'pending' and attempts = 0",
        [incidentId],
      ))
    ) {
      return null;
    }
    const row = await tx.maybe<{ id: string }>(
      `insert into notifications (dedupe_key, incident_id, kind, payload, not_before)
       values ($1, $2, $3, $4, now() + make_interval(secs => $5))
       on conflict (dedupe_key) do nothing returning id`,
      [`${incidentId}:${kind}:${round}`, incidentId, kind, JSON.stringify(payload), wait],
    );
    return row?.id ?? null;
  }

  async dispatch(pending: PendingNotification[]): Promise<void> {
    for (const { id, delayMs } of pending) await this.jobs.notify(id, delayMs);
  }
}
