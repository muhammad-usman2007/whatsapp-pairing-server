# WhatsApp Pairing-Code Server

A real always-on Node.js server that links a WhatsApp number via **Linked
Devices**, the way CodeWords connects a personal number. **No Meta Cloud
API token, no Phone Number ID, no WABA ID.**

It uses `@whiskeysockets/baileys` (Baileys), a WhatsApp Web client library.
Baileys API verified 2026-12-01 from the official Baileys docs
(`baileys.wiki` / WhiskeySockets docs): `makeWASocket`,
`useMultiFileAuthState`, `sock.requestPairingCode(number)`,
`sock.sendMessage(jid, { text })`, `connection.update` events and
`DisconnectReason.loggedOut`.

## Honest warning first

This uses the **WhatsApp Web / Linked Devices protocol, not the official
Meta WhatsApp Business Platform (Cloud API)**. It is not Meta verified.

- WhatsApp can disconnect the session at any time (for example during
  maintenance). Re-link with a new pairing code if that happens.
- WhatsApp has rolling anti-spam caps. Too many new or unanswered chats,
  cold outreach, or bulk messages can trigger a temporary ban (including
  24-hour blocks) and, in repeated cases, a permanent ban with history
  lost.
- Use it only for opted-in, known contacts, at low volume. Never use it
  for bulk blasts. Start with one message to your own number, then a few
  known contacts, and increase slowly only if replies come back.
- For a business number that is an asset, the official Meta Cloud API
  route is the safer, compliant route. This server is the fast,
  CodeWords-style personal-number route.

## What it does

| Endpoint | Method | What it does |
| --- | --- | --- |
| `/` | GET | Tiny test web page: get a pairing code, see status, send a test message |
| `/health` | GET | `{ ok: true, ... }` — use this for Railway / Render health checks |
| `/status` | GET | `{ connected, phone, connection, lastSeen, registered, ... }` |
| `/pairing-code` | POST | `{ phone }` → `{ code }` (8 characters). API key required if set. |
| `/qr` | GET | QR code image (PNG), or `?format=json` for a data URL. Alternative to a pairing code. |
| `/send` | POST | `{ to, text }` → sends a WhatsApp message from the linked number. API key required if set. Only works when connected. |
| `/disconnect` | POST | Logs out, clears `./sessions/`, restarts unlinked. API key required if set. |
| `/messages` | GET | Last 50 incoming messages from the local log. |

Phone numbers are **digits only, with country code, no `+`, spaces,
brackets or dashes**. Example: `15551234567` (a fictional example number
from the Baileys docs). Never put a real number in as a default — type
your own number in the form each time.

Incoming messages are logged to `messages.json` (capped at 500) and, if
`WEBHOOK_URL` is set, forwarded as a JSON POST:
`{ id, from, fromMe, isGroup, text, timestamp, receivedAt }`.

The pairing code is returned once to the owner and is **never logged**
and never stored on disk. Session credentials live in `./sessions/`
(`useMultiFileAuthState`) so a link survives a restart. **Never commit
`./sessions/`, `messages.json`, or `.env`** — they are in `.gitignore`.

## Run locally

```bash
cd whatsapp-pairing-server
cp .env.example .env
# Edit .env and set a long random API_KEY (leave WEBHOOK_URL empty for now)
npm install
npm start
```

Open http://localhost:3000

1. Type your WhatsApp number (digits only, with country code) and, if
   you set one, your API key.
2. Click **Get pairing code**. A big 8-character code appears.
3. On your phone: WhatsApp → **Settings → Linked Devices → Link a
   Device** → **“Link with phone number instead”** → enter the code.
4. The status box changes to Connected, with your linked number.
5. Send a test message to a number you own first, from the test page
   or with curl:

```bash
curl http://localhost:3000/status

curl -X POST http://localhost:3000/send \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{"to":"15551234567","text":"Hello from the pairing server"}'
```

Do **not** attempt a real pairing with a production business number
until you have tested with a spare / personal number and read the ban
warning above.

**Known limitation in the Muse VM (2026-12-01 test):** the HTTP server
starts clean and all validation works, but Baileys' WebSocket to
`web.whatsapp.com` fails in this sandbox with a TLS error
(`wrong version number`, connection closed, status 408). The VM routes
outbound traffic through an egress proxy that plain HTTPS (curl to
web.whatsapp.com and graph.facebook.com) survives, but Baileys'
WebSocket client does not. The server does not crash — it keeps
retrying — but it cannot obtain a real pairing code or QR in this VM.
Deploy to Railway / Render, where the server has direct internet
access, and verify the pairing code there before judging the code.
That is also why no real pairing was attempted in this VM.

## Deploy on Railway (free tier)

Railway is the recommended host because it keeps the server always on
and its disk can hold `./sessions/` between restarts.

1. Push this folder to a GitHub repo (do **not** include `sessions/`,
   `messages.json`, or `.env`).
2. Go to https://railway.app → **New Project → Deploy from GitHub Repo**
   → pick the repo.
3. Railway detects Node.js. It uses `railway.json` in this folder
   (`node server.js`, health check `/health`).
4. In the Railway project, open **Variables** and add:
   - `API_KEY` — a long random string (generate one, keep it secret)
   - `WEBHOOK_URL` — optional, see below
   - `PORT` — Railway sets this itself; do not hardcode 3000
5. Add a **Volume** so the session survives restarts: in the service
   settings, add a volume mounted at `/app/sessions`.
   Without a volume, a redeploy / restart can force you to link again.
6. Click **Deploy**. Wait for the build, then open the Railway domain
   (for example `https://whatsapp-pairing-server-production.up.railway.app`).
7. Open that URL, get a pairing code, enter it on your phone as above.
8. Test: `curl https://<your-railway-domain>/health` should return
   `{"ok":true,...}` and `/status` should show `connected: true`.

Render alternative: `render.yaml` is included. Create a new Web Service
from the repo on https://render.com, use the free plan, set `API_KEY`,
and add the 1 GB persistent disk for `./sessions/` as defined in
`render.yaml`. Note: Render free web services sleep after inactivity,
which will disconnect WhatsApp until the service wakes — Railway is
better for an always-on WhatsApp link.

## How this connects to the Chat Automation Builder

The existing artifact `chat-automation-builder` is the Cody-style chat
builder (workflows, templates, Activity). It already has a Meta Cloud
API WhatsApp panel. This server is the **second, pairing-code route**
for that builder:

- **Status:** the builder (or any client) polls `GET <server>/status`
  to show “WhatsApp Live / Off” and the linked phone number.
- **Send:** when a workflow step says “send a WhatsApp message”, the
  builder calls `POST <server>/send` with header
  `x-api-key: <API_KEY>` and body `{ to, text }`, instead of calling
  Meta's Graph API. No token, no Phone Number ID is needed.
- **Incoming:** set `WEBHOOK_URL` on this server to the builder's
  inbound endpoint (or to a small relay that calls the builder). Every
  incoming WhatsApp message is POSTed there as JSON
  `{ from, text, timestamp, ... }`, so a workflow can reply to it.
  If no webhook is set, messages are only logged in `messages.json`
  and visible at `GET /messages`.

That wiring is a configuration change in the builder, not a change to
this server: point its WhatsApp “server URL” and “API key” settings at
the deployed Railway URL.

## Security

- `API_KEY` (env) is required for `POST /pairing-code`, `POST /send`
  and `POST /disconnect` whenever it is set. Send it as the
  `x-api-key` header. If `API_KEY` is empty, those endpoints are open —
  only do that on localhost behind a firewall.
- Never share the pairing code publicly, never log it, and never paste
  a session file anywhere. Anyone with `./sessions/` can send messages
  as your number.
- Keep the server URL private, or put it behind basic auth / a VPN if
  you expose it. The test page at `/` is for the owner only.
- Rotate `API_KEY` and re-link (POST `/disconnect`, then a new pairing
  code) if you think the key or the session has leaked.

## Files

- `server.js` — Express server + Baileys socket, all endpoints
- `public/index.html` — test page (pairing code, QR, status, send)
- `package.json` — Baileys 6.7.24 (stable line; 7.x is a release
  candidate), Express, qrcode, dotenv, @hapi/boom
- `.env.example` — env template (copy to `.env`, never commit it)
- `Dockerfile`, `railway.json`, `render.yaml` — deployment
- `sessions/` — created at runtime, holds the linked-device session
- `messages.json` — created at runtime, local incoming-message log
