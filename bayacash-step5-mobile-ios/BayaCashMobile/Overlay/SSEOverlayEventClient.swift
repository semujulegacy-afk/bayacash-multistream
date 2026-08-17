import Foundation

/// Same isolation reasoning as `Streaming/StreamController.swift`:
/// `GoLiveViewModel` depends on this protocol, not on `URLSession`
/// streaming plumbing directly, so tests use a fake `AsyncStream`
/// instead of a real socket, and a future transport swap (e.g. moving
/// this feed to WebSocket) only touches `SSEOverlayEventClient`.
protocol OverlayEventClient {
    // Connecting happens when the stream starts iterating and
    // disconnecting on cancellation, so the caller's lifecycle
    // (the ViewModel's Task, cancelled in onDisappear/deinit) controls
    // the connection directly rather than this class managing its own.
    func events(username: String) -> AsyncStream<OverlayEvent>
}

/// Connects to `GET /tip/:username/events` (routes/overlay.js) — the
/// exact same SSE endpoint the OBS browser-source overlay and Android's
/// Step 4 app already use — and parses `data: {...}` lines into
/// `OverlayEvent`s.
///
/// DECISION — no third-party SSE client library added for this, same
/// call Android's `SseOverlayEventClient.kt` makes and for the same
/// reason: the protocol this app needs to consume is intentionally tiny
/// (see routes/overlay.js — `data: <json>\n\n` events plus `: ping\n\n`
/// heartbeat comments every 20s, no `id:`/`retry:`/multi-line `data:`
/// fields, no Last-Event-ID resumption server-side). `URLSession.bytes(for:)`
/// already gives a line-iterable async byte stream with nothing extra to
/// add as a dependency. If a future step adds `id:`-based resumption or
/// multi-field events to the backend feed, revisit and pull in a real
/// SSE client instead of growing this parser to match.
final class SSEOverlayEventClient: OverlayEventClient {
    private let session: URLSession
    private let baseURL: URL
    private let reconnectDelay: TimeInterval

    init(session: URLSession = .shared, baseURL: URL = Config.backendBaseURL, reconnectDelay: TimeInterval = 3.0) {
        self.session = session
        self.baseURL = baseURL
        self.reconnectDelay = reconnectDelay
    }

    func events(username: String) -> AsyncStream<OverlayEvent> {
        AsyncStream { continuation in
            let task = Task {
                while !Task.isCancelled {
                    do {
                        try await self.connectOnce(username: username) { event in
                            continuation.yield(event)
                        }
                    } catch {
                        // Connection dropped or never established —
                        // reconnect after a short delay, same as
                        // Android's while-loop-with-delay reconnect.
                    }
                    if Task.isCancelled { break }
                    try? await Task.sleep(nanoseconds: UInt64(self.reconnectDelay * 1_000_000_000))
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func connectOnce(username: String, onEvent: @escaping (OverlayEvent) -> Void) async throws {
        guard let url = URL(string: "/tip/\(username)/events", relativeTo: baseURL) else {
            throw URLError(.badURL)
        }
        var request = URLRequest(url: url)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        // No fixed read timeout — this is a deliberately long-lived
        // streaming connection; a default `URLSession` timeout policy
        // times out on inactivity between reads, not on total duration,
        // so heartbeats (`: ping` every 20s per routes/overlay.js) keep
        // it alive without special-casing here.

        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }

        // SSE framing: this feed only ever sends single-line
        // `data: {...}` events or `: ping` comment lines (see
        // routes/overlay.js), so a line-by-line reader is sufficient —
        // no need to handle multi-line `data:` folding.
        for try await line in bytes.lines {
            if Task.isCancelled { return }
            if line.hasPrefix(":") { continue } // heartbeat comment — not an event
            if line.hasPrefix("data:") {
                let payload = line.dropFirst("data:".count).trimmingCharacters(in: .whitespaces)
                if !payload.isEmpty {
                    onEvent(OverlayEventParser.parse(payload))
                }
            }
            // blank lines (event terminators) and any other field types
            // this feed doesn't send are silently ignored.
        }
    }
}
