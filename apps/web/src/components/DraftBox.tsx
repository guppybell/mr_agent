'use client';
// Draft box (BUILD-PLAN §7, stage 3): one card per pending draft with Approve / Edit / Discard and a
// "why" view that shows the gate reasons (why the brain would or would not send it on its own,
// §9). Approve sends the draft text, Edit sends the agent's own wording (the API stores those as
// 'approved' and 'edited'), Discard drops it. Nothing here talks to the network: the page owns the
// API calls and the offline queue, so a draft approved while offline is queued the same way.
import { useState } from 'react';
import type { DraftView } from '@mr-agent/shared';
import { timeLabel, verdictLabel } from '../lib/format';

/** Plain words for a gate reason code (the API sends machine codes). */
export const GATE_REASON_LABELS: Record<string, string> = {
  price_unverified: 'Price or availability is not confirmed by the listing facts',
  needs_agent: 'Needs the agent to answer',
  private_details: 'Would share private details',
  ai_loop: 'The other side may be an assistant too',
  rate_limited: 'Too many autopilot replies recently',
  night: 'Outside the allowed reply hours',
  restriction: 'The number is restricted',
  no_facts: 'No library fact backs the answer',
};

/** Human text for a gate reason; an unknown code is shown as is, so nothing is hidden. */
export function gateReasonLabel(code: string): string {
  return GATE_REASON_LABELS[code] ?? code;
}

export interface DraftBoxProps {
  draft: DraftView;
  /** Approve as is (text undefined) or with the agent's edit (text set). */
  onApprove: (draft: DraftView, text?: string) => void;
  onDiscard: (draft: DraftView) => void;
  /** Interactive but waiting for a slower action (edit box open, request in flight). */
  disabled?: boolean;
  now?: number;
}

export default function DraftBox({ draft, onApprove, onDiscard, disabled = false, now }: DraftBoxProps) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(draft.text ?? '');
  const [whyOpen, setWhyOpen] = useState(false);
  const locked = disabled || draft.verdict !== 'pending';

  const approve = (edited?: string): void => {
    onApprove(draft, edited);
    setEditing(false);
  };

  return (
    <li data-testid={`draft-${draft.id}`} data-verdict={draft.verdict}>
      <p>
        <strong>{verdictLabel(draft.verdict)}</strong> · {timeLabel(draft.createdAt, now)}
      </p>
      {editing ? (
        <textarea
          aria-label="Edit draft"
          data-testid={`draft-edit-${draft.id}`}
          value={text}
          dir="auto"
          onChange={e => setText(e.target.value)}
          rows={4}
        />
      ) : (
        <p data-testid={`draft-text-${draft.id}`} dir="auto">
          {draft.text ?? ''}
        </p>
      )}

      <span>
        <button type="button" disabled={locked || (!editing && !(draft.text ?? '').trim())} onClick={() => approve()}>
          Approve
        </button>
        {editing ? (
          <>
            <button type="button" disabled={disabled || !text.trim()} onClick={() => approve(text.trim())}>
              Send edited
            </button>
            <button
              type="button"
              onClick={() => {
                setText(draft.text ?? '');
                setEditing(false);
              }}
            >
              Close
            </button>
          </>
        ) : (
          <button type="button" disabled={locked} onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
        <button type="button" disabled={locked} onClick={() => onDiscard(draft)}>
          Discard
        </button>
        <button type="button" aria-expanded={whyOpen} onClick={() => setWhyOpen(v => !v)}>
          Why
        </button>
      </span>

      {whyOpen && (
        <div data-testid={`draft-why-${draft.id}`}>
          <p data-testid={`draft-gate-${draft.id}`}>
            {draft.gate.passed ? 'Gate: passed, safe to send on its own.' : 'Gate: held, needs you.'}
          </p>
          {draft.gate.reasons.length > 0 ? (
            <ul>
              {draft.gate.reasons.map((r, i) => (
                <li key={`${r}-${i}`} data-testid={`draft-reason-${draft.id}-${i}`}>
                  {gateReasonLabel(r)}
                </li>
              ))}
            </ul>
          ) : (
            <p>No reasons given.</p>
          )}
        </div>
      )}
    </li>
  );
}
