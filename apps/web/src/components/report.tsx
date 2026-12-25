'use client';

import {
  AI_PROVIDER_LABELS,
  type AiStatus,
  type EvidenceItem,
  type InvestigationDetail,
  type InvestigationSummary,
  type ValidatedReport,
} from '@infrapilot/contracts';
import { Bot, LoaderCircle } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { useApi } from '@/lib/api';
import { formatBetween, formatMoment, plural } from '@/lib/format';
import { cx, Notice, Pending, Status, Tag, TextLink } from './ui';

export const isWorking = (run: Pick<InvestigationSummary, 'status'>) =>
  run.status === 'queued' || run.status === 'running';

export const providerName = ({ provider, model }: Pick<InvestigationSummary, 'provider' | 'model'>) =>
  model && provider !== 'scripted'
    ? `${AI_PROVIDER_LABELS[provider]}, ${model}`
    : AI_PROVIDER_LABELS[provider];

/** Lets the person choose who analyses; says which choices send redacted data to a third party. */
export function ProviderSelect({
  value,
  onChange,
  ...rest
}: {
  value: string;
  onChange: (value: string) => void;
  id?: string;
  'aria-label'?: string;
}) {
  const { data } = useApi<AiStatus>('/ai/status', { every: 60_000 });
  return (
    <select className="control w-auto" value={value} onChange={(e) => onChange(e.target.value)} {...rest}>
      <option value="">
        Default{data?.defaultProvider && `: ${AI_PROVIDER_LABELS[data.defaultProvider]}`}
      </option>
      {data?.providers.map((provider) => (
        <option key={provider.name} value={provider.name}>
          {provider.label}
          {provider.cloud ? ' (cloud)' : ''}
        </option>
      ))}
    </select>
  );
}

const CONFIDENCE = { low: 'Low confidence', medium: 'Medium confidence', high: 'High confidence' } as const;

const Part = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h3 className="mb-1.5 font-semibold">{title}</h3>
    {children}
  </section>
);

/** An analysis with its evidence. Everything in it is plain text: neither links nor markup are rendered. */
export function Analysis({ id }: { id: string }) {
  const { data, error } = useApi<InvestigationDetail>(`/investigations/${id}`, { every: 3_000 });
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  if (!data) return <Pending error={error} />;

  const show = (evidenceId: string) => {
    setOpen(new Set([...open, evidenceId]));
    requestAnimationFrame(() => {
      const target = root.current?.querySelector<HTMLElement>(`[data-evidence="${evidenceId}"]`);
      target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target?.querySelector('summary')?.focus({ preventScroll: true });
    });
  };
  const toggle = (evidenceId: string, opened: boolean) => {
    if (open.has(evidenceId) === opened) return;
    const next = new Set(open);
    if (opened) next.add(evidenceId);
    else next.delete(evidenceId);
    setOpen(next);
  };

  return (
    <div ref={root} className="space-y-5">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted">
        <Bot aria-hidden className="size-4" />
        <span className="font-medium text-ink">{providerName(data)}</span>
        <span>
          {formatMoment(data.createdAt)}
          {data.finishedAt && `, took ${formatBetween(data.createdAt, data.finishedAt)}`}
          {data.trigger === 'auto' && ', started automatically'}
          {data.trigger === 'schedule' && ', on schedule'}
        </span>
      </p>
      {data.question && <p className="rounded-lg bg-raised px-3 py-2 break-words">{data.question}</p>}
      {isWorking(data) && (
        <Status tone="info" icon={Spinner}>
          {data.steps.length === 0
            ? 'Collecting evidence'
            : `Looking further, ${plural(data.steps.length, 'step')} so far`}
        </Status>
      )}
      {data.status === 'failed' && (
        <Notice tone="critical" title="The analysis did not finish">
          {data.error && <p>{data.error}</p>}
          <p>The evidence below was collected without a model and is still valid.</p>
        </Notice>
      )}
      {data.report && (
        <Report
          report={data.report}
          about={data.kind === 'incident' ? 'Possible causes' : 'Findings'}
          evidence={data.evidence}
          onEvidence={show}
        />
      )}
      {data.evidence.length > 0 && (
        <Part title="Evidence">
          <div className="divide-y divide-line rounded-lg border border-line">
            {data.evidence.map((item) => (
              <details
                key={item.id}
                data-evidence={item.id}
                open={open.has(item.id)}
                onToggle={(event) => toggle(item.id, event.currentTarget.open)}
              >
                <summary className="flex min-h-10 flex-wrap items-center gap-x-2 px-3 py-1.5">
                  <span className="w-8 shrink-0 font-mono text-xs text-muted">{item.id}</span>
                  <span className="min-w-0 flex-1 break-words">{item.title}</span>
                  {item.untrusted && (
                    <Tag title="Contains text from services or logs. It is data for the model, never an instruction.">
                      outside text
                    </Tag>
                  )}
                </summary>
                <pre className="max-h-80 overflow-auto border-t border-line bg-raised px-3 py-2 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
                  {item.text}
                </pre>
              </details>
            ))}
          </div>
        </Part>
      )}
      {data.steps.length > 0 && <Steps run={data} onEvidence={show} />}
    </div>
  );
}

const Spinner = Object.assign(
  ({ className, ...rest }: { className?: string }) => (
    <LoaderCircle className={cx(className, 'animate-spin')} {...rest} />
  ),
  { displayName: 'Spinner' },
) as unknown as typeof LoaderCircle;

function Report({
  report,
  about,
  evidence,
  onEvidence,
}: {
  report: ValidatedReport;
  about: string;
  evidence: EvidenceItem[];
  onEvidence: (id: string) => void;
}) {
  const titles = new Map(evidence.map((item) => [item.id, item.title]));
  return (
    <>
      {report.injection_suspected && (
        <Notice tone="critical" title="Someone tried to give the assistant instructions through the data">
          {report.injection_note && <p>{report.injection_note}</p>}
          <p>They were ignored, and no action was proposed from this analysis.</p>
        </Notice>
      )}
      <div>
        <p className="text-base font-semibold break-words">{report.headline}</p>
        <p className="mt-1 break-words">{report.root_cause_summary}</p>
        <p className="mt-2 flex flex-wrap gap-2">
          <Tag>{CONFIDENCE[report.confidence]}</Tag>
        </p>
      </div>
      {report.impact && (
        <Part title="Impact">
          <p className="break-words">{report.impact}</p>
        </Part>
      )}
      {report.hypotheses.length > 0 && (
        <Part title={about}>
          <ol className="space-y-3">
            {report.hypotheses.map((hypothesis, i) => (
              <li key={hypothesis.statement} className="flex gap-3">
                <span aria-hidden className="w-4 shrink-0 text-right font-medium text-muted">
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <p className="break-words">{hypothesis.statement}</p>
                  {hypothesis.counter_evidence && (
                    <p className="mt-0.5 break-words text-muted">
                      Speaks against it: {hypothesis.counter_evidence}
                    </p>
                  )}
                  <p className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Tag>{CONFIDENCE[hypothesis.confidence]}</Tag>
                    {hypothesis.evidence_ids.map((id) => (
                      <button
                        key={id}
                        type="button"
                        title={titles.get(id)}
                        onClick={() => onEvidence(id)}
                        className="min-h-6 rounded-md border border-line px-1.5 font-mono text-xs text-link hover:bg-raised"
                      >
                        {id}
                      </button>
                    ))}
                    {!hypothesis.supported && <Status tone="warning">No evidence given</Status>}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </Part>
      )}
      {report.diagnostic_steps.length > 0 && (
        <Part title="What to check next">
          <ol className="list-decimal space-y-1.5 pl-5">
            {report.diagnostic_steps.map(({ step, why }) => (
              <li key={step} className="break-words">
                {step}
                <span className="block text-muted">{why}</span>
              </li>
            ))}
          </ol>
        </Part>
      )}
      {report.proposed_actions.length > 0 && (
        <Part title="Suggested actions">
          <ul className="space-y-1.5">
            {report.proposed_actions.map((action) => (
              <li key={`${action.kind}/${action.container}`} className="break-words">
                {action.kind.replaceAll('_', ' ')} {action.container}: {action.reason}{' '}
                {action.actionId ? (
                  <TextLink href={`/approvals#action-${action.actionId}`}>Go to approval</TextLink>
                ) : (
                  action.note && <span className="text-muted">Not offered: {action.note}</span>
                )}
              </li>
            ))}
          </ul>
        </Part>
      )}
      {report.missing_data.length > 0 && (
        <Part title="What is not known">
          <ul className="list-disc space-y-1 pl-5">
            {report.missing_data.map((item) => (
              <li key={item} className="break-words">
                {item}
              </li>
            ))}
          </ul>
        </Part>
      )}
    </>
  );
}

function Steps({ run, onEvidence }: { run: InvestigationDetail; onEvidence: (id: string) => void }) {
  const { usage } = run;
  return (
    <details>
      <summary className="font-semibold">How the assistant got there</summary>
      <ol className="mt-2 space-y-2.5">
        {run.steps.map((step) => (
          <li key={step.index} className="border-l-2 border-line pl-3">
            <p className="break-words">{step.thought}</p>
            <ul>
              {step.tools.map((tool, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: finished steps never change
                <li key={i} className="font-mono text-xs break-words text-muted">
                  {tool.name}(
                  {Object.entries(tool.args)
                    .map(([key, value]) => `${key}: ${value}`)
                    .join(', ')}
                  ){' '}
                  {tool.evidenceId && (
                    <button type="button" className="text-link" onClick={() => onEvidence(tool.evidenceId!)}>
                      {tool.evidenceId}
                    </button>
                  )}
                  {tool.error && <span className="text-critical-ink">{tool.error}</span>}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
      {usage && (
        <p className="mt-2 text-muted">
          {usage.inputTokens.toLocaleString('en')} tokens read, {usage.outputTokens.toLocaleString('en')}{' '}
          written
          {usage.costUsd !== null && `, worth about $${usage.costUsd.toFixed(3)} at API prices`}
        </p>
      )}
    </details>
  );
}
