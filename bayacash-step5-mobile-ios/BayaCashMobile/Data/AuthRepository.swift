import Foundation

/// Same shape as Android's `AuthRepository.kt`: turns the API client's
/// throwing/HTTP-status surface into a small enum the ViewModel can
/// switch on without HTTP-status knowledge leaking into the UI layer.
enum LoginResult {
    case success(token: String, creator: Creator)
    // Password was correct but the account has 2FA enabled and no code
    // was supplied — backend signals this with 200 + requiresTotp:true,
    // not an error status, precisely so the UI can prompt for a code
    // instead of showing "invalid email or password" (see routes/auth.js).
    case requiresTotp
    case failure(message: String)
}

final class AuthRepository {
    private let client: APIClient
    private let tokenStore: TokenStore

    init(client: APIClient, tokenStore: TokenStore) {
        self.client = client
        self.tokenStore = tokenStore
    }

    func login(email: String, password: String, totpCode: String? = nil) async -> LoginResult {
        let request = LoginRequest(
            email: email.trimmingCharacters(in: .whitespacesAndNewlines),
            password: password,
            totpCode: totpCode
        )
        do {
            let response = try await client.request("POST", "/api/auth/login", body: request, as: LoginResponse.self)
            if response.requiresTotpFlag {
                return .requiresTotp
            }
            if response.success, let token = response.token, let creator = response.creator {
                tokenStore.saveSession(token: token, username: creator.username)
                return .success(token: token, creator: creator)
            }
            return .failure(message: response.message ?? "Something went wrong. Please try again.")
        } catch let error as APIError {
            if let backendMessage = error.backendMessage {
                return .failure(message: backendMessage)
            }
            return .failure(message: genericError(for: error.httpStatus))
        } catch {
            // Network failure, timeout, malformed JSON, etc. — never leak
            // the raw error verbatim to the UI (could contain a raw
            // URL/host detail); keep it generic, same reasoning as
            // Android's AuthRepository.
            return .failure(message: "Couldn't reach BayaCash. Check your connection and try again.")
        }
    }

    func logout() { tokenStore.clear() }
    func isLoggedIn() -> Bool { tokenStore.isLoggedIn() }
    func currentUsername() -> String? { tokenStore.username() }

    private func genericError(for httpStatus: Int?) -> String {
        switch httpStatus {
        case 401: return "Invalid email or password."
        case 403: return "Please verify your email before logging in."
        default: return "Something went wrong. Please try again."
        }
    }
}
