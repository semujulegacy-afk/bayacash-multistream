import SwiftUI

/// Mirrors `ui/theme/Color.kt` + `Theme.kt` on Android — same palette,
/// SwiftUI has no Material3-style ColorScheme to plug into so this is a
/// small set of semantic colors used directly by each screen instead.
extension Color {
    static let bayaBackground = Color(red: 0.07, green: 0.09, blue: 0.13) // #121721
    static let bayaSurface = Color(red: 0.11, green: 0.14, blue: 0.19)    // #1C2431
    static let bayaAccent = Color(red: 0.13, green: 0.77, blue: 0.37)     // #22C55E — matches the overlay's goal-fill green
    static let bayaError = Color(red: 0.94, green: 0.27, blue: 0.27)
    static let bayaTextPrimary = Color.white
    static let bayaTextSecondary = Color.white.opacity(0.65)
}

struct BayaCashButtonStyle: ButtonStyle {
    var isDestructive: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .foregroundColor(.white)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .background(isDestructive ? Color.bayaError : Color.bayaAccent)
            .cornerRadius(10)
            .opacity(configuration.isPressed ? 0.8 : 1.0)
    }
}

struct BayaCashOutlinedButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .foregroundColor(.bayaAccent)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(Color.bayaAccent, lineWidth: 1.5)
            )
            .opacity(configuration.isPressed ? 0.7 : 1.0)
    }
}

struct BayaCashTextFieldStyle: TextFieldStyle {
    func _body(configuration: TextField<Self._Label>) -> some View {
        configuration
            .padding(12)
            .background(Color.bayaSurface)
            .foregroundColor(.bayaTextPrimary)
            .cornerRadius(8)
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(Color.white.opacity(0.12), lineWidth: 1)
            )
    }
}
