import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

type Answer = { status: number; body?: unknown };

/** A Telegram Bot API that misbehaves on request. */
export class FakeTelegram {
  readonly messages: { chat_id: string; text: string; parse_mode: string }[] = [];
  readonly paths: string[] = [];
  private readonly answers: Answer[] = [];
  private constructor(private readonly server: Server) {}

  static async start(): Promise<FakeTelegram> {
    const server = createServer();
    const fake = new FakeTelegram(server);
    server.on('request', async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      fake.paths.push(request.url ?? '');
      const answer = fake.answers.shift() ?? { status: 200, body: { ok: true } };
      if (answer.status === 200) fake.messages.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.body ?? { ok: false, description: 'nope' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return fake;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  answerNext(...answers: Answer[]): void {
    this.answers.push(...answers);
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}
