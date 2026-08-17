# Device testing plan

The blueprint flags this explicitly: *"testing on flagship-only hardware
won't catch real issues"* for a market (UG/KE/NG) that skews toward
budget devices. This wasn't testable in the sandbox this app was built
in (no physical devices, no Android emulator/SDK available) — this is
the plan to execute once it reaches a real Android Studio setup or CI
with device access.

## Suggested device/tier spread

| Tier | Example chipsets common in-market | What to watch for |
|---|---|---|
| Budget (largest share) | MediaTek Helio A/G-series, Unisoc | Camera2 `LEGACY`/`LIMITED` hardware level, thermal throttling mid-stream, RAM pressure killing the foreground service |
| Mid-range | Snapdragon 4xx/6xx-series, Helio G9x | Should mostly "just work" — the sanity-check tier |
| A couple of higher-end reference devices | Snapdragon 7xx/8xx-series | Confirms nothing budget-tier-specific is masking a real bug |

Physical devices are strongly preferred over emulators for this app
specifically — camera/encoder behavior on emulators doesn't reflect real
hardware encode paths, which is the exact thing being validated.

## What to actually test per device

- [ ] Camera + mic permission flow — grant, deny, deny-then-grant-from-Settings
- [ ] Camera preview starts within a reasonable time (flag anything > ~2s as a red flag on budget hardware)
- [ ] Go Live → confirm actual hardware encode is used (not a software
      fallback) — check via `adb shell dumpsys media.codec` or device logs
      while streaming
- [ ] Sustained 10+ minute stream — watch for thermal throttling
      (dropped frames, resolution/bitrate the app didn't request),
      battery drain rate
- [ ] Backgrounding the app mid-stream (press Home) — confirm the
      foreground service (`streampack-services`) keeps the stream alive
      rather than the OS killing the process; budget devices are more
      aggressive about this (OEM battery-optimization skins especially —
      Xiaomi/Tecno/Infinix/itel are common in these markets and are
      known for killing background work overly aggressively even with a
      foreground service declared)
- [ ] Network transitions — WiFi → mobile data mid-stream, and airplane
      mode toggled — confirm `StreamState.Reconnecting` fires and
      recovers rather than silently dying
- [ ] Low-RAM behavior — open a few other apps first to simulate real
      multitasking pressure, then Go Live
- [ ] Rotation lock (screen orientation change) doesn't crash or
      restart the stream — the Activity is locked to portrait
      (`AndroidManifest.xml`) specifically to avoid this class of bug for
      the MVP; confirm that holds

## Not in scope for Step 3's device testing

Multi-destination fan-out (Step 4, needs the Step 2 relay), overlay
compositing performance (Step 4 — flagged in the blueprint as *"the
highest-risk part of the whole mobile build"*, deliberately not Step 3's
problem), iOS hardware (Step 5).

## Step 4 addition — GPU overlay compositing performance pass

None of this has been run — no physical devices in the environment this
was written in (same constraint as Step 3's list above). Added here so
whoever does have real hardware has a starting checklist rather than a
blank page:

- [ ] Encode + GPU-composite simultaneously on the same low-end tier
      Step 3's list already calls out (Tecno/Infinix/itel-class, budget
      Android One devices) — this is exactly the kind of dual GPU/encoder
      load that looks fine on a flagship dev device and drops frames or
      thermal-throttles on the hardware BayaCash's actual creators use
- [ ] Dropped-frame rate / bitrate stability with a tip alert showing vs.
      not showing — confirm the overlay draw isn't the thing that pushes
      an already-marginal device over into visible stutter
- [ ] Battery/thermal delta over a 30+ minute session with overlays
      active vs. an overlay-free Step 3 baseline session
- [ ] Confirm `GlOverlayCompositor`'s failure path (GL setup exception)
      actually falls through to streaming with no overlay rather than
      crashing the app or silently breaking the stream itself — this is
      asserted in the code's own comments but not exercised end-to-end
      without a real StreamPack build
- [ ] Relay ingest URL fetch failure path on a real flaky connection
      (not just a mocked network exception) — confirm the manual-entry
      fallback (`IngestState.Unavailable`) is actually reachable and
      usable, not just correct in unit tests
