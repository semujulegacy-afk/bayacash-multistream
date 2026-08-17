package com.bayacash.mobile.data

// Mirrors routes/relay.js on the Step 1 backend. Field names match its
// JSON exactly (toPublicDestination(), the /ingest-url handler, and the
// subscription group) so Gson needs no custom mapping.

data class RelayDestination(
    val id: String,
    val platform: String,
    val label: String?,
    val rtmpUrl: String?,
    val streamKeyLast4: String?,
    val enabled: Boolean,
    val createdAt: String? = null,
    val updatedAt: String? = null,
)

// Implemented by every response DTO below that can carry a backend error
// message, so RelayRepository.extractMessage() can read it without a
// per-call-site branch for each response shape.
interface ApiMessage {
    val message: String?
}

data class DestinationListResponse(
    val success: Boolean,
    val destinations: List<RelayDestination> = emptyList(),
    override val message: String? = null,
) : ApiMessage

data class DestinationResponse(
    val success: Boolean,
    val destination: RelayDestination? = null,
    override val message: String? = null,
) : ApiMessage

// POST /api/relay/destinations body. platform is one of the backend's
// known platform slugs (e.g. "youtube", "twitch", "custom") — validated
// server-side (services/relayDestinations.js); this app doesn't duplicate
// that allow-list, it just surfaces whatever message comes back on 400.
data class AddDestinationRequest(
    val platform: String,
    val label: String?,
    val rtmpUrl: String,
    val streamKey: String,
)

// PATCH /api/relay/destinations/:id body — any subset of fields. Gson
// omits nulls by default only if told to (see NetworkModule); since this
// app always constructs the exact subset it wants to send via
// PatchDestinationRequest's own nullable fields, that's what we want
// here anyway — a null field IS "don't change this", matching the
// backend's "only those provided are changed" contract.
data class PatchDestinationRequest(
    val label: String? = null,
    val rtmpUrl: String? = null,
    val streamKey: String? = null,
    val enabled: Boolean? = null,
)

data class SimpleSuccessResponse(
    val success: Boolean,
    override val message: String? = null,
) : ApiMessage

// GET /api/relay/ingest-url — Step 4 addition to routes/relay.js. See
// that route's header comment for why the backend now also computes
// this (shares INGEST_KEY_SECRET with the relay server).
data class IngestUrlResponse(
    val success: Boolean,
    val server: String? = null,
    val streamKey: String? = null,
    val ingestUrl: String? = null,
    override val message: String? = null,
) : ApiMessage

// POST /api/relay/subscription/checkout
data class CheckoutRequest(
    val successUrl: String,
    val cancelUrl: String,
)

data class CheckoutResponse(
    val success: Boolean,
    val checkoutUrl: String? = null,
    val monthlyPrice: Double? = null,
    val currency: String? = null,
    override val message: String? = null,
) : ApiMessage

// GET /api/relay/subscription
data class SubscriptionStatusResponse(
    val success: Boolean,
    val subscribed: Boolean = false,
    val status: String = "none", // "none" | "active" | "past_due" | "cancelled"
    val currentPeriodEnd: String? = null,
    val cancelAtPeriodEnd: Boolean = false,
)

data class CancelSubscriptionRequest(
    val atPeriodEnd: Boolean = true,
)
