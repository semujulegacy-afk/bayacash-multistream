import XCTest
@testable import BayaCashMobile

final class OverlayEventParserTests: XCTestCase {
    func testParsesTipEvent() {
        let json = #"{"type":"tip","amount":5.5,"currency":"USD","txId":"tx_1","giftId":"g_1","giftName":"Phoenix"}"#
        guard case let .tip(amount, currency, txId, giftId, giftName) = OverlayEventParser.parse(json) else {
            return XCTFail("expected .tip")
        }
        XCTAssertEqual(amount, 5.5)
        XCTAssertEqual(currency, "USD")
        XCTAssertEqual(txId, "tx_1")
        XCTAssertEqual(giftId, "g_1")
        XCTAssertEqual(giftName, "Phoenix")
    }

    func testParsesTipEventWithoutGift() {
        let json = #"{"type":"tip","amount":2,"currency":"UGX"}"#
        guard case let .tip(amount, currency, _, giftId, giftName) = OverlayEventParser.parse(json) else {
            return XCTFail("expected .tip")
        }
        XCTAssertEqual(amount, 2)
        XCTAssertEqual(currency, "UGX")
        XCTAssertNil(giftId)
        XCTAssertNil(giftName)
    }

    func testParsesGoalProgressEvent() {
        let json = #"{"type":"goal_progress","goalId":"goal_1","label":"New mic","targetAmount":100,"currentAmount":40,"currency":"USD","status":"active"}"#
        guard case let .goalProgress(goalId, label, target, current, currency, status) = OverlayEventParser.parse(json) else {
            return XCTFail("expected .goalProgress")
        }
        XCTAssertEqual(goalId, "goal_1")
        XCTAssertEqual(label, "New mic")
        XCTAssertEqual(target, 100)
        XCTAssertEqual(current, 40)
        XCTAssertEqual(currency, "USD")
        XCTAssertEqual(status, "active")
    }

    func testParsesStreamStatusEvent() {
        let json = #"{"type":"stream_status","isLive":true}"#
        XCTAssertEqual(OverlayEventParser.parse(json), .streamStatus(isLive: true))
    }

    func testUnknownTypeReturnsUnknown() {
        XCTAssertEqual(OverlayEventParser.parse(#"{"type":"something_new"}"#), .unknown)
    }

    func testMalformedJSONReturnsUnknown() {
        XCTAssertEqual(OverlayEventParser.parse("not json at all"), .unknown)
    }

    func testMissingTypeFieldReturnsUnknown() {
        XCTAssertEqual(OverlayEventParser.parse(#"{"amount":5}"#), .unknown)
    }
}
