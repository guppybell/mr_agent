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
 *   PAIR_PHONE=9715XXXXXXXX  link with a pairing code instead of a QR (digits only, with country code)
 *   PORT=3001                local control API port
 *   WA_PROXY=http://host:port  route the session through this proxy (falls back to HTTPS_PROXY).
 *                            In production each number gets its own stable proxy/IP.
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
import { createServer, type IncomingMessage } from 'node:http';
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import pino from 'pino';
import QRCode from 'qrcode';

const AUTH_DIR = '.wa-auth';
const DATA_DIR = 'data';
const PORT = Number(process.env.PORT ?? 3001);
const PAIR_PHONE = process.env.PAIR_PHONE?.replace(/\D/g, '');
const PROXY = process.env.WA_PROXY ?? process.env.HTTPS_PROXY ?? process.env.https_proxy;
const proxyAgent = PROXY ? new HttpsProxyAgent(PROXY) : undefined;

mkdirSync(DATA_DIR, { recursive: true });
const logger = pino({ level: process.env.LOG_LEVEL ?? 'warn' });

// ---- state visible through /status -----------------------------------------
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

function textOf(m: WAMessage): string | null {
  const msg = m.message;
  if (!msg) return null;
  return (
    msg.conversation ??
    msg.extendedTextMessage?.text ??
    msg.imageMessage?.caption ??
    msg.videoMessage?.caption ??
    msg.documentMessage?.fileName ??
    (msg.audioMessage ? '[voice/audio]' : null) ??
    (msg.stickerMessage ? '[sticker]' : null) ??
    Object.keys(msg)[0] ??
    null
  );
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
        console.log(`\nPAIRING CODE: ${code}\nWhatsApp > Linked devices > Link a device > Link with phone number instead\n`);
        record('pairing_code', { phone: PAIR_PHONE });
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
      state.me = s.user?.id ?? null;
      state.connectedAt = new Date().toISOString();
      record('connected', { me: state.me });
    }

    if (connection === 'close') {
      const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      const reason = lastDisconnect?.error?.message ?? 'unknown';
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
      setTimeout(() => connect().catch((e) => console.error('reconnect failed', e)), wait);
    }
  });

  // Incoming messages, plus our own sends and messages the agent sends from the phone ("echoes")
  s.ev.on('messages.upsert', ({ messages, type }) => {
    for (const m of messages) {
      const jid = m.key.remoteJid ?? '';
      if (jid === 'status@broadcast') continue;
      const fromMe = !!m.key.fromMe;
      const isGroup = jid.endsWith('@g.us');
      if (fromMe) state.counts.echo++;
      else state.counts.in++;
      const entry = {
        upsertType: type, // 'notify' = live, 'append' = history/sync
        id: m.key.id,
        chat: jid,
        group: isGroup,
        fromMe,
        sender: fromMe ? 'agent_or_us' : (m.key.participant ?? jid),
        pushName: m.pushName ?? null,
        timestamp: Number(m.messageTimestamp ?? 0),
        text: textOf(m),
      };
      record('message', entry);
      if (type === 'notify') {
        console.log(`[msg] ${fromMe ? '→' : '←'} ${jid}${isGroup ? ' (group)' : ''}: ${entry.text ?? ''}`);
      }
    }
  });

  s.ev.on('messages.update', (updates) => {
    for (const u of updates) {
      state.counts.statusUpdates++;
      record('message_status', { id: u.key.id, chat: u.key.remoteJid, update: u.update });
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
    record('label_edit', label);
    console.log(`[label] ${label.deleted ? 'deleted' : 'edit'} ${label.id} "${label.name}"`);
  });

  s.ev.on('labels.association', ({ association, type }) => {
    state.counts.labelEvents++;
    record('label_association', { type, association });
    console.log(`[label] ${type} ${JSON.stringify(association)}`);
  });
}

// ---- local control API -------------------------------------------------------
async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

createServer(async (req, res) => {
  const reply = (code: number, data: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data, null, 2));
  };
  try {
    const url = new URL(req.url ?? '/', 'http://x');

    if (req.method === 'GET' && url.pathname === '/status') {
      return reply(200, { ...state, labels: state.labels.size });
    }
    if (req.method === 'GET' && url.pathname === '/labels') {
      return reply(200, [...state.labels.values()]);
    }

    if (!sock || state.connection !== 'open') return reply(503, { error: 'not connected' });

    if (req.method === 'POST' && url.pathname === '/send') {
      const { to, text } = await body(req);
      if (!to || !text) return reply(400, { error: 'need {to, text}' });
      const jid = jidNormalizedUser(toJid(to));
      const sent = await sock.sendMessage(jid, { text });
      state.counts.out++;
      record('sent_by_api', { to: jid, id: sent?.key.id, text });
      return reply(200, { ok: true, id: sent?.key.id, to: jid });
    }

    if (req.method === 'POST' && url.pathname === '/label') {
      const { chat, labelId, action } = await body(req);
      if (!chat || !labelId) return reply(400, { error: 'need {chat, labelId, action: add|remove}' });
      const jid = toJid(chat);
      if (action === 'remove') await sock.removeChatLabel(jid, String(labelId));
      else await sock.addChatLabel(jid, String(labelId));
      record('label_set_by_api', { chat: jid, labelId, action: action ?? 'add' });
      return reply(200, { ok: true });
    }

    return reply(404, { error: 'not found' });
  } catch (e: any) {
    return reply(500, { error: e?.message ?? String(e) });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`control API on http://127.0.0.1:${PORT}`));

connect().catch((e) => {
  console.error(e);
  process.exit(1);
});
