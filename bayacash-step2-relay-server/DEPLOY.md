# Deploying the relay server

See `DECISIONS.md` for the VPS sizing reasoning — this doc assumes a plan
has been picked and covers getting the two processes running on it.

## 0. Before anything else

- The Step 1 backend must be reachable from this box over HTTPS, with
  `RELAY_SERVER_SECRET` matching on both sides.
- `ffmpeg` must be installed and on `PATH` (the systemd path) or baked
  into the image (the Docker path — already handled in `Dockerfile`).
- Open port `1935/tcp` (RTMP ingest) to the internet. Nothing else needs
  to be public — see "Firewall" below.

## Path A — Docker (recommended to start)

```bash
git clone <this repo> /opt/bayacash-relay-server
cd /opt/bayacash-relay-server
cp .env.example .env
$EDITOR .env   # BACKEND_BASE_URL, RELAY_SERVER_SECRET, INGEST_KEY_SECRET
docker compose up -d --build
docker compose logs -f
```

Both containers restart on crash (`restart: unless-stopped`) and on VPS
reboot (once Docker's own service is enabled, which most distros do by
default after install).

## Path B — Bare metal / systemd (no Docker)

```bash
# Node 18+, and the mediamtx binary for the target arch
curl -L -o mediamtx.tar.gz https://github.com/bluenviron/mediamtx/releases/latest/download/mediamtx_linux_amd64.tar.gz
tar xzf mediamtx.tar.gz mediamtx
sudo mv mediamtx /usr/local/bin/mediamtx

sudo useradd --system --no-create-home bayacash-relay
sudo mkdir -p /opt/bayacash-relay-server
sudo cp -r . /opt/bayacash-relay-server
cd /opt/bayacash-relay-server
npm install --omit=dev
cp .env.example .env
$EDITOR .env
sudo chown -R bayacash-relay:bayacash-relay /opt/bayacash-relay-server

sudo cp systemd/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bayacash-relay-mediamtx bayacash-relay-authbridge
sudo systemctl status bayacash-relay-mediamtx bayacash-relay-authbridge
journalctl -u bayacash-relay-authbridge -f
```

## Secrets handling on the relay box

- `RELAY_SERVER_SECRET` and `INGEST_KEY_SECRET` live in `.env`
  (Docker path) or as `EnvironmentFile` (systemd path) — never in
  `mediamtx.yml` or committed to the repo. `.gitignore` excludes `.env`.
- File permissions: `chmod 600 .env` — only the `bayacash-relay` user
  (systemd path) or the container (Docker path) needs to read it.
- TLS for the callback to the backend: `BACKEND_BASE_URL` should be
  `https://` in production — `src/config.js` doesn't currently enforce
  this the way the main backend's `APP_BASE_URL` check does; add that
  enforcement before going live if it isn't already there by the time
  this deploys for real.
- Rotating either secret: update it on both sides (relay `.env` +
  backend `.env`'s `RELAY_SERVER_SECRET`, or just the relay's own
  `INGEST_KEY_SECRET`) and restart the auth-bridge. Rotating
  `INGEST_KEY_SECRET` invalidates every creator's existing ingest
  URL/key at once — see `DECISIONS.md` §3 — so warn creators or plan a
  maintenance window before doing it, don't do it casually.

## Firewall

Only `1935/tcp` needs to be open to the world. Everything else:

- The auth-bridge's port (`8081` by default) is only ever called by
  MediaMTX on the same box (loopback, per `mediamtx.yml`) and by ops
  hitting `GET /status`. Bind/firewall it to loopback + your admin
  IPs/VPN, not `0.0.0.0` to the open internet.
- MediaMTX's other protocol ports (RTSP/HLS/WebRTC/SRT — left at their
  defaults per `mediamtx.yml`'s comments, since nothing in this MVP uses
  them) should be firewalled off entirely unless a later step needs
  in-relay playback/preview.

## Logging / observability

Both processes log structured JSON lines to stdout (`journalctl` on the
systemd path, `docker compose logs` on the Docker path). Key events to
alert on:

- `auth_reject_*` spikes — could mean a misconfigured client, or someone
  probing for valid usernames/keys
- `fanout_push_giving_up` — a destination that's been down long enough
  to stop retrying; almost always a bad/expired stream key on the
  destination platform's side
- `backend_status_fetch_failed` — the backend is unreachable; every new
  publish attempt will be rejected (fail-closed) until this clears

Wire these into whatever the main backend already uses for ops alerts
(Slack webhook, per its own `.env.example`) if/when that's worth doing —
not built into this repo directly, to avoid this service needing its own
copy of Slack credentials for what's currently a low-volume signal.

## Deployment process / restart-on-crash

Both deploy paths already restart the processes on crash
(`restart: unless-stopped` / `Restart=on-failure`). What's NOT handled
yet, and should be decided before this carries real production traffic:

- Zero-downtime deploys (a `docker compose up -d --build` or systemd
  restart currently drops any creator who's live at that moment —
  acceptable for an MVP with low concurrent usage, not once this matters)
- Monitoring/paging beyond log lines (no Sentry/Slack wiring in this
  repo yet — see "Logging/observability" above)
- Horizontal scaling (this design is one relay box = one auth-bridge +
  one MediaMTX; scaling to multiple relay boxes needs a routing decision
  — e.g. DNS round-robin, or a lightweight dispatcher that picks a box
  per creator — not needed at MVP concurrency levels, revisit if/when it is)
