// The autopilot gate (plan 4.10, 9; D8, D9). Pure. Contract: test/gate.test.ts header.
import type { GateResult } from '@mr-agent/shared';
import type { DraftContext, GateInput, NeededResult } from './types';

export const HOLDING_REPLY: { en: string; ar: string } = { en: '', ar: '' };

export function isAddressed(ctx: DraftContext, needed: NeededResult): boolean {
  throw new Error('not implemented');
}

export function decideGate(i: GateInput): GateResult {
  throw new Error('not implemented');
}

export function withDisclosure(text: string, ctx: DraftContext, asksIfBot: boolean): string {
  throw new Error('not implemented');
}
