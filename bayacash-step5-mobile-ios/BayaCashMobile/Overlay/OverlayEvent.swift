import Foundation

/// Mirrors the JSON payloads services/alertBus.js publishes over
/// `GET /tip/:username/events` (routes/overlay.js) on the Step 1
/// backend — the exact same SSE feed both the OBS browser-source overlay
/// and the Android app (Step 4) consume. Nothing new on the backend for
/// this; this is one more client for infrastructure that already existed.
enum OverlayEvent: Equatable {
    case tip(amount: Double, currency: String, txId: String?, giftId: String?, giftName: String?)
    case goalProgress(goalId: String, label: String?, targetAmount: Double, currentAmount: Double, currency: String, status: String)
    case streamStatus(isLive: Bool)
    // Any `type` this app doesn't render yet (the feed is shared with
    // the OBS overlay and Android, which may support event types this
    // app doesn't need to act on) — swallowed by the caller rather than
    // crashing the connection over an unrecognized message.
    case unknown
}

/// Pure function, deliberately separated from the streaming SSE client
/// (`SSEOverlayEventClient`) below so it's unit-testable without a fake
/// socket — see `OverlayEventParserTests`.
enum OverlayEventParser {
    static func parse(_ json: String) -> OverlayEvent {
        guard let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .unknown
        }

        switch object["type"] as? String {
        case "tip":
            return .tip(
                amount: object["amount"] as? Double ?? 0,
                currency: object["currency"] as? String ?? "USD",
                txId: object["txId"] as? String,
                giftId: object["giftId"] as? String,
                giftName: object["giftName"] as? String
            )
        case "goal_progress":
            return .goalProgress(
                goalId: object["goalId"] as? String ?? "",
                label: object["label"] as? String,
                targetAmount: object["targetAmount"] as? Double ?? 0,
                currentAmount: object["currentAmount"] as? Double ?? 0,
                currency: object["currency"] as? String ?? "USD",
                status: object["status"] as? String ?? "active"
            )
        case "stream_status":
            return .streamStatus(isLive: object["isLive"] as? Bool ?? false)
        default:
            return .unknown
        }
    }
}
