import Foundation
import CoreGraphics

/// What the on-stream overlay currently shows. Two independent pieces:
/// a transient tip-alert popup (auto-dismissed after
/// `OverlayEventReducer.tipAlertVisibleSeconds`) and a goal bar that
/// persists until the goal itself changes/completes — same two widgets
/// the existing OBS overlay (routes/overlay.js) and Android's Step 4
/// overlay render, just consumed by this app's own compositor.
struct OverlayUIState: Equatable {
    var tipAlert: TipAlertUIState?
    var goalBar: GoalBarUIState?
}

struct TipAlertUIState: Equatable {
    let headline: String // "New tip!" or "Sent the Phoenix!" for a named gift
    let amountLabel: String // pre-formatted, e.g. "$5.00"
    let shownAt: Date
}

struct GoalBarUIState: Equatable {
    let label: String
    let currentAmount: Double
    let targetAmount: Double
    let currency: String
    let completed: Bool

    var progressFraction: CGFloat {
        guard targetAmount > 0 else { return 0 }
        return CGFloat(min(max(currentAmount / targetAmount, 0), 1))
    }
}

/// Pure reducer — no UIKit/Combine types — so `OverlayEventReducerTests`
/// can drive it directly, same split as Android's `OverlayEventReducer`
/// (a plain Kotlin object with no Compose/coroutines types).
enum OverlayEventReducer {
    static let tipAlertVisibleSeconds: TimeInterval = 5.0

    static func reduce(_ current: OverlayUIState, event: OverlayEvent, now: Date) -> OverlayUIState {
        var next = current
        switch event {
        case let .tip(amount, currency, _, _, giftName):
            next.tipAlert = TipAlertUIState(
                headline: giftName.map { "Sent the \($0)!" } ?? "New tip!",
                amountLabel: formatAmount(amount, currency: currency),
                shownAt: now
            )
        case let .goalProgress(_, label, targetAmount, currentAmount, currency, status):
            next.goalBar = GoalBarUIState(
                label: label ?? "Goal",
                currentAmount: currentAmount,
                targetAmount: targetAmount,
                currency: currency,
                completed: status == "completed"
            )
        case .streamStatus, .unknown:
            break
        }
        return next
    }

    // Called on a tick (e.g. every second) rather than a one-shot
    // scheduled Task per alert, so overlapping tips just replace
    // `shownAt` and there's only ever one timer loop to reason about in
    // the ViewModel — same reasoning as Android's `clearExpiredTipAlert`.
    static func clearExpiredTipAlert(_ current: OverlayUIState, now: Date, visibleFor: TimeInterval) -> OverlayUIState {
        guard let alert = current.tipAlert else { return current }
        var next = current
        if now.timeIntervalSince(alert.shownAt) >= visibleFor {
            next.tipAlert = nil
        }
        return next
    }

    private static func formatAmount(_ amount: Double, currency: String) -> String {
        let symbol: String
        switch currency.uppercased() {
        case "USD": symbol = "$"
        case "UGX": symbol = "USh "
        case "KES": symbol = "KSh "
        case "NGN": symbol = "₦"
        default: symbol = "\(currency) "
        }
        return "\(symbol)\(String(format: "%.2f", amount))"
    }
}
