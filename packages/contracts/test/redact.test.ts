import { expect, test } from 'vitest';
import fixture from '../fixtures/redaction.json' with { type: 'json' };
import { Redactor } from '../src/redact.js';

const redactor = new Redactor('test');

test.each(fixture.cases)('$name', ({ input, absent, present }) => {
  const output = redactor.redact(input);
  for (const secret of absent) expect(output).not.toContain(secret);
  for (const kept of present) expect(output).toContain(kept);
});

test('redacting twice changes nothing', () => {
  for (const { input } of fixture.cases) {
    const once = redactor.redact(input);
    expect(new Redactor('other').redact(once)).toBe(once);
  }
});

test('stays fast on hostile input', () => {
  const started = performance.now();
  redactor.redact('a-'.repeat(4000));
  redactor.redact('::'.repeat(4000));
  redactor.redact(`password="${'\\'.repeat(8000)}`);
  redactor.redact(`${'a.'.repeat(4000)}@`);
  expect(performance.now() - started).toBeLessThan(1000);
});
