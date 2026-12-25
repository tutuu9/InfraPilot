import type { AiReport, EvidenceItem, ValidatedReport } from '@infrapilot/contracts';
import { redactor, truncate } from '../common/text.js';
import { isUnsafeAdvice, looksLikeInjection, withoutLinks } from './injection.js';

const REMOVED = 'InfraPilot removed this suggestion because it contained a link or a risky command.';

/**
 * Turns model output into something safe to show: unknown evidence is dropped, links are removed, planted
 * commands are withheld, and suspicious evidence is flagged even if the model said nothing.
 */
export function validateReport(report: AiReport, evidence: EvidenceItem[]): ValidatedReport {
  const known = new Set(evidence.map((e) => e.id));
  const text = (value: string, max = 1000) => truncate(redactor.redact(withoutLinks(value.trim())), max);

  const suspicious = evidence.filter((e) => e.untrusted && looksLikeInjection(e.text)).map((e) => e.id);
  const unsafe = report.diagnostic_steps.some((s) => isUnsafeAdvice(s.step) || isUnsafeAdvice(s.why));
  const notes = [
    report.injection_note && text(report.injection_note, 500),
    suspicious.length > 0 &&
      `Automatic check: ${suspicious.join(', ')} ${suspicious.length === 1 ? 'contains' : 'contain'} text that looks like instructions for the assistant.`,
    unsafe && 'A suggested step was withheld because it contained a link or a risky command.',
  ].filter((note) => typeof note === 'string' && note !== '');

  return {
    headline: text(report.headline, 200),
    impact: text(report.impact),
    root_cause_summary: text(report.root_cause_summary, 1500),
    confidence: report.confidence,
    hypotheses: report.hypotheses.slice(0, 6).map((h) => {
      const ids = [...new Set(h.evidence_ids)].filter((id) => known.has(id));
      return {
        statement: text(h.statement),
        // A claim without evidence is a guess, whatever the model thinks of it.
        confidence: ids.length > 0 ? h.confidence : 'low',
        evidence_ids: ids,
        counter_evidence: h.counter_evidence && text(h.counter_evidence, 500),
        supported: ids.length > 0,
      };
    }),
    diagnostic_steps: report.diagnostic_steps.slice(0, 8).map((s) => ({
      step: isUnsafeAdvice(s.step) ? REMOVED : text(s.step, 500),
      why: isUnsafeAdvice(s.why) ? '' : text(s.why, 500),
    })),
    proposed_actions: report.proposed_actions.slice(0, 2).map((a) => ({
      ...a,
      container: a.container && truncate(a.container, 128),
      reason: text(a.reason, 400),
      actionId: null,
      note: null,
    })),
    missing_data: report.missing_data.slice(0, 8).map((m) => text(m, 300)),
    injection_suspected: report.injection_suspected || suspicious.length > 0 || unsafe,
    injection_note: notes.length > 0 ? notes.join(' ') : null,
  };
}
