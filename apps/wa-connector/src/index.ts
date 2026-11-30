/**
 * WhatsApp Web connector — test spike.
 *
 * Links one number as a linked device (QR or pairing code), keeps the session
 * alive, logs every event we care about to data/events.jsonl, and exposes a
 * small local HTTP API so we can send messages and read/set labels by hand.
 *
 * It never sends anything on its own: no AI, no auto-replies.
 *
 * Env:
 *   CONTROL_TOKEN=<32+ random chars>  REQUIRED. Bearer token for the control API (min 16 chars).
 *   PAIR_PHONE=9715XXXXXXXX  link with a pairing code instead of a QR (digits only, with country code)
 *   PORT=3001                local control API port
 *   WA_PROXY=http://host:port  route the session through this proxy (falls back to HTTPS_PROXY).
 *                            In production each number gets its own stable proxy/IP.
 *
 * Stage 0 safety (BUILD-PLAN.md section 14; r19 findings 1 and 2):
 *   - the control API refuses to start without CONTROL_TOKEN and checks it (bearer, constant time);
 *   - any request with an Origin header, or a non-local Host, is refused before it is handled;
 *   - POST bodies must be application/json and at most 64 KiB;
 *   - error replies are generic;
 *   - logs and data/events.jsonl carry ids, lengths and types only: never message text, phone
 *     numbers, jids, push names, pairing codes or tokens. The pairing code is printed to the
 *     console once because the owner has to type it.
 */
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from 'baileys';
import { Boom } from '@hapi/boom';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import pino from 'pino';
import QRCode from 'qrcode';
import { normalizeMessage } from '@mr-agent/core';
import {
  GENERIC_ERRORS,
  MAX_BODY_BYTES,
  TOKEN_ENV,
  checkBody,
  errorReply,
  guardRequest,
  idSuffix,
  labelAssociationLine,
  labelAssociationRecord,
  labelEditLine,
  labelEditRecord,
  messageRecord,
  pairingRecord,
  parseJsonBody,
  readControlToken,
  redactJid,
} from './guard';

const AUTH_DIR = '.wa-auth';
const DATA_DIR = 'data';
const PORT = Number(process.env.PORT ?? 3001);
const PAIR_PHONE = process.env.PAIR_PHONE?.replace(/\D/g, '');
const PROXY = process.env.WA_PROXY ?? process.env.HTTPS_PROXY ?? process.env.https_proxy;
const proxyAgent = PROXY ? new HttpsProxyAgent(PROXY) : undefined;

// Refuse to start without a real token: an unauthenticated control API can send WhatsApp
// messages from the agent's number for any web page the agent opens (r19 finding 1).
const controlToken = readControlToken(process.env);
if ('error' in controlToken) {
  console.error(`[startup] ${controlToken.error}; ${TOKEN_ENV} must come from the environment`);
  process.exit(1);
}
const TOKEN = controlToken.token;

mkdirSync(DATA_DIR, { recursive: true });
const logger = pino({ level: process.env.LOG_LEVEL ?? 'warn' });

// ---- state visible through /status -----------------------------------------
// Only ids (masked) and counts: /status must not leak phone numbers either.
const state = {
  connection: 'starting' as string,
  me: null as string | null,
  connectedAt: null as string | null,
  reconnects: 0,
  lastDisconnect: null as null | { at: string; code?: number; reason: string },
  counts: { in: 0, out: 0, echo: 0, statusUpdates: 0, labelEvents: 0 },
  labels: new Map<string, { id: string; name: string; color: number; deleted: boolean }>(),
};

function record(type: string, payload: unknown) {
  const line = JSON.stringify({ at: new Date().toISOString(), type, payload });
  appendFileSync(join(DATA_DIR, 'events.jsonl'), line + '\n');
}

function toJid(to: string): string {
  if (to.includes('@')) return to;
  return `${to.replace(/\D/g, '')}@s.whatsapp.net`;
}

let sock: WASocket | null = null;
let backoffMs = 1_000;

async function connect() {
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  let version: [number, number, number] | undefined;
  try {
    version = (await fetchLatestBaileysVersion()).version;
  } catch {
    // fall back to the version bundled with the library
  }

  sock = makeWASocket({
    auth,
    version,
    logger,
    browser: Browsers.macOS('Desktop'),
    markOnlineOnConnect: false, // don't make the agent look "online" because of us
    syncFullHistory: false,
    agent: proxyAgent, // websocket
    fetchAgent: proxyAgent, // media upload/download
  });
  const s = sock;

  s.ev.on('creds.update', saveCreds);

  let pairingRequested = false;
  s.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;

    if (qr) {
      if (PAIR_PHONE && !pairingRequested && !s.authState.creds.registered) {
        pairingRequested = true;
        const code = await s.requestPairingCode(PAIR_PHONE);
        // The owner must type this code on the phone, so it goes to the console once. It is
        // never written to data/events.jsonl, and the phone number never appears anywhere.
        console.log(`\nPAIRING CODE: ${code}\nWhatsApp > Linked devices > Link a device > Link with phone number instead\n`);
        record('pairing_code', pairingRecord(PAIR_PHONE));
      } else if (!PAIR_PHONE) {
        await QRCode.toFile(join(DATA_DIR, 'qr.png'), qr, { width: 512, margin: 2 });
        console.log('\nScan this QR (also saved to data/qr.png):');
        console.log(await QRCode.toString(qr, { type: 'terminal', small: true }));
      }
    }

    if (connection) {
      state.connection = connection;
      console.log(`[connection] ${connection}`);
    }

    if (connection === 'open') {
      backoffMs = 1_000;
      state.me = redactJid(s.user?.id ?? null);
      state.connectedAt = new Date().toISOString();
      record('connected', { me: state.me });
    }

    if (connection === 'close') {
      const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      // The socket's error text can embed ids or payloads, so log the code only.
      const reason = code === undefined ? 'unknown' : `code ${code}`;
      state.lastDisconnect = { at: new Date().toISOString(), code, reason };
      record('disconnected', state.lastDisconnect);

      if (code === DisconnectReason.loggedOut) {
        console.log('[connection] logged out from the phone. Clearing session; restart to link again.');
        rmSync(AUTH_DIR, { recursive: true, force: true });
        process.exit(1);
      }
      state.reconnects++;
      const wait = code === DisconnectReason.restartRequired ? 0 : backoffMs;
      backoffMs = Math.min(backoffMs * 2, 60_000);
      console.log(`[connection] closed (${code ?? '?'} ${reason}); reconnecting in ${wait} ms`);
      setTimeout(() => connect().catch((e) => console.error('[connection] reconnect failed (code %s)', (e as Boom | undefined)?.output?.statusCode ?? '?')), wait);
    }
  });

  // Incoming messages, plus our own sends and messages the agent sends from the phone ("echoes")
  s.ev.on('messages.upsert', ({ messages, type }) => {
    for (const m of messages) {
      const jid = m.key.remoteJid ?? '';
      if (jid === 'status@broadcast') continue;
      const fromMe = !!m.key.fromMe;
      if (fromMe) state.counts.echo++;
      else state.counts.in++;
      // Normalise without baileys types leaking in, then keep only ids, types and lengths:
      // data/events.jsonl must never hold message text, phone numbers or names (r19 finding 2).
      const n = normalizeMessage(m as unknown);
      const entry = messageRecord({
        upsertType: type, // 'notify' = live, 'append' = history/sync
        id: m.key.id,
        chatJid: n?.chatJid || jid,
        isGroup: n?.isGroup ?? jid.endsWith('@g.us'),
        fromMe,
        senderJid: fromMe ? null : (n?.senderJid ?? m.key.participant ?? jid),
        senderAltJid: n?.senderAltJid ?? null,
        tsSec: n?.tsSec ?? Number(m.messageTimestamp ?? 0),
        pushName: n?.pushName ?? m.pushName ?? null,
        type: n?.type ?? null,
        text: n?.text ?? null,
        quotedId: n?.quotedId ?? null,
        targetId: n?.targetId ?? null,
        viewOnce: n?.viewOnce,
        ephemeral: n?.ephemeral,
        media: n?.media ?? null,
      });
      record('message', entry);
      if (type === 'notify') {
        // ids only: direction, location (server + length), message id. No flags, no text.
        console.log(`[msg] ${fromMe ? '→' : '←'} ${redactJid(jid)} id=${idSuffix(m.key.id)}`);
      }
    }
  });

  s.ev.on('messages.update', (updates) => {
    for (const u of updates) {
      state.counts.statusUpdates++;
      record('message_status', { id: u.key.id, chat: redactJid(u.key.remoteJid), update: u.update });
    }
  });

  s.ev.on('labels.edit', (label) => {
    state.counts.labelEvents++;
    state.labels.set(label.id, {
      id: label.id,
      name: label.name,
      color: label.color,
      deleted: !!label.deleted,
    });
    // Label names are owner content and can contain a phone number: record the length only.
    record('label_edit', labelEditRecord(label));
    console.log(labelEditLine(label));
  });

  s.ev.on('labels.association', (event) => {
    state.counts.labelEvents++;
    // The association carries chatId (a jid = a phone number) and a message id: never write the
    // whole object; the record keeps the types, the label id and a masked chat.
    record('label_association', labelAssociationRecord(event));
    console.log(labelAssociationLine(event));
  });
}

// ---- local control API -------------------------------------------------------
/**
 * Reads a JSON body under the size cap. Resolves null when the body is too large (the caller
 * replies 413 and the connection is closed) so a slow, unbounded upload cannot exhaust memory.
 */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

createServer(async (req, res) => {
  const reply = (code: number, data: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(data, null, 2));
  };
  const replyAndClose = (code: number, data: unknown) => {
    reply(code, data);
    res.on('finish', () => req.destroy());
  };
  try {
    // Stage 0 gate: Origin refused, local Host only, bearer token, JSON body cap (r19 finding 1).
    const gate = guardRequest(
      { method: req.method ?? '', url: req.url ?? '/', headers: req.headers as Record<string, string | string[] | undefined> },
      TOKEN,
    );
    if (!gate.ok) {
      if (gate.status === 401) res.setHeader('www-authenticate', 'Bearer');
      return reply(gate.status, { error: gate.error });
    }
    const path = gate.path;

    if (req.method === 'GET' && path === '/status') {
      return reply(200, { ...state, labels: state.labels.size });
    }
    if (req.method === 'GET' && path === '/labels') {
      return reply(200, [...state.labels.values()]);
    }

    if (!sock || state.connection !== 'open') return reply(503, { error: GENERIC_ERRORS.notConnected });

    if (req.method === 'POST' && path === '/send') {
      const raw = await readBody(req);
      if (raw === null) return replyAndClose(413, { error: GENERIC_ERRORS.tooLarge });
      if (checkBody(raw, { max: MAX_BODY_BYTES, declaredLength: req.headers['content-length'] }) !== null) {
        return reply(413, { error: GENERIC_ERRORS.tooLarge });
      }
      const parsed = parseJsonBody(raw);
      if (parsed === null) return reply(400, { error: GENERIC_ERRORS.invalidJson });
      const { to, text } = parsed;
      if (typeof to !== 'string' || typeof text !== 'string' || !to || !text) {
        return reply(400, { error: GENERIC_ERRORS.badRequest });
      }
      const jid = jidNormalizedUser(toJid(to));
      const sent = await sock.sendMessage(jid, { text });
      state.counts.out++;
      // No text, no raw jid: the message id and the text length only.
      record('sent_by_api', { to: redactJid(jid), id: sent?.key.id, textLen: text.length });
      return reply(200, { ok: true, id: sent?.key.id });
    }

    if (req.method === 'POST' && path === '/label') {
      const raw = await readBody(req);
      if (raw === null) return replyAndClose(413, { error: GENERIC_ERRORS.tooLarge });
      if (checkBody(raw, { max: MAX_BODY_BYTES, declaredLength: req.headers['content-length'] }) !== null) {
        return reply(413, { error: GENERIC_ERRORS.tooLarge });
      }
      const parsed = parseJsonBody(raw);
      if (parsed === null) return reply(400, { error: GENERIC_ERRORS.invalidJson });
      const { chat, labelId, action } = parsed;
      if (typeof chat !== 'string' || !chat || (typeof labelId !== 'string' && typeof labelId !== 'number') || labelId === '') {
        return reply(400, { error: GENERIC_ERRORS.badRequest });
      }
      const jid = toJid(chat);
      if (action === 'remove') await sock.removeChatLabel(jid, String(labelId));
      else await sock.addChatLabel(jid, String(labelId));
      record('label_set_by_api', { chat: redactJid(jid), labelId: String(labelId), action: action ?? 'add' });
      return reply(200, { ok: true });
    }

    return reply(404, { error: GENERIC_ERRORS.notFound });
  } catch {
    // Generic reply: exception messages can contain ids or payloads.
    return reply(500, errorReply(undefined));
  }
}).listen(PORT, '127.0.0.1', () => console.log(`control API on http://127.0.0.1:${PORT} (bearer token required)`));

connect().catch((e) => {
  // Error messages from baileys can embed jids; log the code only.
  console.error('[connection] connect failed (code %s)', (e as Boom | undefined)?.output?.statusCode ?? '?');
  process.exit(1);
});
