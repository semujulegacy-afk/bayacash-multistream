import Foundation

/// Same shape as Android's `RelayRepository.kt`: every call goes through
/// `APIClient` (constructed with a `TokenStore`, so every request here
/// already carries `Authorization: Bearer <token>` — see `APIClient`'s
/// header comment) and comes back as this small `Result`-like enum
/// rather than leaking HTTP status codes upward.
enum RelayResult<T> {
    case success(T)
    case failure(message: String)
}

final class RelayRepository {
    private let client: APIClient

    init(client: APIClient) {
        self.client = client
    }

    func listDestinations() async -> RelayResult<[RelayDestination]> {
        await safeCall {
            let response = try await client.request("GET", "/api/relay/destinations", as: DestinationListResponse.self)
            return response.destinationsOrEmpty
        }
    }

    func addDestination(platform: String, label: String?, rtmpUrl: String, streamKey: String) async -> RelayResult<RelayDestination> {
        await safeCall {
            let body = AddDestinationRequest(platform: platform, label: label, rtmpUrl: rtmpUrl, streamKey: streamKey)
            let response = try await client.request("POST", "/api/relay/destinations", body: body, as: DestinationResponse.self)
            guard let destination = response.destination else {
                throw APIError(httpStatus: nil, backendMessage: "Something went wrong. Please try again.", underlying: nil)
            }
            return destination
        }
    }

    func setEnabled(id: String, enabled: Bool) async -> RelayResult<RelayDestination> {
        await safeCall {
            let body = PatchDestinationRequest(enabled: enabled)
            let response = try await client.request("PATCH", "/api/relay/destinations/\(id)", body: body, as: DestinationResponse.self)
            guard let destination = response.destination else {
                throw APIError(httpStatus: nil, backendMessage: "Something went wrong. Please try again.", underlying: nil)
            }
            return destination
        }
    }

    func deleteDestination(id: String) async -> RelayResult<Void> {
        await safeCall {
            struct Empty: Encodable {}
            _ = try await client.request("DELETE", "/api/relay/destinations/\(id)", body: Empty(), as: SimpleSuccessResponse.self)
            return ()
        }
    }

    // The relay ingest URL a creator streams to instead of a manually
    // typed destination — see routes/relay.js's GET /ingest-url (Step 4
    // addition) and StreamTarget.relay() on the streaming side, which
    // this feeds directly.
    func getIngestURL() async -> RelayResult<IngestURLResponse> {
        await safeCall {
            try await client.request("GET", "/api/relay/ingest-url", as: IngestURLResponse.self)
        }
    }

    func startCheckout(successURL: String, cancelURL: String) async -> RelayResult<CheckoutResponse> {
        await safeCall {
            let body = CheckoutRequest(successUrl: successURL, cancelUrl: cancelURL)
            return try await client.request("POST", "/api/relay/subscription/checkout", body: body, as: CheckoutResponse.self)
        }
    }

    func getSubscriptionStatus() async -> RelayResult<SubscriptionStatusResponse> {
        await safeCall {
            try await client.request("GET", "/api/relay/subscription", as: SubscriptionStatusResponse.self)
        }
    }

    func cancelSubscription(atPeriodEnd: Bool = true) async -> RelayResult<Void> {
        await safeCall {
            let body = CancelSubscriptionRequest(atPeriodEnd: atPeriodEnd)
            _ = try await client.request("POST", "/api/relay/subscription/cancel", body: body, as: SimpleSuccessResponse.self)
            return ()
        }
    }

    // Shared plumbing: run an API call, map a thrown APIError/other error
    // to RelayResult.failure with the backend's own message when
    // present, never leak the raw error (same reasoning as AuthRepository).
    private func safeCall<T>(_ block: () async throws -> T) async -> RelayResult<T> {
        do {
            return .success(try await block())
        } catch let error as APIError {
            if let backendMessage = error.backendMessage {
                return .failure(message: backendMessage)
            }
            return .failure(message: genericError(for: error.httpStatus))
        } catch {
            return .failure(message: "Couldn't reach BayaCash. Check your connection and try again.")
        }
    }

    private func genericError(for httpStatus: Int?) -> String {
        switch httpStatus {
        case 401: return "Please log in again."
        case 403: return "You don't have access to this."
        case 404: return "Not found."
        case 409: return "That's already the case."
        default: return "Something went wrong. Please try again."
        }
    }
}
