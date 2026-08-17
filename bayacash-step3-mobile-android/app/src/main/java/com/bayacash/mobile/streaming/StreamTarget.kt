package com.bayacash.mobile.streaming

// Step 3 was deliberately single-destination, no relay (see blueprint) —
// the creator typed in one platform's RTMP URL + stream key directly.
// Step 4 adds StreamTarget.relay(): the shape carries over unchanged
// (rtmpUrl/streamKey mirror relay_destinations' fields), but the app's
// default Go Live target is now the creator's own relay ingest URL
// (fetched via GET /api/relay/ingest-url — see GoLiveViewModel), not a
// manually typed one. Manual entry (the plain constructor + asIngestUrl())
// still exists — DestinationsScreen still writes real per-platform
// destinations that the *relay* fans out to, but the phone itself always
// pushes to one place: the relay.
data class StreamTarget(
    val label: String,
    val rtmpUrl: String,
    val streamKey: String,
    // Set only by relay(): the relay's ingest URL is `server?key=streamKey`,
    // not `server/streamKey` like a typical platform RTMP URL — see
    // routes/relay.js's GET /ingest-url. Kept as an explicit override
    // rather than teaching asIngestUrl() two URL-joining conventions.
    private val ingestUrlOverride: String? = null,
) {
    fun asIngestUrl(): String {
        ingestUrlOverride?.let { return it }
        val base = rtmpUrl.trimEnd('/')
        return "$base/$streamKey"
    }

    companion object {
        // Builds the target from GET /api/relay/ingest-url's response
        // (RelayRepository.getIngestUrl()) — server/streamKey are kept
        // around for display (e.g. "Streaming to BayaCash Relay") even
        // though ingestUrlOverride is what's actually used to connect.
        fun relay(server: String, streamKey: String, ingestUrl: String): StreamTarget =
            StreamTarget(
                label = "BayaCash Relay",
                rtmpUrl = server,
                streamKey = streamKey,
                ingestUrlOverride = ingestUrl,
            )
    }
}

object StreamTargetValidator {
    // Basic sanity checks before ever touching StreamPack — catches the
    // most common paste-errors (missing scheme, key pasted into the URL
    // field, trailing whitespace) with an actionable message instead of
    // an opaque RTMP connect failure a few seconds later.
    fun validate(rtmpUrl: String, streamKey: String): String? {
        val url = rtmpUrl.trim()
        val key = streamKey.trim()
        return when {
            url.isEmpty() -> "Enter the RTMP server URL from your platform's stream settings."
            !url.startsWith("rtmp://") && !url.startsWith("rtmps://") ->
                "Server URL should start with rtmp:// or rtmps://"
            key.isEmpty() -> "Enter the stream key from your platform's stream settings."
            key.contains(" ") -> "Stream key shouldn't contain spaces — check for a stray paste."
            else -> null // valid
        }
    }
}
