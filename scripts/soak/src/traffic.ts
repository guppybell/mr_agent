// CONTRACT (S7 lead): seeded fake traffic for the soak and chaos harnesses. Pure, deterministic. No I/O.
// Spec: scripts/soak/test/traffic.test.ts.
//
// export type Profile = 'quiet' | 'busy' | 'group'     // plan 13: three spare numbers (quiet, busy, group-heavy)
// export interface ProfileSpec { dmChats: number; groupChats: number; meanGapMs: number; groupShare: number }
// export const PROFILES: Record<Profile, ProfileSpec>
//   quiet: { dmChats: 5,  groupChats: 0,  meanGapMs: 60_000, groupShare: 0 }
//   busy:  { dmChats: 40, groupChats: 2,  meanGapMs: 3_000,  groupShare: 0.1 }
//   group: { dmChats: 5,  groupChats: 10, meanGapMs: 5_000,  groupShare: 0.7 }
// export interface TrafficOptions { profile: Profile; seed: number; durationMs: number; sessionKey: string; dupRate?: number }  // dupRate default 0.05
// export interface TrafficItem { atMs: number; chatKey: string; chatKind: 'dm' | 'group'; waId: string; order: number; deliveries: 1 | 2 }
// export function rng(seed: number): () => number   // mulberry32, values in [0, 1)
// export function generateTraffic(o: TrafficOptions): TrafficItem[]
//   items sorted by atMs, all atMs in [0, durationMs); gaps are exponential with the profile's mean;
//   chatKey: dm -> `9715${7-digit zero-padded index}@s.whatsapp.net` style unique per session, group -> `1203630${index}@g.us`
//   (exact formats in the test); waId unique: `${sessionKey}-${n}` with n = 1.. in time order;
//   order = 1.. per chat in time order; deliveries = 2 with probability dupRate (the same message delivered twice).
export type Profile = 'quiet' | 'busy' | 'group';
export interface ProfileSpec { dmChats: number; groupChats: number; meanGapMs: number; groupShare: number }

// Plan 13: three spare numbers — quiet (cold), busy (typical DM load), group (group-heavy).
export const PROFILES: Record<Profile, ProfileSpec> = {
  quiet: { dmChats: 5, groupChats: 0, meanGapMs: 60_000, groupShare: 0 },
  busy: { dmChats: 40, groupChats: 2, meanGapMs: 3_000, groupShare: 0.1 },
  group: { dmChats: 5, groupChats: 10, meanGapMs: 5_000, groupShare: 0.7 },
};

export interface TrafficOptions { profile: Profile; seed: number; durationMs: number; sessionKey: string; dupRate?: number }
export interface TrafficItem { atMs: number; chatKey: string; chatKind: 'dm' | 'group'; waId: string; order: number; deliveries: 1 | 2 }

const DEFAULT_DUP_RATE = 0.05;

/** mulberry32 PRNG: deterministic, uniform values in [0, 1). */
export function rng(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const dmChatKey = (index: number): string => `97150${String(index).padStart(7, '0')}@s.whatsapp.net`;
const groupChatKey = (index: number): string => `1203630000${String(index).padStart(8, '0')}@g.us`;

export function generateTraffic(o: TrafficOptions): TrafficItem[] {
  const spec = PROFILES[o.profile];
  const dupRate = o.dupRate ?? DEFAULT_DUP_RATE;
  const r = rng(o.seed);
  const items: TrafficItem[] = [];
  const orderByChat = new Map<string, number>();
  let t = 0;
  while (true) {
    // Exponential inter-arrival gaps: -ln(1 - u) * mean.
    t += -Math.log(1 - r()) * spec.meanGapMs;
    if (t >= o.durationMs) break;
    const kind: 'dm' | 'group' = spec.groupChats > 0 && r() < spec.groupShare ? 'group' : 'dm';
    const count = kind === 'group' ? spec.groupChats : spec.dmChats;
    const index = Math.floor(r() * count);
    const chatKey = kind === 'group' ? groupChatKey(index) : dmChatKey(index);
    const order = (orderByChat.get(chatKey) ?? 0) + 1;
    orderByChat.set(chatKey, order);
    const deliveries: 1 | 2 = r() < dupRate ? 2 : 1;
    const n = items.length + 1;
    items.push({ atMs: Math.floor(t), chatKey, chatKind: kind, waId: `${o.sessionKey}-${n}`, order, deliveries });
  }
  return items;
}
