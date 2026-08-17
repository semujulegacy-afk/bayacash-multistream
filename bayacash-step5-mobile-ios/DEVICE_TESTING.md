# Device testing plan (iOS)

Same constraint as Steps 3/4's own `DEVICE_TESTING.md`: no physical
iPhones, no Simulator, no Xcode available in the environment this was
written in. This is the plan to execute once it reaches a real Mac with
Xcode.

## iOS hardware is a narrower spread than Android, but not zero-variance

Unlike Android's budget/mid/flagship chipset spread across many OEMs,
BayaCash's iOS creators are all on Apple Silicon — but "narrower" isn't
"uniform." The relevant split for a real-time camera + hardware-encode +
RTMP-push app is thermal headroom and encoder generation, not raw CPU
benchmark numbers.

| Tier | Example devices | What to watch for |
|---|---|---|
| Older still-supported (largest reach in target markets — UG/KE/NG, LatAm, SEA secondhand-iPhone markets are real) | iPhone SE (2020), iPhone XR/11 | Smaller thermal mass — throttles sooner on a sustained stream; older H.264/H.265 hardware encoder generation |
| Mid | iPhone 13/14 | Sanity-check tier — should mostly "just work" |
| Current-generation reference device | Whatever's newest at test time | Confirms nothing older-hardware-specific is masking a real bug |

Simulator is not a substitute for any of this — the iOS Simulator has no
real camera and synthesizes video differently from a physical camera
sensor + hardware encoder path, which is the exact thing being
validated. Physical devices only for everything below.

## What to actually test per device

- [ ] Camera + mic permission flow — grant, deny, deny-then-grant-from-Settings (`CameraMicPermissionGate.swift`)
- [ ] Camera preview starts within a reasonable time (flag anything
      noticeably slower on the SE/XR-class tier)
- [ ] Go Live → confirm actual hardware encode is used, not a software
      fallback — HaishinKit's default AVFoundation-backed capture should
      always hit VideoToolbox hardware encode on real hardware; confirm
      via Instruments' Energy Log / a quick CPU-usage sanity check rather
      than assuming
- [ ] Sustained 10+ minute stream — watch for thermal throttling
      (dropped frames, the OS's thermal-state API reporting `.serious`/
      `.critical`), battery drain rate — this is where the older-tier
      devices are expected to show the first real problems
- [ ] Backgrounding the app mid-stream (Home button / app switcher) —
      unlike Android's foreground-service model, iOS has no equivalent
      "keep running in the background indefinitely" primitive for a
      third-party app; confirm what actually happens (stream almost
      certainly pauses/drops — this needs an explicit, tested "stream
      stops, here's the message the creator sees" path rather than
      silent failure) and that `StreamState` reflects it accurately
      rather than getting stuck showing `.live`
- [ ] Network transitions — WiFi → cellular mid-stream, and Airplane
      Mode toggled — confirm `.reconnecting` fires and recovers rather
      than silently dying (`HaishinKitRtmpController.monitorConnection`)
- [ ] Low-RAM/multitasking pressure — open a few other apps first to
      simulate real usage, then Go Live
- [ ] Rotation — the app is locked to portrait
      (`UISupportedInterfaceOrientations` in `project.yml`) specifically
      to avoid this class of bug for the MVP; confirm that holds and a
      physical device rotation doesn't restart the capture session
- [ ] Bluetooth headset / AirPods mid-stream — `AVAudioSession`'s
      `.allowBluetooth` option is set in `HaishinKitRtmpController`;
      confirm audio routing actually works and doesn't glitch on
      connect/disconnect mid-stream

## GPU overlay compositing performance pass

None of this has been run — no physical devices in the environment this
was written in (same constraint as the list above). Lower baseline risk
than Android's equivalent pass (HaishinKit's screen-mixer is a
documented feature, not internals-poking — see `DECISIONS.md`), but
"documented API" and "verified good performance on real hardware" are
different claims; this list exists so whoever has real hardware has a
starting checklist rather than a blank page:

- [ ] Encode + off-screen mix simultaneously on the older-tier devices
      the list above already calls out (SE/XR-class) — this is exactly
      the kind of dual GPU/encoder load that looks fine on a
      current-generation dev device and drops frames or thermal-throttles
      on older-but-still-common hardware
- [ ] Dropped-frame rate / bitrate stability with a tip alert showing vs.
      not showing — confirm the overlay update isn't the thing that
      pushes an already-marginal device over into visible stutter
- [ ] Battery/thermal delta over a 30+ minute session with overlays
      active vs. an overlay-free baseline session
- [ ] Confirm `ScreenObjectOverlayCompositor`'s failure path (screen
      setup `throws`) actually falls through to streaming with no
      overlay rather than crashing the app or silently breaking the
      stream itself — this is asserted in the code's own comments but
      not exercised end-to-end without a real HaishinKit build
- [ ] Whether `ImageScreenObject.cgImage` can actually be reassigned
      live once per new overlay frame without a visible glitch/frame
      drop, or whether the object needs remove/re-add — flagged as the
      single biggest open question in `ScreenObjectOverlayCompositor.swift`'s
      header comment
- [ ] Relay ingest URL fetch failure path on a real flaky connection
      (not just a mocked network exception) — confirm the manual-entry
      fallback (`IngestState.unavailable`) is actually reachable and
      usable, not just correct in unit tests

## Not in scope for Step 5's device testing

Desktop hardware (Steps 6/7 — different platform entirely), any
cross-platform overlay-consistency comparison against the Android app
(nice to have eventually, not blocking either app's own device pass).
