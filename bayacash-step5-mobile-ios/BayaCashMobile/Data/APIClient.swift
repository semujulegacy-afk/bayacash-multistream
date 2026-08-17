import Foundation

/// There's no Retrofit-equivalent code-generation library standard on
/// iOS the way there is on Android, so this one class plays the role of
/// Android's `NetworkModule.kt` + `AuthApi.kt` + `RelayApi.kt` combined:
/// a small typed wrapper over `URLSession` that every repository below
/// calls through. Endpoint paths and request/response shapes still
/// mirror `routes/auth.js` / `routes/relay.js` exactly — see
/// `AuthModels.swift` / `RelayModels.swift`.
struct APIError: Error {
    let httpStatus: Int?
    let backendMessage: String?
    let underlying: Error?
}

final class APIClient {
    private let baseURL: URL
    private let session: URLSession
    private let tokenStore: TokenStore?
    private let decoder: JSONDecoder
    private let encoder: JSONEncoder

    /// `tokenStore == nil` for the unauthenticated login client (mirrors
    /// `NetworkModule.createAuthApi()`, which has no `AuthInterceptor`).
    /// Passing a `TokenStore` attaches `Authorization: Bearer <token>` to
    /// every request (mirrors `NetworkModule.createRelayApi()` +
    /// `AuthInterceptor.kt`) — kept as a constructor choice rather than a
    /// runtime branch so a stray bug in token attachment can never affect
    /// the login flow it doesn't apply to, same reasoning as Android's
    /// two-Retrofit-instances split.
    /// `session` defaults to a real network-backed `URLSession` but is
    /// injectable — `AuthRepositoryTests`/`RelayRepositoryTests` pass a
    /// session configured with a `URLProtocol` stub instead of hitting
    /// the network, same role Android's tests get from an OkHttp
    /// `MockWebServer`/fake `Call.Factory`.
    init(baseURL: URL = Config.backendBaseURL, tokenStore: TokenStore? = nil, session: URLSession? = nil) {
        self.baseURL = baseURL
        self.tokenStore = tokenStore

        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = 15
            config.timeoutIntervalForResource = 15
            self.session = URLSession(configuration: config)
        }

        self.decoder = JSONDecoder()
        self.encoder = JSONEncoder()
    }

    func request<Body: Encodable, Response: Decodable>(
        _ method: String,
        _ path: String,
        body: Body,
        as type: Response.Type
    ) async throws -> Response {
        var urlRequest = try makeRequest(method: method, path: path)
        urlRequest.httpBody = try encoder.encode(body)
        return try await execute(urlRequest)
    }

    func request<Response: Decodable>(
        _ method: String,
        _ path: String,
        as type: Response.Type
    ) async throws -> Response {
        let urlRequest = try makeRequest(method: method, path: path)
        return try await execute(urlRequest)
    }

    private func makeRequest(method: String, path: String) throws -> URLRequest {
        guard let url = URL(string: path, relativeTo: baseURL) else {
            throw APIError(httpStatus: nil, backendMessage: nil, underlying: URLError(.badURL))
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token = tokenStore?.token() {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    private func execute<Response: Decodable>(_ request: URLRequest) async throws -> Response {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw APIError(httpStatus: nil, backendMessage: nil, underlying: error)
        }

        guard let http = response as? HTTPURLResponse else {
            throw APIError(httpStatus: nil, backendMessage: nil, underlying: nil)
        }

        // Every failure path here is JSON matching one of the ApiMessage
        // DTOs — try to pull a backend-provided message out even on
        // non-2xx, same as RelayRepository.extractMessage() on Android.
        if !(200...299).contains(http.statusCode) {
            let backendMessage = try? decoder.decode(SimpleSuccessResponse.self, from: data).message
            throw APIError(httpStatus: http.statusCode, backendMessage: backendMessage, underlying: nil)
        }

        do {
            return try decoder.decode(Response.self, from: data)
        } catch {
            throw APIError(httpStatus: http.statusCode, backendMessage: nil, underlying: error)
        }
    }
}
