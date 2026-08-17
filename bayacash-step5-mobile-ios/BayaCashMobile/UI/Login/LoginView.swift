import SwiftUI

struct LoginView: View {
    @ObservedObject var viewModel: LoginViewModel
    let onLoggedIn: (_ username: String) -> Void

    var body: some View {
        VStack(spacing: 12) {
            Spacer()
            Text("BayaCash")
                .font(.largeTitle).bold()
                .foregroundColor(.bayaTextPrimary)
            Text("Sign in to go live")
                .font(.subheadline)
                .foregroundColor(.bayaTextSecondary)

            Spacer().frame(height: 24)

            TextField("Email", text: $viewModel.email)
                .textFieldStyle(BayaCashTextFieldStyle())
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(viewModel.isLoading)

            SecureField("Password", text: $viewModel.password)
                .textFieldStyle(BayaCashTextFieldStyle())
                .disabled(viewModel.isLoading)

            if viewModel.awaitingTotp {
                TextField("2FA code", text: $viewModel.totpCode)
                    .textFieldStyle(BayaCashTextFieldStyle())
                    .keyboardType(.numberPad)
                    .disabled(viewModel.isLoading)
            }

            if let error = viewModel.errorMessage {
                Text(error)
                    .font(.caption)
                    .foregroundColor(.bayaError)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            Spacer().frame(height: 12)

            Button {
                viewModel.submit()
            } label: {
                if viewModel.isLoading {
                    ProgressView().tint(.white)
                } else {
                    Text(viewModel.awaitingTotp ? "Verify & sign in" : "Sign in")
                }
            }
            .buttonStyle(BayaCashButtonStyle())
            .disabled(viewModel.isLoading)

            Spacer()
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.bayaBackground.ignoresSafeArea())
        .onChange(of: viewModel.loggedInUsername) { _, username in
            if let username { onLoggedIn(username) }
        }
    }
}
