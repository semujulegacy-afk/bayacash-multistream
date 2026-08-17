# BayaCash Relay Server — Step 2 of the Multistream Build Blueprint

Deploys separately from the main backend, on its own VPS. Receives one
RTMP stream per creator and fans it out to their configured destinations
(YouTube, Twitch, Facebook, Kick, TikTok, custom RTMP) — gated by whether
they're on the $17/mo multistream tier, which the Step 1 backend already
tracks.

```
creator's encoder
   │  RTMP publish, rtmp://relay.bayacash.com/live/{username}?key=...
   ▼
┌─────────────┐   auth webhook    ┌───────────────┐   GET /api/relay/status/:u  ┌─────────────┐
│  MediaMTX   │ ───────────────▶ │  auth-bridge   │ ──────────────────────────▶ │  Backend    │
│  (ingest)   │ ◀─── ready/     │  (this repo)   │ ◀────────────────────────── │  (Step 1)   │
└─────────────┘   notready hooks └───────┬───────┘   destinations + tier       └─────────────┘
                                          │ spawns per destination
                                          ▼
                              ffmpeg -c copy -f flv → YouTube
                              ffmpeg -c copy -f flv → Twitch
                              ffmpeg -c copy -f flv → custom RTMP
                              (one process each, independently supervised)
```

## What's here

- `mediamtx.yml` — RTMP ingest + auth webhook + lifecycle hooks
- `src/server.js` — the "auth-bridge": handles MediaMTX's auth webhook and
  ready/not-ready hooks, zero external HTTP framework deps (Node's `http` only)
- `src/fanoutManager.js` — spawns/supervises one ffmpeg process per
  destination per live creator; per-destination crash isolation with
  backoff; periodic re-poll to catch a lapsed subscription mid-stream
- `src/ingestKey.js` — per-creator ingest-key derivation (see
  `DECISIONS.md` for why this exists — it's not in the Step 1 backend)
- `src/backendClient.js` / `src/statusCache.js` — talks to
  `GET /api/relay/status/:username` on the Step 1 backend
- `docker-compose.yml` / `Dockerfile` — containerized deploy
- `systemd/` — bare-metal deploy (no Docker) alternative
- `DEPLOY.md` — VPS provisioning, both deploy paths, firewall notes
- `DECISIONS.md` — the two decisions the blueprint flagged as "worth
  making before any code is written", with the reasoning

## Quick start (local dev)

```bash
cp .env.example .env
# fill in BACKEND_BASE_URL, RELAY_SERVER_SECRET (must match the backend's),
# and INGEST_KEY_SECRET (independent, relay-only)

docker compose up --build
```

Then, from a machine that can reach the relay box, get a test ingest URL:

```bash
INGEST_KEY_SECRET=... node scripts/generate-ingest-url.js sometestcreator
# → rtmp://relay.bayacash.com/live/sometestcreator?key=<derived key>
```

Point OBS (or `ffmpeg -re -i test.mp4 -c copy -f flv <that URL>`) at it. If
`sometestcreator` doesn't exist on the backend or isn't on the paid tier,
MediaMTX will reject the publish — check `auth_reject_*` log lines.

## Running tests

```bash
npm test
```

21 tests, `node --test`, no mocking framework beyond `node:test`'s built-in
`mock` — `child_process.spawn` and `global.fetch` are mocked so the suite
never shells out to a real ffmpeg or hits a real network.

## Observability

`GET /status` (gated by `X-Relay-Secret`, same header the backend expects)
returns who's currently live and the health of every destination push —
running/crashed, restart count, last few lines of ffmpeg stderr. Not
meant to be public; keep it behind the same firewall/VPN as the rest of
this box (see `DEPLOY.md`).

## What's deliberately NOT here

Per-destination transcoding, bitrate ladders, or resolution changes —
every destination gets the same `-c copy` remux of the creator's own
encode. Not in the Step 2 checklist; would cost real per-stream CPU if
added later. Also not here: anything the mobile/desktop apps own (Steps
3–7) — this repo only knows how to accept a stream and where to fan it
out, same interface a phone or OBS-based desktop app will both use later.
