import Foundation
import AVFoundation
import Combine
import HaishinKit
// HaishinKit 2.1.0+ moved RTMPConnection/RTMPStream out of the base
// HaishinKit module into this separate product — see project.yml's
// dependency note and https://github.com/HaishinKit/HaishinKit.swift/releases/tag/2.1.0
import RTMPHaishinKit

/// Wraps HaishinKit's `RTMPConnection`/`RTMPStream` for single-destination
/// RTMP push (relay-ingest by default, manual entry as fallback — see
/// `StreamTarget`).
///
/// IMPORTANT — API surface note, same caveat as Android's
/// `StreamPackRtmpController.kt`: this targets HaishinKit 2.0's
/// documented `async`/`await` connect/publish surface —
/// `try await connection.connect(url)` then `try await stream.publish(streamKey)`,
/// with `RTMPStream(connection:)` constructed from the connection and
/// camera/mic attached via `attachCamera`/`attachAudio` — confirmed
/// against the project's own README and its GitHub Discussions from
/// creators running the 2.0.0-beta line. This file was **not** compiled
/// against a real HaishinKit checkout in the environment it was written
/// in (no Xcode/macOS toolchain available there — see DECISIONS.md).
/// HaishinKit's 2.0 betas have already changed this exact surface once
/// (synchronous closures in 1.x → `async`/`await` in 2.0), so treat this
/// as the one file most likely to need a small correction once run
/// through a real Xcode build against whatever beta actually resolves —
/// same role `StreamPackRtmpController.kt` plays on Android, and for the
/// same reason `StreamController` isolates the rest of the app from it.
@MainActor
final class HaishinKitRtmpController: StreamController {

    private let stateSubject = CurrentValueSubject<StreamState, Never>(.idle)
    var statePublisher: AnyPublisher<StreamState, Never> { stateSubject.eraseToAnyPublisher() }
    var state: StreamState { stateSubject.value }

    private let maxReconnectAttempts: Int
    private let reconnectBaseDelay: TimeInterval

    private var connection: RTMPConnection?
    private var stream: RTMPStream?
    private var currentTarget: StreamTarget?
    private var reconnectAttempt = 0
    private var monitorTask: Task<Void, Never>?
    private var overlayCompositor: OverlayCompositor = NoOpOverlayCompositor()

    init(maxReconnectAttempts: Int = 5, reconnectBaseDelay: TimeInterval = 1.5) {
        self.maxReconnectAttempts = maxReconnectAttempts
        self.reconnectBaseDelay = reconnectBaseDelay
    }

    // Step 4-equivalent addition. Typically called once by
    // GoLiveViewModel before startPreview()/goLive() — if a stream
    // already exists, attach immediately; otherwise ensureStream()
    // attaches it the moment one is created, so overlay drawing is live
    // for the whole session regardless of call order.
    func attachOverlayCompositor(_ compositor: OverlayCompositor) {
        overlayCompositor = compositor
        if let stream {
            overlayCompositor.attach(to: stream)
        }
    }

    private func ensureStream() async throws -> RTMPStream {
        if let stream { return stream }

        let conn = RTMPConnection()
        let newStream = RTMPStream(connection: conn)

        // Hardware-encoded capture: HaishinKit's default video/audio
        // codec settings on iOS use VideoToolbox/AudioToolbox hardware
        // encode, same as HaishinKit's own examples — no explicit
        // "use hardware encoder" flag needed, mirroring the note in
        // Android's StreamPackRtmpController about StreamPack's default.
        try await AVAudioSession.sharedInstance().setCategory(
            .playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth]
        )
        try AVAudioSession.sharedInstance().setActive(true)

        guard let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front) else {
            throw StreamControllerError.deviceUnavailable
        }
        guard let microphone = AVCaptureDevice.default(for: .audio) else {
            throw StreamControllerError.deviceUnavailable
        }

        try await newStream.attachCamera(camera)
        try await newStream.attachAudio(microphone)

        connection = conn
        stream = newStream
        overlayCompositor.attach(to: newStream) // no-op if still NoOpOverlayCompositor
        return newStream
    }

    func startPreview() {
        Task {
            do {
                _ = try await ensureStream()
                stateSubject.send(.previewReady)
            } catch {
                stateSubject.send(.error(reason: .cameraOrMicFailure, message: describe(error)))
            }
        }
    }

    func stopPreview() {
        // Preview-only teardown short of a full release() — camera stays
        // initialized-but-idle so re-entering the Go Live screen doesn't
        // pay camera-open latency again. release() is the hard stop.
        stateSubject.send(.idle)
    }

    func goLive(target: StreamTarget) {
        if let validationMessage = StreamTargetValidator.validate(rtmpUrl: target.rtmpUrl, streamKey: target.streamKey) {
            stateSubject.send(.error(reason: .invalidTarget, message: validationMessage))
            return
        }

        currentTarget = target
        reconnectAttempt = 0
        connect(target: target)
    }

    private func connect(target: StreamTarget) {
        Task {
            stateSubject.send(.connecting)
            do {
                let activeStream = try await ensureStream()
                guard let conn = connection else { throw StreamControllerError.deviceUnavailable }

                // HaishinKit's connect/publish takes the server address
                // and stream key as two separate calls, not one combined
                // URL like StreamPack's startStream(fullUrl) — split the
                // ingest URL back into server + key at the last RTMP
                // slash. `StreamTarget.ingestURL()` still exists as the
                // single-string source of truth (used for display and by
                // the relay/manual-entry paths uniformly); this is the
                // one place it gets split for HaishinKit's two-call shape.
                let (server, key) = Self.splitIngestURL(target.ingestURL())
                _ = try await conn.connect(server)
                _ = try await activeStream.publish(key)

                reconnectAttempt = 0
                stateSubject.send(.live(startedAt: Date()))
                monitorConnection(stream: activeStream, target: target)
            } catch {
                handleConnectionFailure(target: target, error: error)
            }
        }
    }

    // Polls the stream's own connection-state signal rather than
    // assuming success == connected forever, same reasoning as Android's
    // monitorConnection(). HaishinKit's exact "still publishing" signal
    // name may differ by beta (see this file's header note) —
    // `RTMPStream.readyState` is the more version-stable property to
    // poll if a dedicated async event stream isn't wired up yet.
    private func monitorConnection(stream: RTMPStream, target: StreamTarget) {
        monitorTask?.cancel()
        monitorTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(Self.connectionPollInterval * 1_000_000_000))
                guard case .live = self.stateSubject.value else { return }
                let stillPublishing = stream.readyState == .publishing
                if !stillPublishing {
                    self.handleConnectionFailure(target: target, error: StreamControllerError.connectionLost)
                    return
                }
            }
        }
    }

    private func handleConnectionFailure(target: StreamTarget, error: Error) {
        if reconnectAttempt >= maxReconnectAttempts {
            stateSubject.send(.error(reason: classify(error), message: describe(error)))
            return
        }
        reconnectAttempt += 1
        stateSubject.send(.reconnecting(attempt: reconnectAttempt))

        Task {
            let delay = reconnectBaseDelay * pow(2, Double(reconnectAttempt - 1)) // exponential backoff
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            // Re-check we weren't stopped/replaced while waiting.
            if let current = currentTarget, current.ingestURL() == target.ingestURL() {
                connect(target: target)
            }
        }
    }

    func stop() {
        Task {
            monitorTask?.cancel()
            do {
                try await stream?.close()
            } catch {
                // Best-effort — same "log, don't crash the stop flow"
                // reasoning as Android's `stopStream threw during stop()`.
            }
            currentTarget = nil
            reconnectAttempt = 0
            stateSubject.send(.stopped)
        }
    }

    func release() {
        Task {
            monitorTask?.cancel()
            overlayCompositor.detach()
            do {
                try await stream?.close()
                try await connection?.close()
            } catch {
                // Best-effort cleanup — never surface a release()
                // failure to the UI, there's nowhere useful to show it.
            }
            stream = nil
            connection = nil
            stateSubject.send(.idle)
        }
    }

    // MARK: - Helpers

    private static let connectionPollInterval: TimeInterval = 2.0

    private static func splitIngestURL(_ ingestURL: String) -> (server: String, key: String) {
        // Relay ingest URLs are `rtmp://host/app?key=xxx` per
        // routes/relay.js; manually entered ones are `rtmp://host/app/key`.
        // Handle both: prefer a `key=` query param if present, otherwise
        // split on the last path component.
        if let url = URLComponents(string: ingestURL),
           let keyParam = url.queryItems?.first(where: { $0.name == "key" })?.value {
            var serverOnly = url
            serverOnly.queryItems = nil
            return (serverOnly.string ?? ingestURL, keyParam)
        }
        guard let lastSlash = ingestURL.lastIndex(of: "/") else { return (ingestURL, "") }
        let server = String(ingestURL[ingestURL.startIndex..<lastSlash])
        let key = String(ingestURL[ingestURL.index(after: lastSlash)...])
        return (server, key)
    }

    private func classify(_ error: Error) -> StreamError {
        let message = describe(error).lowercased()
        if message.contains("auth") { return .authRejected }
        if message.contains("network") { return .networkUnavailable }
        return .connectionLost
    }

    private func describe(_ error: Error) -> String {
        if let controllerError = error as? StreamControllerError {
            return controllerError.message
        }
        return (error as NSError).localizedDescription
    }
}

enum StreamControllerError: Error {
    case deviceUnavailable
    case connectionLost

    var message: String {
        switch self {
        case .deviceUnavailable: return "Couldn't access the camera or microphone."
        case .connectionLost: return "Something went wrong with the stream. Check your connection and stream key."
        }
    }
}
