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
export {};
