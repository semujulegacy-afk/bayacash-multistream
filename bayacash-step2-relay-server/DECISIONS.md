# Step 2 decisions

The blueprint flagged two decisions as worth making before writing code,
plus one more surfaced once the auth flow was actually being built.

## 1. MediaMTX vs. nginx-rtmp → **MediaMTX**

| | MediaMTX | nginx-rtmp |
|---|---|---|
| Install | single static Go binary, no build | requires compiling nginx with the `nginx-rtmp-module` — no official prebuilt package for it |
| Config | YAML, one file | nginx directive syntax, RTMP-module-specific quirks |
| Auth-on-connect | native `authHTTPAddress` — POST to any URL, JSON body, 200/non-200 decides accept/reject | needs `on_publish`/`on_publish_done` directives pointing at an HTTP callback, same idea but less documented, more fragile across module versions |
| Fan-out | no built-in multi-destination push (same as nginx-rtmp) — both need external ffmpeg processes | same |
| Lifecycle hooks | `runOnReady`/`runOnNotReady`, arbitrary shell command, env vars for path/query | `on_publish`/`on_publish_done` only; no clean "stream is actually flowing" vs. "TCP connected" distinction |
| Maintenance | actively developed (bluenviron/mediamtx), frequent releases | nginx-rtmp-module's last real activity predates most current nginx versions; works, but essentially unmaintained |
| Extra protocols | HLS/WebRTC/SRT/RTSP built in, useful if in-app preview or low-latency playback is ever wanted | RTMP only, HLS via a separate module |

Both need the same external ffmpeg fan-out approach — neither natively
multi-pushes an incoming RTMP stream to several outbound RTMP targets.
The deciding factors were operational: no build toolchain needed on the
VPS, and a cleaner auth/hook story that maps directly onto the blueprint's
checklist items ("auth-on-connect hook", "fan-out logic", "re-poll
strategy"). Revisit only if MediaMTX's actively-developed status changes,
or if a scale issue specific to it shows up that nginx-rtmp wouldn't have.

## 2. VPS host/plan → **Hostinger VPS, sized after a load test — not decided here**

This wasn't a code decision so it isn't hard-coded anywhere. What this
repo assumes instead: one relay process (auth-bridge + MediaMTX) per
box, one ffmpeg child process per (creator, destination) pair while
they're live. Rough sizing math for whoever provisions the box:

- Ingest: one RTMP stream in per live creator (typically 2.5–6 Mbps at
  the encoder settings a mobile/desktop app will offer — see Steps 3–7).
- Fan-out: `-c copy` (no transcode) means each destination push costs
  bandwidth + a lightweight ffmpeg process, not CPU-heavy encoding — so
  concurrent-stream ceiling is bandwidth-bound and process-count-bound,
  not CPU-bound, until transcoding (if ever added) changes that math.
- A reasonable first sizing target: N concurrent live creators × up to 6
  destinations each × ~4 Mbps average ≈ the outbound bandwidth to
  provision for. Confirm Hostinger's VPS/Cloud plan's outbound transfer
  allowance and sustained-bandwidth cap against that before committing;
  if it doesn't fit, a bandwidth-optimized alternative (e.g. a
  network-focused VPS provider, or a CDN-adjacent host near the
  destination platforms) is the fallback — not decided here, needs an
  actual load test against real numbers once Step 3/6 clients exist to
  generate real streams.

## 3. Ingest-key scheme (surfaced during implementation, not in the original checklist)

The Step 1 backend has no per-creator "ingest secret" — it only ever
dealt with *outbound* destinations. Without something, any client could
publish to `rtmp://relay.bayacash.com/live/{any_username}` and hijack
that creator's configured fan-out targets (their tips/goals overlays
aside — this would literally broadcast to their YouTube/Twitch under
someone else's control).

Two options considered:
- **Add an ingest-secret column to the backend** (new migration,
  CRUD endpoint to rotate it, etc.) — correct long-term, but touches
  Step 1 again, which the blueprint's guiding principle treats as closed
  and not to be reopened per-step.
- **Derive it deterministically on the relay side** — `HMAC-SHA256(username)`
  keyed by a new `INGEST_KEY_SECRET`, known only to the relay. No new
  backend storage, no migration, and the relay can independently verify a
  presented key without ever calling the backend for it.

Went with the second. Trade-off: the ingest key isn't creator-rotatable
today (rotating `INGEST_KEY_SECRET` invalidates *every* creator's ingest
URL at once, not just one). That's an acceptable MVP trade-off — flagged
here so it's a conscious one, not an accident. If per-creator rotation
becomes a real need (e.g. a leaked key), the Step 1-touching option
above is the real fix at that point.
