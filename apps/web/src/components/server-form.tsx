'use client';

import { useState } from 'react';
import type { ApiFailure } from '@/lib/api';
import { Check, Field, Form } from './ui';

export interface ServerInput {
  name: string;
  description: string;
  tags: string[];
  localLlmOnly: boolean;
}

export function ServerForm({
  initial,
  submit,
  busy,
  error,
  onSubmit,
}: {
  initial?: ServerInput;
  submit: string;
  busy: boolean;
  error: ApiFailure | null;
  onSubmit: (input: ServerInput) => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [tags, setTags] = useState(initial?.tags.join(', ') ?? '');
  const [localLlmOnly, setLocal] = useState(initial?.localLlmOnly ?? false);
  const list = [
    ...new Set(
      tags
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ];
  return (
    <Form
      submit={submit}
      busy={busy}
      error={error}
      onSubmit={() => onSubmit({ name, description, tags: list, localLlmOnly })}
    >
      <Field label="Name">
        <input
          className="control"
          required
          maxLength={120}
          autoComplete="off"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label="Description" hint="What runs there. The assistant reads it too.">
        <input
          className="control"
          maxLength={500}
          autoComplete="off"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      <Field label="Tags" hint="Separated by commas">
        <input
          className="control"
          autoComplete="off"
          value={tags}
          onChange={(e) => setTags(e.target.value)}
        />
      </Field>
      <Check
        checked={localLlmOnly}
        onChange={(e) => setLocal(e.target.checked)}
        label={
          <>
            Only analyse this server with a local model
            <span className="block text-muted">
              Its metrics and redacted logs are then never sent to Claude or Codex.
            </span>
          </>
        }
      />
    </Form>
  );
}
