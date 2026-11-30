'use client';
// Per-chat Approve / Autopilot switch (BUILD-PLAN §7, §4.6). For one-to-one chats and for groups:
// the choice is that of the agent, so nothing happens by itself. A group with more than LARGE_GROUP
// members needs an explicit confirmation showing the member count before autopilot is switched on;
// that confirmation travels to the API as `largeGroupConfirmed: true` (§4.6: "Large groups need a
// second confirmation"). Privacy overrides the mode entirely (modeMarker), so the switch is hidden
// for a Private / AI off chat. No design work: two plain buttons.
import { useState } from 'react';
import type { ChatSummary } from '@mr-agent/shared';
import { LARGE_GROUP } from '../lib/extras';

export interface ModeSwitchProps {
  chat: ChatSummary;
  /** Sends the mode (and the extra confirmation) to the API; may reject with an error for the page. */
  onChange: (mode: ChatSummary['replyMode'], opts?: { largeGroupConfirmed?: boolean }) => Promise<void> | void;
  /** True while a change is in flight (the buttons are disabled). */
  busy?: boolean;
}

/** A posted message is seen by every member, so a big group asks first (§4.6). */
export function isLargeGroup(chat: ChatSummary): boolean {
  return chat.kind === 'group' && (chat.memberCount ?? 0) > LARGE_GROUP;
}

export default function ModeSwitch({ chat, onChange, busy = false }: ModeSwitchProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  if (chat.privacy !== 'normal') {
    return (
      <p data-testid="mode-locked">
        Mode: {chat.privacy === 'private' ? 'Private' : 'AI off'} (Approve / Autopilot does not apply)
      </p>
    );
  }
  const lock = busy;

  if (confirmOpen) {
    return (
      <div data-testid="large-group-confirm">
        <p>
          This group has {chat.memberCount} members. Switch Autopilot on for this group?
        </p>
        <button
          type="button"
          disabled={lock}
          onClick={() => {
            setConfirmOpen(false);
            void onChange('autopilot', { largeGroupConfirmed: true });
          }}
        >
          Confirm Autopilot
        </button>
        <button type="button" disabled={lock} onClick={() => setConfirmOpen(false)}>
          Cancel
        </button>
      </div>
    );
  }

  const pick = (mode: ChatSummary['replyMode']): void => {
    if (mode === 'autopilot' && isLargeGroup(chat)) {
      setConfirmOpen(true);
      return;
    }
    void onChange(mode);
  };

  return (
    <div role="group" aria-label="Reply mode" data-testid="mode-switch">
      <span>Mode: </span>
      <button
        type="button"
        disabled={lock || chat.replyMode === 'approve'}
        aria-pressed={chat.replyMode === 'approve'}
        onClick={() => pick('approve')}
      >
        Approve
      </button>
      <button
        type="button"
        disabled={lock || chat.replyMode === 'autopilot'}
        aria-pressed={chat.replyMode === 'autopilot'}
        onClick={() => pick('autopilot')}
      >
        Autopilot
      </button>
    </div>
  );
}
