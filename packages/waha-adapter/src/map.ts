// CONTRACT (S7 lead): pure mapping from WAHA (GOWS engine) shapes to our engine seam types.
// No I/O, never throws on unknown input. Tests: test/map.test.ts (they are the spec; read them).
//
// Canonical jids are Baileys-style, so rows stored through WAHA match rows stored through Baileys:
//   '971501234567@c.us'  <->  '971501234567@s.whatsapp.net';  '@g.us', '@lid', '@newsletter' unchanged.
//
// export function toBaileysJid(jid: string): string
// export function toWahaJid(jid: string): string
// export interface ParsedWahaId { fromMe: boolean; chatJid: string; keyId: string; participant: string | null }
// export function parseWahaMessageId(id: unknown): ParsedWahaId | null
//   'false_971501234567@c.us_3EB0AB'                 -> { fromMe:false, chatJid:'971501234567@s.whatsapp.net', keyId:'3EB0AB', participant:null }
//   'true_120363000000000000@g.us_ABC_971509999999@c.us' -> { fromMe:true, chatJid:'120363000000000000@g.us', keyId:'ABC', participant:'971509999999@s.whatsapp.net' }
//   an object { _serialized: '...' } is read like the string; anything else (no 'true_'/'false_' prefix) -> null
// export function serializeWahaId(fromMe: boolean, chatJid: string, keyId: string, participant?: string | null): string
//   inverse of parseWahaMessageId (jids converted back to WAHA form)
// export function mapStatus(status: unknown): ConnectionState
//   'WORKING' -> 'open'; 'FAILED' | 'STOPPED' -> 'close'; everything else -> 'connecting'
// export function restrictionFromMe(me: unknown): Restriction | null
//   reads me.messageCapping.cappingStatus and me.reachoutTimelock.isActive; null when neither field is present.
//   precedence: CAPPED -> 'capped', SECOND_WARNING -> 'second_warning', timelock active -> 'timelock',
//   FIRST_WARNING -> 'first_warning', else 'none'
// export function mapMessage(payload: unknown): NormalizedMessage | null      (null when there is no usable id)
// export function mapGroup(raw: unknown, meJid?: string | null): GroupInfo | null   (GOWS and v2 shapes)
// export function mapWebhook(envelope: unknown): EngineEvent[]                 (unknown events -> [])
export {};
