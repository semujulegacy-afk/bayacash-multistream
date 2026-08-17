import Foundation
import Security

/// Backend JWTs expire after 24h (see routes/auth.js's header comment)
/// and carry no refresh mechanism yet — this store just persists whatever
/// was issued at last login, same scope as Android's `TokenStore.kt`
/// (`EncryptedSharedPreferences`). The iOS Keychain is the direct
/// equivalent — items are encrypted at rest by the OS and (with
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) never leave this
/// device, never sync to iCloud Keychain, and aren't readable until
/// after the device's first unlock post-boot.
final class TokenStore {

    private let service = "com.bayacash.mobile.auth"
    private let tokenAccount = "jwt_token"
    private let usernameAccount = "username"

    func saveSession(token: String, username: String) {
        write(account: tokenAccount, value: token)
        write(account: usernameAccount, value: username)
    }

    func token() -> String? { read(account: tokenAccount) }
    func username() -> String? { read(account: usernameAccount) }
    func isLoggedIn() -> Bool { token() != nil }

    func clear() {
        delete(account: tokenAccount)
        delete(account: usernameAccount)
    }

    // MARK: - Keychain plumbing

    private func write(account: String, value: String) {
        let data = Data(value.utf8)
        var query = baseQuery(account: account)
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

        // Overwrite semantics: delete-then-add is simpler and avoids the
        // update-vs-add branch SecItemUpdate would otherwise need.
        SecItemDelete(baseQuery(account: account) as CFDictionary)
        let status = SecItemAdd(query as CFDictionary, nil)
        if status != errSecSuccess {
            // Keychain writes can fail (e.g. device passcode not set for
            // ThisDeviceOnly items in rare configurations). There's no
            // safe fallback to plaintext storage for a JWT — surfacing
            // this as a silent no-op means the next `token()` read
            // returns nil and AuthRepository's isLoggedIn() check simply
            // treats it as "not logged in," which is the correct failure
            // mode (never treat a failed secure write as a successful login).
            #if DEBUG
            print("TokenStore: Keychain write failed for \(account), status \(status)")
            #endif
        }
    }

    private func read(account: String) -> String? {
        var query = baseQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func delete(account: String) {
        SecItemDelete(baseQuery(account: account) as CFDictionary)
    }

    private func baseQuery(account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}
