package com.bayacash.mobile.overlay

import android.util.Log
import com.bayacash.mobile.BuildConfig
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.BufferedReader
import java.util.concurrent.TimeUnit

/**
 * Connects to GET /tip/:username/events (routes/overlay.js) — the exact
 * SSE endpoint the OBS browser-source overlay already uses — and parses
 * `data: {...}` lines into [OverlayEvent]s.
 *
 * DECISION — no `okhttp-sse` (or similar) library dependency added for
 * this. The protocol this app needs to consume is intentionally tiny
 * (see routes/overlay.js: `data: <json>\n\n` events plus `: ping\n\n`
 * heartbeat comments every 20s, no `id:`/`retry:`/multi-line `data:`
 * fields, no Last-Event-ID resumption on the backend side) — a real SSE
 * client library's reconnection/event-ID bookkeeping buys nothing this
 * feed actually uses, and OkHttp already ships as a dependency. If a
 * future step adds `id:`-based resumption or multi-field events to the
 * backend feed, revisit and pull in a real SSE client instead of growing
 * this parser to match.
 */
class SseOverlayEventClient(
    private val client: OkHttpClient = OkHttpClient.Builder()
        // No read timeout — this is a deliberately long-lived streaming
        // connection; a fixed read timeout would kill it between
        // heartbeats. Connection setup itself still times out normally.
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build(),
    private val reconnectDelayMs: Long = 3000,
) : OverlayEventClient {

    override fun events(username: String): Flow<OverlayEvent> = callbackFlow {
        var closed = false

        while (!closed) {
            try {
                connectOnce(username) { event -> trySend(event) }
            } catch (e: Exception) {
                Log.w(TAG, "SSE connection dropped for @$username, reconnecting", e)
            }
            if (!closed) delay(reconnectDelayMs)
        }

        awaitClose { closed = true }
    }

    private suspend fun connectOnce(username: String, onEvent: (OverlayEvent) -> Unit) {
        val url = "${BuildConfig.BACKEND_BASE_URL.trimEnd('/')}/tip/$username/events"
        val request = Request.Builder()
            .url(url)
            .header("Accept", "text/event-stream")
            .build()

        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                throw IllegalStateException("SSE connect failed: HTTP ${response.code}")
            }
            val source = response.body?.source() ?: return
            val reader = source.inputStream().bufferedReader()
            readEvents(reader, onEvent)
        }
    }

    // SSE framing: each event is one or more lines, terminated by a blank
    // line. This feed only ever sends single-line `data: {...}` events or
    // `: ping` comment lines (see routes/overlay.js), so a line-by-line
    // reader is sufficient — no need to handle multi-line `data:` folding.
    private fun readEvents(reader: BufferedReader, onEvent: (OverlayEvent) -> Unit) {
        var line: String?
        while (true) {
            line = reader.readLine() ?: break // stream closed by server/network
            if (line.startsWith(":")) continue // heartbeat comment — not an event
            if (line.startsWith("data:")) {
                val payload = line.removePrefix("data:").trim()
                if (payload.isNotEmpty()) onEvent(OverlayEventParser.parse(payload))
            }
            // blank lines (event terminators) and any other field types
            // this feed doesn't send are silently ignored.
        }
    }

    private companion object {
        const val TAG = "SseOverlayEventClient"
    }
}
