package com.bayacash.mobile.overlay

import com.google.gson.JsonParser

// Mirrors the JSON payloads services/alertBus.js publishes over
// GET /tip/:username/events (routes/overlay.js) on the Step 1 backend —
// the exact same SSE feed the OBS browser-source overlay already
// consumes. Nothing new on the backend for this; this is the mobile
// client for infrastructure that already existed.
sealed class OverlayEvent {
    data class Tip(
        val amount: Double,
        val currency: String,
        val txId: String?,
        val giftId: String?,
        val giftName: String?,
    ) : OverlayEvent()

    data class GoalProgress(
        val goalId: String,
        val label: String?,
        val targetAmount: Double,
        val currentAmount: Double,
        val currency: String,
        val status: String, // "active" | "completed"
    ) : OverlayEvent()

    data class StreamStatus(val isLive: Boolean) : OverlayEvent()

    // Any `type` this app doesn't render yet (the SSE feed is shared with
    // the OBS overlay, which may grow event types this app doesn't need
    // to act on) — swallowed by the caller rather than crashing the
    // connection over an unrecognized message.
    object Unknown : OverlayEvent()
}

// Pure function, deliberately separated from the streaming SSE client
// (SseOverlayEventClient) below so it's unit-testable without a fake
// socket — see OverlayEventParserTest.
object OverlayEventParser {
    fun parse(json: String): OverlayEvent {
        return try {
            val obj = JsonParser.parseString(json).asJsonObject
            when (obj.get("type")?.asString) {
                "tip" -> OverlayEvent.Tip(
                    amount = obj.get("amount")?.asDouble ?: 0.0,
                    currency = obj.get("currency")?.asString ?: "USD",
                    txId = obj.get("txId")?.takeIf { !it.isJsonNull }?.asString,
                    giftId = obj.get("giftId")?.takeIf { !it.isJsonNull }?.asString,
                    giftName = obj.get("giftName")?.takeIf { !it.isJsonNull }?.asString,
                )
                "goal_progress" -> OverlayEvent.GoalProgress(
                    goalId = obj.get("goalId")?.asString ?: "",
                    label = obj.get("label")?.takeIf { !it.isJsonNull }?.asString,
                    targetAmount = obj.get("targetAmount")?.asDouble ?: 0.0,
                    currentAmount = obj.get("currentAmount")?.asDouble ?: 0.0,
                    currency = obj.get("currency")?.asString ?: "USD",
                    status = obj.get("status")?.asString ?: "active",
                )
                "stream_status" -> OverlayEvent.StreamStatus(isLive = obj.get("isLive")?.asBoolean ?: false)
                else -> OverlayEvent.Unknown
            }
        } catch (e: Exception) {
            OverlayEvent.Unknown
        }
    }
}
