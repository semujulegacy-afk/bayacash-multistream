import Foundation

@MainActor
final class LoginViewModel: ObservableObject {
    @Published var email: String = "" { didSet { errorMessage = nil } }
    @Published var password: String = "" { didSet { errorMessage = nil } }
    @Published var totpCode: String = "" { didSet { errorMessage = nil } }
    @Published private(set) var awaitingTotp = false
    @Published private(set) var isLoading = false
    @Published private(set) var errorMessage: String?
    @Published private(set) var loggedInUsername: String?

    private let authRepository: AuthRepository

    init(authRepository: AuthRepository) {
        self.authRepository = authRepository
    }

    func submit() {
        guard !email.trimmingCharacters(in: .whitespaces).isEmpty, !password.isEmpty else {
            errorMessage = "Enter your email and password."
            return
        }

        Task {
            isLoading = true
            errorMessage = nil
            let result = await authRepository.login(
                email: email,
                password: password,
                totpCode: totpCode.isEmpty ? nil : totpCode
            )
            isLoading = false
            switch result {
            case let .success(_, creator):
                loggedInUsername = creator.username
            case .requiresTotp:
                awaitingTotp = true
                errorMessage = "Enter your 2FA code to finish signing in."
            case let .failure(message):
                errorMessage = message
            }
        }
    }
}
