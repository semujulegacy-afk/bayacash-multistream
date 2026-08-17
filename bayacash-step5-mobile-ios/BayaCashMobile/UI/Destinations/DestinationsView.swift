import SwiftUI

// Talks to the same POST/GET/PATCH/DELETE /api/relay/destinations
// endpoints Step 1 built — this screen is the "in-app UI to manage relay
// destinations" line item, same as Android's Step 4. The relay server
// itself (Step 2) fans a single relay ingest stream out to every enabled
// destination listed here.
struct DestinationsView: View {
    @StateObject var viewModel: DestinationsViewModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("Multistream destinations")
                    .font(.title2).bold()
                    .foregroundColor(.bayaTextPrimary)
                Text("Everyone you add here gets your stream automatically once you go live — the relay fans out to all enabled destinations.")
                    .font(.caption)
                    .foregroundColor(.bayaTextSecondary)

                if let error = viewModel.errorMessage {
                    Text(error).font(.caption).foregroundColor(.bayaError)
                }

                if viewModel.loading {
                    ProgressView().tint(.white)
                } else {
                    VStack(spacing: 0) {
                        ForEach(viewModel.destinations) { destination in
                            DestinationRow(
                                destination: destination,
                                onToggle: { viewModel.toggleEnabled(destination) },
                                onDelete: { viewModel.delete(destination) }
                            )
                            Divider().background(Color.white.opacity(0.1))
                        }
                    }
                }

                Divider().background(Color.white.opacity(0.1)).padding(.vertical, 8)

                AddDestinationForm(viewModel: viewModel)
            }
            .padding(16)
        }
        .background(Color.bayaBackground.ignoresSafeArea())
    }
}

private struct DestinationRow: View {
    let destination: RelayDestination
    let onToggle: () -> Void
    let onDelete: () -> Void

    var body: some View {
        HStack(alignment: .center) {
            VStack(alignment: .leading, spacing: 2) {
                Text((destination.label?.isEmpty == false ? destination.label : nil) ?? destination.platform)
                    .foregroundColor(.bayaTextPrimary)
                Text("\(destination.platform) · key •••• \(destination.streamKeyLast4 ?? "----")")
                    .font(.caption)
                    .foregroundColor(.bayaTextSecondary)
            }
            Spacer()
            Toggle("", isOn: Binding(get: { destination.enabled }, set: { _ in onToggle() }))
                .labelsHidden()
                .tint(.bayaAccent)
            Button("Remove", action: onDelete)
                .foregroundColor(.bayaError)
        }
        .padding(.vertical, 8)
    }
}

private struct AddDestinationForm: View {
    @ObservedObject var viewModel: DestinationsViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Add a destination")
                .font(.headline)
                .foregroundColor(.bayaTextPrimary)

            TextField("Platform (youtube, twitch, facebook, kick, tiktok, custom)", text: Binding(
                get: { viewModel.form.platform }, set: { viewModel.onPlatformChange($0) }
            )).textFieldStyle(BayaCashTextFieldStyle())
                .textInputAutocapitalization(.never)

            TextField("Label (optional)", text: Binding(
                get: { viewModel.form.label }, set: { viewModel.onLabelChange($0) }
            )).textFieldStyle(BayaCashTextFieldStyle())

            TextField("RTMP server URL", text: Binding(
                get: { viewModel.form.rtmpUrl }, set: { viewModel.onRtmpURLChange($0) }
            )).textFieldStyle(BayaCashTextFieldStyle())
                .textInputAutocapitalization(.never)

            TextField("Stream key", text: Binding(
                get: { viewModel.form.streamKey }, set: { viewModel.onStreamKeyChange($0) }
            )).textFieldStyle(BayaCashTextFieldStyle())
                .textInputAutocapitalization(.never)

            if let error = viewModel.form.validationError {
                Text(error).font(.caption).foregroundColor(.bayaError)
            }

            Button(viewModel.submitting ? "Adding…" : "Add destination") {
                viewModel.addDestination()
            }
            .buttonStyle(BayaCashButtonStyle())
            .disabled(viewModel.submitting)
        }
    }
}
