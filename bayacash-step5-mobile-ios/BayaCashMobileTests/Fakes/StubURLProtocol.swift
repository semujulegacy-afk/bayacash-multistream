import Foundation

/// Minimal `URLProtocol` stub so repository tests can control HTTP
/// responses without a real network call — mirrors the role an OkHttp
/// `MockWebServer`/fake `Call.Factory` plays in the Android test suite.
final class StubURLProtocol: URLProtocol {
    struct Stub {
        let statusCode: Int
        let json: String
    }

    /// Keyed by "METHOD path" (e.g. "POST /api/auth/login") so a single
    /// test can stub multiple endpoints without needing per-test
    /// subclassing.
    static var stubs: [String: Stub] = [:]

    static func session() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: config)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let method = request.httpMethod else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let key = "\(method) \(url.path)"
        guard let stub = Self.stubs[key] else {
            client?.urlProtocol(self, didFailWithError: URLError(.fileDoesNotExist))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: stub.statusCode, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(stub.json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
