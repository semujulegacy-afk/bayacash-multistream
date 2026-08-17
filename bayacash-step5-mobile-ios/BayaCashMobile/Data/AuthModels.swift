import Foundation

// Mirrors POST /api/auth/login on the Step 1 backend (routes/auth.js) —
// same contract Android's data/AuthModels.kt targets. Field names match
// the backend's JSON exactly so Codable needs no custom CodingKeys.

struct LoginRequest: Encodable {
    let email: String
    let password: String
    let totpCode: String?
}

struct LoginResponse: Decodable {
    let success: Bool
    let token: String?
    let creator: Creator?
    // Present (and true) instead of a token when the account has 2FA
    // enabled and no code was supplied yet — the backend's distinct
    // "ask for a code, don't say invalid password" response shape.
    let requiresTotp: Bool?
    let message: String?

    var requiresTotpFlag: Bool { requiresTotp ?? false }
}

struct Creator: Decodable {
    let username: String
    let country: String
    let currency: String
    let balance: String?
    let payoutHandle: String?
}
