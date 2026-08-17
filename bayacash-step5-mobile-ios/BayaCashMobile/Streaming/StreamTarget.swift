import Foundation

/// Mirrors Android's `StreamTarget.kt`. The app's default Go Live target
/// is the creator's own relay ingest URL (fetched via
/// `GET /api/relay/ingest-url` — see `GoLiveViewModel`), not a manually
/// typed one — same as Step 4 on Android. Manual entry still exists as
/// the fallback when the ingest URL can't be fetched.
struct StreamTarget {
    let label: String
    let rtmpUrl: String
    let streamKey: String
    // Set only by .relay(): the relay's ingest URL is `server?key=streamKey`,
    // not `server/streamKey` like a typical platform RTMP URL — see
    // routes/relay.js's GET /ingest-url. Kept as an explicit override
    // rather than teaching ingestURL() two URL-joining conventions.
    private let ingestURLOverride: String?

    init(label: String, rtmpUrl: String, streamKey: String, ingestURLOverride: String? = nil) {
        self.label = label
        self.rtmpUrl = rtmpUrl
        self.streamKey = streamKey
        self.ingestURLOverride = ingestURLOverride
    }

    func ingestURL() -> String {
        if let override = ingestURLOverride { return override }
        let base = rtmpUrl.hasSuffix("/") ? String(rtmpUrl.dropLast()) : rtmpUrl
        return "\(base)/\(streamKey)"
    }

    // Builds the target from GET /api/relay/ingest-url's response
    // (RelayRepository.getIngestURL()) — server/streamKey are kept
    // around for display (e.g. "Streaming to BayaCash Relay") even
    // though ingestURLOverride is what's actually used to connect.
    static func relay(server: String, streamKey: String, ingestUrl: String) -> StreamTarget {
        StreamTarget(label: "BayaCash Relay", rtmpUrl: server, streamKey: streamKey, ingestURLOverride: ingestUrl)
    }
}

enum StreamTargetValidator {
    // Basic sanity checks before ever touching HaishinKit — catches the
    // most common paste-errors (missing scheme, key pasted into the URL
    // field, trailing whitespace) with an actionable message instead of
    // an opaque RTMP connect failure a few seconds later.
    static func validate(rtmpUrl: String, streamKey: String) -> String? {
        let url = rtmpUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = streamKey.trimmingCharacters(in: .whitespacesAndNewlines)

        if url.isEmpty {
            return "Enter the RTMP server URL from your platform's stream settings."
        }
        if !url.hasPrefix("rtmp://") && !url.hasPrefix("rtmps://") {
            return "Server URL should start with rtmp:// or rtmps://"
        }
        if key.isEmpty {
            return "Enter the stream key from your platform's stream settings."
        }
        if key.contains(" ") {
            return "Stream key shouldn't contain spaces — check for a stray paste."
        }
        return nil // valid
    }
}
