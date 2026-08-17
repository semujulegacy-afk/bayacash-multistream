import XCTest
@testable import BayaCashMobile

final class OverlayEventReducerTests: XCTestCase {
    func testTipEventSetsAlertWithGenericHeadline() {
        let now = Date()
        let state = OverlayEventReducer.reduce(OverlayUIState(), event: .tip(amount: 5, currency: "USD", txId: nil, giftId: nil, giftName: nil), now: now)
        XCTAssertEqual(state.tipAlert?.headline, "New tip!")
        XCTAssertEqual(state.tipAlert?.amountLabel, "$5.00")
    }

    func testTipEventWithGiftNameUsesGiftHeadline() {
        let now = Date()
        let state = OverlayEventReducer.reduce(OverlayUIState(), event: .tip(amount: 10, currency: "USD", txId: nil, giftId: "g1", giftName: "Phoenix"), now: now)
        XCTAssertEqual(state.tipAlert?.headline, "Sent the Phoenix!")
    }

    func testGoalProgressSetsGoalBar() {
        let now = Date()
        let state = OverlayEventReducer.reduce(OverlayUIState(), event: .goalProgress(goalId: "g1", label: "New mic", targetAmount: 100, currentAmount: 40, currency: "USD", status: "active"), now: now)
        XCTAssertEqual(state.goalBar?.label, "New mic")
        XCTAssertEqual(state.goalBar?.progressFraction, 0.4, accuracy: 0.001)
        XCTAssertFalse(state.goalBar?.completed ?? true)
    }

    func testGoalProgressCompletedStatusMarksCompleted() {
        let state = OverlayEventReducer.reduce(OverlayUIState(), event: .goalProgress(goalId: "g1", label: nil, targetAmount: 100, currentAmount: 100, currency: "USD", status: "completed"), now: Date())
        XCTAssertTrue(state.goalBar?.completed ?? false)
        XCTAssertEqual(state.goalBar?.label, "Goal") // nil label falls back
    }

    func testUnknownEventLeavesStateUnchanged() {
        let initial = OverlayUIState(tipAlert: TipAlertUIState(headline: "New tip!", amountLabel: "$1.00", shownAt: Date()), goalBar: nil)
        let result = OverlayEventReducer.reduce(initial, event: .unknown, now: Date())
        XCTAssertEqual(result, initial)
    }

    func testGoalBarProgressFractionClampsAtOneWhenOverfunded() {
        let state = OverlayEventReducer.reduce(OverlayUIState(), event: .goalProgress(goalId: "g1", label: "Goal", targetAmount: 100, currentAmount: 150, currency: "USD", status: "active"), now: Date())
        XCTAssertEqual(state.goalBar?.progressFraction, 1.0)
    }

    func testGoalBarProgressFractionIsZeroForZeroTarget() {
        let state = OverlayEventReducer.reduce(OverlayUIState(), event: .goalProgress(goalId: "g1", label: "Goal", targetAmount: 0, currentAmount: 0, currency: "USD", status: "active"), now: Date())
        XCTAssertEqual(state.goalBar?.progressFraction, 0)
    }

    func testClearExpiredTipAlertRemovesAfterWindow() {
        let shownAt = Date(timeIntervalSince1970: 0)
        let state = OverlayUIState(tipAlert: TipAlertUIState(headline: "New tip!", amountLabel: "$1.00", shownAt: shownAt), goalBar: nil)
        let now = shownAt.addingTimeInterval(6)
        let result = OverlayEventReducer.clearExpiredTipAlert(state, now: now, visibleFor: 5.0)
        XCTAssertNil(result.tipAlert)
    }

    func testClearExpiredTipAlertKeepsAlertWithinWindow() {
        let shownAt = Date(timeIntervalSince1970: 0)
        let state = OverlayUIState(tipAlert: TipAlertUIState(headline: "New tip!", amountLabel: "$1.00", shownAt: shownAt), goalBar: nil)
        let now = shownAt.addingTimeInterval(2)
        let result = OverlayEventReducer.clearExpiredTipAlert(state, now: now, visibleFor: 5.0)
        XCTAssertNotNil(result.tipAlert)
    }

    func testClearExpiredTipAlertNoOpWhenNoAlertPresent() {
        let state = OverlayUIState()
        let result = OverlayEventReducer.clearExpiredTipAlert(state, now: Date(), visibleFor: 5.0)
        XCTAssertEqual(result, state)
    }

    func testFormatsUgandaShillingsWithPrefix() {
        let state = OverlayEventReducer.reduce(OverlayUIState(), event: .tip(amount: 15000, currency: "UGX", txId: nil, giftId: nil, giftName: nil), now: Date())
        XCTAssertEqual(state.tipAlert?.amountLabel, "USh 15000.00")
    }
}
