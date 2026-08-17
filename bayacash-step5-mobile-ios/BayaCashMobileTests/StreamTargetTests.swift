import XCTest
@testable import BayaCashMobile

final class StreamTargetTests: XCTestCase {
    func testManualTargetJoinsURLAndKey() {
        let target = StreamTarget(label: "YouTube", rtmpUrl: "rtmp://a.rtmp.youtube.com/live2", streamKey: "abcd-1234")
        XCTAssertEqual(target.ingestURL(), "rtmp://a.rtmp.youtube.com/live2/abcd-1234")
    }

    func testManualTargetStripsTrailingSlashBeforeJoining() {
        let target = StreamTarget(label: "YouTube", rtmpUrl: "rtmp://a.rtmp.youtube.com/live2/", streamKey: "abcd-1234")
        XCTAssertEqual(target.ingestURL(), "rtmp://a.rtmp.youtube.com/live2/abcd-1234")
    }

    func testRelayTargetUsesIngestURLOverrideVerbatim() {
        let target = StreamTarget.relay(server: "rtmp://relay.bayacash.app/live", streamKey: "sk_abc", ingestUrl: "rtmp://relay.bayacash.app/live?key=sk_abc")
        XCTAssertEqual(target.ingestURL(), "rtmp://relay.bayacash.app/live?key=sk_abc")
        XCTAssertEqual(target.label, "BayaCash Relay")
    }
}
