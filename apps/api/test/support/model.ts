import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AiReport, AiToolCall, AiTurn } from '@infrapilot/contracts';

type Answer = AiTurn | string | { status: number } | ((prompt: string) => AiTurn);

/** Serves both the OpenAI-compatible endpoint and the runner endpoint with prepared answers. */
export class FakeModel {
  readonly requests: { path: string; authorization: string | undefined; body: any }[] = [];
  private readonly answers: Answer[] = [];

  private constructor(
    private readonly server: Server,
    readonly url: string,
  ) {}

  static async start(): Promise<FakeModel> {
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      model.requests.push({ path: request.url!, authorization: request.headers.authorization, body });
      const next = model.answers.shift() ?? final();
      const answer = typeof next === 'function' ? next(model.prompt()) : next;
      if (typeof answer === 'object' && 'status' in answer) {
        response.writeHead(answer.status).end(JSON.stringify({ message: 'model is overloaded' }));
        return;
      }
      const usage = { prompt_tokens: 100, completion_tokens: 10 };
      const reply =
        request.url === '/v1/run'
          ? {
              output: answer,
              model: 'cloud-model',
              usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.5 },
              durationMs: 1,
            }
          : {
              model: 'tiny',
              usage,
              choices: [
                { message: { content: typeof answer === 'string' ? answer : JSON.stringify(answer) } },
              ],
            };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const model = new FakeModel(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    return model;
  }

  answer(...answers: Answer[]): void {
    this.requests.length = 0;
    this.answers.splice(0, this.answers.length, ...answers);
  }

  /** What the model was shown in the given request, the latest by default. */
  prompt(index = -1): string {
    const { body } = this.requests.at(index)!;
    return body.prompt ?? body.messages[1].content;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

export const report = (extra: Partial<AiReport> = {}): AiReport => ({
  headline: 'The API ran out of memory',
  impact: 'Requests fail.',
  root_cause_summary: 'The container was killed.',
  confidence: 'medium',
  hypotheses: [
    { statement: 'Out of memory', confidence: 'high', evidence_ids: ['E1'], counter_evidence: null },
  ],
  diagnostic_steps: [{ step: 'Check the memory limit', why: 'It may be too low.' }],
  proposed_actions: [],
  missing_data: [],
  injection_suspected: false,
  injection_note: null,
  ...extra,
});

export const final = (extra: Partial<AiReport> = {}): AiTurn => ({
  thought_summary: 'done',
  action: 'final',
  tool_calls: [],
  report: report(extra),
});

export const tools = (...calls: (Partial<AiToolCall> & Pick<AiToolCall, 'tool'>)[]): AiTurn => ({
  thought_summary: 'need more data',
  action: 'call_tools',
  tool_calls: calls.map((call) => ({
    metric: null,
    subject: null,
    minutes: null,
    query: null,
    level: null,
    diagnostic: null,
    limit: null,
    ...call,
  })),
  report: null,
});
