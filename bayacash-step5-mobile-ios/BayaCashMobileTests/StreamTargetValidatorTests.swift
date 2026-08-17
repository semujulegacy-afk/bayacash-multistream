import XCTest
@testable import BayaCashMobile

final class StreamTargetValidatorTests: XCTestCase {
    func testValidTargetPasses() {
        XCTAssertNil(StreamTargetValidator.validate(rtmpUrl: "rtmp://a.rtmp.youtube.com/live2", streamKey: "abcd-1234"))
    }

    func testValidSecureSchemePasses() {
        XCTAssertNil(StreamTargetValidator.validate(rtmpUrl: "rtmps://live.example.com/app", streamKey: "key123"))
    }

    func testEmptyURLFails() {
        XCTAssertNotNil(StreamTargetValidator.validate(rtmpUrl: "", streamKey: "key123"))
    }

    func testMissingSchemeFails() {
        let message = StreamTargetValidator.validate(rtmpUrl: "a.rtmp.youtube.com/live2", streamKey: "key123")
        XCTAssertNotNil(message)
        XCTAssertTrue(message!.contains("rtmp://"))
    }

    func testEmptyStreamKeyFails() {
        XCTAssertNotNil(StreamTargetValidator.validate(rtmpUrl: "rtmp://a.rtmp.youtube.com/live2", streamKey: ""))
    }

    func testStreamKeyWithSpaceFails() {
        let message = StreamTargetValidator.validate(rtmpUrl: "rtmp://a.rtmp.youtube.com/live2", streamKey: "key with space")
        XCTAssertNotNil(message)
    }

    func testWhitespaceOnlyURLFails() {
        XCTAssertNotNil(StreamTargetValidator.validate(rtmpUrl: "   ", streamKey: "key123"))
    }
}
