import type { ApiError } from '@infrapilot/contracts';
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Injectable,
  Logger,
  type PipeTransform,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, type ZodType, type z } from 'zod';

export class ApiException extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message, status);
  }
}

export const badRequest = (message: string, code = 'invalid_request') => new ApiException(400, code, message);
export const forbidden = (message = 'You are not allowed to do this') =>
  new ApiException(403, 'forbidden', message);
export const notFound = (what: string) => new ApiException(404, 'not_found', `${what} not found`);
export const conflict = (message: string, code = 'conflict') => new ApiException(409, code, message);
export const tooMany = (seconds: number) =>
  new ApiException(429, 'rate_limited', 'Too many attempts, try again later', { retryAfter: seconds });

const CODES: Record<number, string> = {
  400: 'invalid_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  413: 'too_large',
  415: 'unsupported_media_type',
  429: 'rate_limited',
};

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('http');

  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const reply = http.getResponse<FastifyReply>();
    const { status, body } = this.describe(error);
    if (status >= 500) {
      const request = http.getRequest<FastifyRequest>();
      this.logger.error(
        `${request.method} ${request.url.split('?')[0]}: ${(error as Error)?.stack ?? error}`,
      );
    }
    if (error instanceof ApiException && typeof error.extra.retryAfter === 'number') {
      reply.header('retry-after', String(error.extra.retryAfter));
    }
    reply.status(status).send(body);
  }

  private describe(error: unknown): { status: number; body: ApiError } {
    if (error instanceof ApiException) {
      return {
        status: error.getStatus(),
        body: { code: error.code, message: error.message, ...error.extra },
      };
    }
    if (error instanceof ZodError) {
      const issues = error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      const first = issues[0];
      const message = first ? [first.path, first.message].filter(Boolean).join(': ') : 'Invalid request';
      return { status: 400, body: { code: 'invalid_request', message, issues } };
    }
    // Nest and Fastify errors carry a status; anything else is a bug and stays opaque.
    const status =
      error instanceof HttpException
        ? error.getStatus()
        : ((error as { statusCode?: number })?.statusCode ?? 500);
    if (status >= 400 && status < 500) {
      return { status, body: { code: CODES[status] ?? 'error', message: (error as Error).message } };
    }
    return { status: 500, body: { code: 'internal', message: 'Something went wrong on the server' } };
  }
}

/** `@Body(zod(Schema))` parses and types the input. */
export function zod<S extends ZodType>(schema: S): PipeTransform<unknown, z.output<S>> {
  return { transform: (value) => schema.parse(value ?? {}) };
}

@Injectable()
export class UuidPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) throw notFound('Item');
    return value.toLowerCase();
  }
}
