import { formatDuration, type Severity } from '@infrapilot/contracts';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CONFIG, type Config } from '../common/config.js';
import { Db } from '../common/db.js';
import { Jobs } from '../common/jobs.js';
import { truncate } from '../common/text.js';
import { formatTime } from './conditions.js';
import type { NotificationKind } from './incidents.js';
import { SILENCED } from './queries.js';
import { DeliveryError, escapeHtml, Telegram } from './telegram.js';

const MAX_ATTEMPTS = 40;
const MAX_DELAY_SECONDS = 300;
/** A worker that died while sending leaves its row in `sending`; after this it is tried again. */
const CLAIM_EXPIRY = "interval '2 minutes'";

interface NotificationRow {
  id: string;
  incident_id: string;
  kind: NotificationKind;
  payload: { headline?: string; confidence?: string };
  attempts: number;
}

const ICON: Record<Severity, string> = { critical: '🔴', warning: '🟠', info: '🔵' };

@Injectable()
export class Notifier {
  private readonly logger = new Logger('notify');

  constructor(
    private readonly db: Db,
    private readonly jobs: Jobs,
    private readonly telegram: Telegram,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /**
   * Delivers one outbox row. Messages of one incident stay in order. Delivery is at least once: a crash
   * between Telegram's answer and the update below repeats the message.
   */
  async deliver(id: string): Promise<'sent' | 'skipped' | 'retry' | 'failed' | 'busy'> {
    const row = await this.db.maybe<NotificationRow>(
      `update notifications n set status = 'sending', claimed_at = now(), attempts = attempts + 1
       where id = $1 and not_before <= now() + interval '1 second'
         and (status = 'pending' or (status = 'sending' and claimed_at < now() - ${CLAIM_EXPIRY}))
         and not exists (select 1 from notifications earlier
                         where earlier.incident_id = n.incident_id and earlier.created_at < n.created_at
                           and earlier.status in ('pending', 'sending'))
       returning id, incident_id, kind, payload, attempts`,
      [id],
    );
    if (!row) return 'busy';
    const finish = (status: string, error: string | null = null) =>
      this.db.query(
        "update notifications set status = $2, last_error = $3, sent_at = case when $2 = 'sent' then now() end where id = $1",
        [id, status, error],
      );
    try {
      const text = await this.render(row);
      if (text === null) {
        await finish('skipped');
        return 'skipped';
      }
      await this.telegram.send(text);
      await finish('sent');
      return 'sent';
    } catch (error) {
      const failure = error instanceof DeliveryError ? error : new DeliveryError(String(error), false);
      this.logger.warn(`${row.kind} attempt ${row.attempts}: ${failure.message}`);
      if (failure.permanent || row.attempts >= MAX_ATTEMPTS) {
        await finish('failed', failure.message);
        return 'failed';
      }
      const backoff = Math.min(MAX_DELAY_SECONDS, 2 ** Math.min(row.attempts, 10));
      const seconds = failure.retryAfterSeconds ?? backoff * (0.5 + Math.random() / 2);
      await this.db.query(
        `update notifications set status = 'pending', last_error = $2, not_before = now() + make_interval(secs => $3)
         where id = $1`,
        [id, failure.message, seconds],
      );
      return 'retry';
    }
  }

  /** The database is the source of truth: this finds every due row, whatever happened to the queue. */
  async sweep(): Promise<number> {
    const due = await this.db.query<{ id: string }>(
      `select distinct on (incident_id) id from notifications
       where (status = 'pending' and not_before <= now())
          or (status = 'sending' and claimed_at < now() - ${CLAIM_EXPIRY})
       order by incident_id, created_at limit 100`,
    );
    for (const { id } of due) await this.jobs.notify(id, 0);
    return due.length;
  }

  private async render(row: NotificationRow): Promise<string | null> {
    const incident = await this.db.one<{
      id: string;
      number: number;
      title: string;
      severity: Severity;
      server: string;
      opened_at: Date;
      resolved_at: Date | null;
      others: string[] | null;
      audible: boolean;
    }>(
      `select i.id, i.number, i.title, i.severity, s.name as server, i.opened_at, i.resolved_at,
              (select array_agg(distinct a.title) from alerts a
               where a.incident_id = i.id and a.title <> i.title) as others,
              exists (select 1 from alerts a where a.incident_id = i.id and not ${SILENCED}) as audible
       from incidents i join servers s on s.id = i.server_id where i.id = $1`,
      [row.incident_id],
    );
    if (!incident.audible) return null;

    const title = escapeHtml(truncate(incident.title, 300));
    const server = escapeHtml(incident.server);
    const link = `<a href="${new URL(`/incidents/${incident.id}`, this.config.PUBLIC_URL)}">Incident #${incident.number}</a>`;
    const level = `${ICON[incident.severity]} <b>${incident.severity.toUpperCase()}</b>`;
    const others = incident.others ?? [];
    const related = others.slice(0, 5).map((t) => `• ${escapeHtml(truncate(t, 200))}`);
    if (others.length > 5) related.push(`• and ${others.length - 5} more`);
    const list = related.length > 0 ? `\nAlso affected:\n${related.join('\n')}` : '';
    const opened = `Since ${formatTime(incident.opened_at.getTime())}`;

    switch (row.kind) {
      case 'opened':
        return `${level} · ${server}\n${title}${list}\n${opened} · ${link}`;
      case 'reopened':
        return `${level} · ${server}\nThe problem is back: ${title}${list}\n${link}`;
      case 'severity_raised':
        return `${level} · ${server}\nIt got worse: ${title}${list}\n${opened} · ${link}`;
      case 'reminder':
        return `⏰ ${level} · ${server}\nStill open and nobody took it: ${title}${list}\n${opened} · ${link}`;
      case 'resolved': {
        const seconds =
          ((incident.resolved_at ?? new Date()).getTime() - incident.opened_at.getTime()) / 1000;
        return `✅ <b>RESOLVED</b> · ${server}\n${title}\nLasted ${formatDuration(seconds)} · ${link}`;
      }
      case 'ai_report_ready': {
        // Model output may echo attacker text. Inside <code> Telegram makes neither links nor mentions.
        const headline = escapeHtml(truncate(row.payload.headline ?? '', 300));
        const confidence = escapeHtml(row.payload.confidence ?? 'unknown');
        return `🧭 <b>AI analysis</b> · ${server}\n<code>${headline}</code>\nConfidence: ${confidence}. Check the evidence before acting · ${link}`;
      }
    }
  }
}
