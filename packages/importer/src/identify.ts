// Import identification: pick the chat and confirm which side is "me".
// Contract: packages/importer/test/identify.test.ts (header comment), plan 10 step 4.
import type { ExportMessage } from '@mr-agent/core';

export interface SenderStat {
  name: string;
  messages: number;
  first: string; // ts
  last: string; // ts
}

export interface ChatCandidate {
  chatId: string;
  title: string | null;
  kind: 'dm' | 'group';
}

// Directional formatting marks that WhatsApp inserts around names.
const MARKS_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

function normalise(name: string): string {
  return name
    .normalize('NFC')
    .replace(MARKS_RE, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

// For chat titles: emoji and punctuation also removed before matching.
function normaliseTitle(title: string): string {
  return normalise(title)
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]/gu, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function senderStats(messages: ExportMessage[]): SenderStat[] {
  const map = new Map<string, SenderStat>();
  for (const m of messages) {
    if (m.sender === null) continue;
    const stat = map.get(m.sender);
    if (!stat) {
      map.set(m.sender, { name: m.sender, messages: 1, first: m.ts, last: m.ts });
    } else {
      stat.messages += 1;
      if (m.ts < stat.first) stat.first = m.ts;
      if (m.ts > stat.last) stat.last = m.ts;
    }
  }
  return [...map.values()].sort((a, b) => b.messages - a.messages || a.name.localeCompare(b.name));
}

export function guessMe(stats: SenderStat[], agentNames: string[]): { meName: string | null; confident: boolean } {
  const agents = agentNames.map(normalise).filter((n) => n.length > 0);
  if (agents.length === 0) return { meName: null, confident: false };

  const exact = stats.find((s) => agents.includes(normalise(s.name)));
  if (exact) return { meName: exact.name, confident: true };

  const longAgents = agents.filter((a) => a.length >= 3);
  const partial = stats.filter((s) => {
    const n = normalise(s.name);
    return longAgents.some((a) => n.startsWith(a) || n.includes(a));
  });
  if (partial.length === 1) return { meName: partial[0].name, confident: false };
  return { meName: null, confident: false };
}

const GROUP_SYSTEM_RE =
  /created group|created this group|changed the subject|added|left$|removed|joined using this group's invite link|أنشأ|أضاف|غادر/i;

export function isGroupExport(messages: ExportMessage[]): boolean {
  const senders = new Set<string>();
  for (const m of messages) {
    if (m.sender === null) {
      if (GROUP_SYSTEM_RE.test(m.text)) return true;
    } else {
      senders.add(m.sender);
    }
  }
  return senders.size > 2;
}

function tokens(title: string): Set<string> {
  return new Set(normaliseTitle(title).split(' ').filter((t) => t.length > 0));
}

export function rankChats(
  chatName: string | null,
  candidates: ChatCandidate[],
  opts: { group?: boolean } = {},
): { chatId: string; score: number }[] {
  const wanted = chatName === null ? '' : normaliseTitle(chatName);
  if (wanted.length === 0) return [];

  const wantedTokens = tokens(wanted);
  const out: { chatId: string; score: number; title: string }[] = [];

  for (const c of candidates) {
    if (c.title === null) continue;
    const title = normaliseTitle(c.title);
    if (title.length === 0) continue;

    let score: number;
    if (title === wanted) {
      score = 1;
    } else if (title.includes(wanted) || wanted.includes(title)) {
      score = 0.8;
    } else {
      const other = tokens(title);
      const shared = [...wantedTokens].filter((t) => other.has(t)).length;
      const union = new Set([...wantedTokens, ...other]).size;
      score = union === 0 ? 0 : (shared / union) * 0.7;
    }

    if (opts.group !== undefined && (c.kind === 'group') !== opts.group) score = score / 2;
    if (score <= 0) continue;
    out.push({ chatId: c.chatId, score, title: c.title });
  }

  out.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  return out.map(({ chatId, score }) => ({ chatId, score }));
}
