/**
 * WhatsApp pairing-code server — CodeWords personal-number route.
 *
 * Links a WhatsApp number via Linked Devices (WhatsApp Web protocol),
 * using @whiskeysockets/baileys. NO Meta Cloud API, NO access token,
 * NO Phone Number ID, NO WABA ID.
 *
 * Flow (same as CodeWords):
 *   1. POST /pairing-code { phone: "15551234567" }  (digits only, with country code)
 *   2. Server returns an 8-character code.
 *   3. On the phone: WhatsApp > Settings > Linked Devices > Link a Device
 *      > "Link with phone number instead" > enter the 8-character code.
 *   4. The session is saved in ./sessions/ and survives restarts.
 *   Alternative: GET /qr and scan the QR code instead.
 *
 * HONEST WARNING: Baileys re-implements the WhatsApp Web protocol.
 * It is NOT the official Meta WhatsApp Business Platform / Cloud API,
 * it is NOT Meta verified, and WhatsApp can disconnect the session or
 * temporarily (sometimes permanently) ban a number for bulk, cold or
 * spammy messaging. Use it only with known, opted-in contacts, at low
 * volume, and never for bulk outreach. See README.md.
 *
 * Baileys API verified 2026-12-01 from the official docs:
 *   - makeWASocket({ auth, browser: Browsers.ubuntu('...') })
 *     (printQRInTerminal is deprecated — do not set it)
 *   - useMultiFileAuthState('./sessions'), sock.ev.on('creds.update', saveCreds)
 *   - sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => ...)
 *   - sock.requestPairingCode('15551234567') — digits only, country code, no +
 *   - sock.sendMessage('15551234567@s.whatsapp.net', { text })
 *   - DisconnectReason.loggedOut — do not auto-reconnect after a logout.
 */

require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { Boom } = require('@hapi/boom');
const makeWASocket = require('@whiskeysockets/baileys').default;
const {
  useMultiFileAuthState,
  Browsers,
  DisconnectReason,
} = require('@whiskeysockets/baileys');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const API_KEY = process.env.API_KEY || '';
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const SESSION_DIR = path.join(__dirname, 'sessions');
const MESSAGES_FILE = path.join(__dirname, 'messages.json');
const MAX_MESSAGES = 500;

if (!API_KEY) {
  console.warn('[warn] API_KEY is not set. /pairing-code and /send are open. Set API_KEY in .env before exposing this server.');
}
if (!WEBHOOK_URL) {
  console.log('[info] WEBHOOK_URL is not set. Incoming messages will only be logged to messages.json.');
}

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---- in-memory WhatsApp state (never persisted: pairing codes, QR) ----
let sock = null;
let connectionState = 'starting'; // starting | connecting | open | close | qr
let lastQr = null;
let lastSeen = null;
let pairingPending = null; // { phone, requestedAt } — code itself is NOT stored
let reconnectTimer = null;

function linkedPhone() {
  try {
    const id = sock && sock.user && sock.user.id;
    if (!id) return null;
    return String(id).split(':')[0];
  } catch (_) {
    return null;
  }
}

function isConnected() {
  return connectionState === 'open' && !!sock;
}

function requireApiKey(req, res, next) {
  if (!API_KEY) return next();
  const supplied = req.get('x-api-key') || req.body?.apiKey || '';
  if (supplied !== API_KEY) {
    return res.status(401).json({ ok: false, error: 'unauthorized', message: 'Missing or wrong x-api-key header.' });
  }
  return next();
}

/** Digits only, with country code, no +, spaces, brackets or dashes.
 *  Strict: formatted numbers are rejected here, matching the Baileys
 *  docs (requestPairingCode would fail on them anyway). */
function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  if (!/^\d{8,15}$/.test(raw)) return null;
  return raw;
}

// ---- message log (local file, capped) ----
function loadMessages() {
  try {
    const data = JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (_) {
    return [];
  }
}
function appendMessage(entry) {
  try {
    const list = loadMessages();
    list.push(entry);
    fs.writeFileSync(MESSAGES_FILE, JSON.stringify(list.slice(-MAX_MESSAGES), null, 2));
  } catch (err) {
    console.error('[messages] could not write messages.json:', err.message);
  }
}
function extractText(msg) {
  if (!msg || !msg.message) return '';
  const m = msg.message;
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  );
}
async function forwardToWebhook(entry) {
  if (!WEBHOOK_URL) return;
  try {
    const res = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
    });
    if (!res.ok) console.warn('[webhook] non-OK status:', res.status);
  } catch (err) {
    console.warn('[webhook] forward failed:', err.message);
  }
}

// ---- Baileys socket ----
async function startWhatsApp() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  connectionState = 'connecting';
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  sock = makeWASocket({
    auth: state,
    browser: Browsers.ubuntu('CodeWords Clone'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      lastQr = qr;
      connectionState = 'qr';
    }
    if (connection) {
      connectionState = connection;
      if (connection === 'open') {
        lastSeen = new Date().toISOString();
        lastQr = null;
        pairingPending = null;
        console.log('[whatsapp] connected as', linkedPhone());
      }
      if (connection === 'close') {
        lastSeen = new Date().toISOString();
        const statusCode = lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output?.statusCode
          : null;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        console.log('[whatsapp] connection closed, statusCode=', statusCode, 'loggedOut=', loggedOut);
        if (!loggedOut) {
          reconnectTimer = setTimeout(() => { startWhatsApp().catch((e) => console.error('[whatsapp] reconnect failed:', e.message)); }, 3000);
        } else {
          console.log('[whatsapp] logged out. Session files remain; use POST /disconnect to clear them, then link again.');
        }
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages || []) {
      const text = extractText(msg);
      const entry = {
        id: msg.key?.id || null,
        from: msg.key?.remoteJid || null,
        fromMe: !!msg.key?.fromMe,
        isGroup: (msg.key?.remoteJid || '').endsWith('@g.us'),
        text,
        timestamp: new Date((msg.messageTimestamp || Date.now() / 1000) * 1000).toISOString(),
        receivedAt: new Date().toISOString(),
      };
      appendMessage(entry);
      console.log('[whatsapp] message', entry.from, entry.fromMe ? '(outgoing)' : '', text.slice(0, 120));
      await forwardToWebhook(entry);
    }
  });
}

// ---- HTTP endpoints ----
app.get('/health', (req, res) => {
  res.json({ ok: true, status: 'up', uptimeSeconds: Math.round(process.uptime()), node: process.version, whatsapp: connectionState });
});

app.get('/status', (req, res) => {
  res.json({
    ok: true,
    connected: isConnected(),
    connection: connectionState,
    phone: linkedPhone(),
    registered: !!(sock && sock.authState && sock.authState.creds && sock.authState.creds.registered),
    lastSeen,
    pairingPending: !!pairingPending,
    pairingPhone: pairingPending ? pairingPending.phone : null,
    webhookConfigured: !!WEBHOOK_URL,
  });
});

app.get('/messages', (req, res) => {
  res.json({ ok: true, messages: loadMessages().slice(-50).reverse() });
});

app.post('/pairing-code', requireApiKey, async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (!phone) {
    return res.status(400).json({
      ok: false,
      error: 'invalid_phone',
      message: 'Phone must be digits only, with country code, no + / spaces / brackets / dashes. Example: 15551234567',
    });
  }
  if (!sock) {
    return res.status(503).json({ ok: false, error: 'socket_not_ready', message: 'WhatsApp socket is not ready yet. Wait a few seconds and try again.' });
  }
  if (sock.authState?.creds?.registered) {
    return res.status(409).json({
      ok: false,
      error: 'already_connected',
      phone: linkedPhone(),
      message: 'This server is already linked to a WhatsApp number. Disconnect first (POST /disconnect) to link a different number.',
    });
  }
  try {
    // The code is returned once, to the owner, and is never logged.
    const code = await sock.requestPairingCode(phone);
    pairingPending = { phone, requestedAt: new Date().toISOString() };
    // Pairing codes expire after a few minutes; clear the pending flag.
    setTimeout(() => { if (pairingPending && pairingPending.phone === phone) pairingPending = null; }, 5 * 60 * 1000);
    return res.json({
      ok: true,
      code,
      phone,
      expiresInMinutes: 5,
      instructions: [
        'On your phone, open WhatsApp.',
        'Go to Settings > Linked Devices > Link a Device.',
        'Tap "Link with phone number instead".',
        'Enter this 8-character code.',
        'The code expires in a few minutes. If it expires, request a new one.',
      ],
    });
  } catch (err) {
    console.error('[pairing] requestPairingCode failed:', err.message);
    return res.status(503).json({
      ok: false,
      error: 'pairing_failed',
      message: 'Could not request a pairing code. The WhatsApp socket may still be connecting, or the number may be invalid / already linked elsewhere. Wait a few seconds and try again.',
      detail: err.message,
    });
  }
});

app.get('/qr', async (req, res) => {
  if (sock?.authState?.creds?.registered) {
    return res.status(409).json({ ok: false, error: 'already_connected', phone: linkedPhone(), message: 'Already linked. Disconnect first to link a different number.' });
  }
  if (!lastQr) {
    return res.status(404).json({ ok: false, error: 'no_qr', message: 'No QR code available right now. The socket may still be starting, or it is already past the QR stage. Try again in a few seconds, or use POST /pairing-code instead.' });
  }
  try {
    if (req.query.format === 'json') {
      const dataUrl = await QRCode.toDataURL(lastQr);
      return res.json({ ok: true, qrDataUrl: dataUrl });
    }
    const png = await QRCode.toBuffer(lastQr, { type: 'png', margin: 1, width: 320 });
    res.type('png').send(png);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'qr_failed', message: err.message });
  }
});

app.post('/send', requireApiKey, async (req, res) => {
  const to = normalizePhone(req.body?.to);
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!to) {
    return res.status(400).json({ ok: false, error: 'invalid_phone', message: 'Recipient "to" must be digits only, with country code, no +. Example: 15551234567' });
  }
  if (!text) {
    return res.status(400).json({ ok: false, error: 'empty_text', message: 'Message "text" must not be empty.' });
  }
  if (text.length > 4000) {
    return res.status(400).json({ ok: false, error: 'text_too_long', message: 'Message text is limited to 4000 characters.' });
  }
  if (!isConnected()) {
    return res.status(503).json({ ok: false, error: 'not_connected', message: 'WhatsApp is not connected. Link a number first with POST /pairing-code or GET /qr, then try again.' });
  }
  try {
    const result = await sock.sendMessage(`${to}@s.whatsapp.net`, { text });
    return res.json({ ok: true, messageId: result?.key?.id || null, to });
  } catch (err) {
    console.error('[send] failed:', err.message);
    return res.status(502).json({ ok: false, error: 'send_failed', message: err.message });
  }
});

app.post('/disconnect', requireApiKey, async (req, res) => {
  try { if (sock) await sock.logout().catch(() => {}); } catch (_) {}
  try { if (sock) sock.end?.(); } catch (_) {}
  sock = null;
  lastQr = null;
  pairingPending = null;
  connectionState = 'close';
  try { fs.rmSync(SESSION_DIR, { recursive: true, force: true }); } catch (_) {}
  try { fs.mkdirSync(SESSION_DIR, { recursive: true }); } catch (_) {}
  // Start a fresh, unlinked socket so a new pairing code can be requested.
  startWhatsApp().catch((e) => console.error('[whatsapp] restart after disconnect failed:', e.message));
  return res.json({ ok: true, message: 'Disconnected. Session cleared. Link a new number with POST /pairing-code or GET /qr.' });
});

app.use((err, req, res, next) => {
  console.error('[http] error:', err.message);
  res.status(500).json({ ok: false, error: 'server_error', message: 'Internal server error.' });
});

startWhatsApp()
  .then(() => {
    app.listen(PORT, HOST, () => {
      console.log(`[server] listening on http://${HOST}:${PORT}`);
      console.log('[server] test page: /   health: /health   status: /status');
    });
  })
  .catch((err) => {
    console.error('[fatal] could not start WhatsApp socket:', err);
    process.exit(1);
  });
