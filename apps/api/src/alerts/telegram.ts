import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type Config } from '../common/config.js';

export class DeliveryError extends Error {
  constructor(
    message: string,
    /** Trying again cannot help: wrong token, wrong chat, malformed message. */
    readonly permanent: boolean,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
  }
}

export const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const TIMEOUT_MS = 15_000;

@Injectable()
export class Telegram {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  async send(html: string): Promise<void> {
    const { TELEGRAM_API_URL: base, TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = this.config;
    let response: Response;
    try {
      response = await fetch(`${base.replace(/\/$/, '')}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chat,
          text: html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      // The URL holds the token, so only the bare reason is kept.
      const reason = ((error as Error).cause as { code?: string } | undefined)?.code ?? (error as Error).name;
      throw new DeliveryError(`Telegram is unreachable (${reason})`, false);
    }
    if (response.ok) return;
    const body = (await response.json().catch(() => null)) as {
      description?: string;
      parameters?: { retry_after?: number };
    } | null;
    const permanent = [400, 401, 403, 404].includes(response.status);
    const description = String(body?.description ?? 'no description').slice(0, 300);
    throw new DeliveryError(
      `Telegram answered ${response.status}: ${description}`,
      permanent,
      body?.parameters?.retry_after ?? null,
    );
  }
}
