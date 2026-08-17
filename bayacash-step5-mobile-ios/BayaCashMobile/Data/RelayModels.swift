import Foundation

// Mirrors routes/relay.js on the Step 1 backend — same contract
// Android's data/RelayModels.kt targets. Field names match the backend's
// JSON exactly (toPublicDestination(), the /ingest-url handler, and the
// subscription group) so Codable needs no custom key mapping.

struct RelayDestination: Decodable, Identifiable, Equatable {
    let id: String
    let platform: String
    let label: String?
    let rtmpUrl: String?
    let streamKeyLast4: String?
    let enabled: Bool
    let createdAt: String?
    let updatedAt: String?
}

// Every response DTO below that can carry a backend error message
// conforms to this, so `RelayRepository.extractMessage` can read it
// without a per-call-site branch for each response shape.
protocol APIMessage {
    var message: String? { get }
}

struct DestinationListResponse: Decodable, APIMessage {
    let success: Bool
    let destinations: [RelayDestination]?
    let message: String?

    var destinationsOrEmpty: [RelayDestination] { destinations ?? [] }
}

struct DestinationResponse: Decodable, APIMessage {
    let success: Bool
    let destination: RelayDestination?
    let message: String?
}

// POST /api/relay/destinations body. `platform` is one of the backend's
// known platform slugs (e.g. "youtube", "twitch", "custom") — validated
// server-side (services/relayDestinations.js); this app doesn't duplicate
// that allow-list, it just surfaces whatever message comes back on 400.
struct AddDestinationRequest: Encodable {
    let platform: String
    let label: String?
    let rtmpUrl: String
    let streamKey: String
}

// PATCH /api/relay/destinations/:id body — any subset of fields. A nil
// field means "don't change this," matching the backend's "only those
// provided are changed" contract — Codable's default `encodeIfPresent`
// via optional properties gives us that for free.
struct PatchDestinationRequest: Encodable {
    var label: String? = nil
    var rtmpUrl: String? = nil
    var streamKey: String? = nil
    var enabled: Bool? = nil
}

struct SimpleSuccessResponse: Decodable, APIMessage {
    let success: Bool
    let message: String?
}

// GET /api/relay/ingest-url — Step 4 addition to routes/relay.js. See
// that route's header comment for why the backend also computes this
// (shares INGEST_KEY_SECRET with the relay server).
struct IngestURLResponse: Decodable, APIMessage {
    let success: Bool
    let server: String?
    let streamKey: String?
    let ingestUrl: String?
    let message: String?
}

// POST /api/relay/subscription/checkout
struct CheckoutRequest: Encodable {
    let successUrl: String
    let cancelUrl: String
}

struct CheckoutResponse: Decodable, APIMessage {
    let success: Bool
    let checkoutUrl: String?
    let monthlyPrice: Double?
    let currency: String?
    let message: String?
}

// GET /api/relay/subscription
struct SubscriptionStatusResponse: Decodable {
    let success: Bool
    let subscribed: Bool?
    let status: String? // "none" | "active" | "past_due" | "cancelled"
    let currentPeriodEnd: String?
    let cancelAtPeriodEnd: Bool?

    var statusOrNone: String { status ?? "none" }
    var cancelAtPeriodEndFlag: Bool { cancelAtPeriodEnd ?? false }
}

struct CancelSubscriptionRequest: Encodable {
    var atPeriodEnd: Bool = true
}
