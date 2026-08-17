import SwiftUI

struct GoLiveView: View {
    @StateObject var viewModel: GoLiveViewModel
    let onManageDestinations: () -> Void
    let onManageSubscription: () -> Void
    let onLogOut: () -> Void

    @State private var permissionsGranted: Bool?

    var body: some View {
        Group {
            if permissionsGranted == nil {
                CameraMicPermissionGate { granted in
                    permissionsGranted = granted
                    viewModel.onPermissionsResult(granted: granted)
                }
            } else if permissionsGranted == false {
                PermissionDeniedContent()
            } else {
                liveContent
            }
        }
        .background(Color.bayaBackground.ignoresSafeArea())
        .onDisappear { viewModel.release() }
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button("Log out", action: onLogOut)
                    .foregroundColor(.bayaTextSecondary)
            }
        }
    }

    private var liveContent: some View {
        VStack(spacing: 0) {
            // Camera preview surface. HaishinKit's example app wires its
            // stream's output through an `MTHKView`/`HKView`-equivalent
            // preview layer (see the HaishinKit README's Quick Start) —
            // wiring the real preview view here is a small, isolated
            // follow-up once this is opened in Xcode against the actual
            // library; a placeholder keeps this screen's layout and
            // state wiring complete and reviewable independent of that.
            // See HaishinKitRtmpController.swift's header note.
            ZStack {
                Color.black
                Text("Camera preview")
                    .foregroundColor(.white.opacity(0.6))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            statusBar

            VStack(spacing: 8) {
                switch viewModel.streamState {
                case .live, .connecting, .reconnecting:
                    Button("Stop stream") { viewModel.stop() }
                        .buttonStyle(BayaCashOutlinedButtonStyle())
                        .tint(.bayaError)
                default:
                    ingestStatusRow
                    if case .unavailable = viewModel.ingestState {
                        destinationForm
                    }
                    Button("Go Live") { viewModel.goLive() }
                        .buttonStyle(BayaCashButtonStyle())
                        .padding(.top, 4)
                    HStack(spacing: 8) {
                        Button("Destinations", action: onManageDestinations)
                            .buttonStyle(BayaCashOutlinedButtonStyle())
                        Button("Multistream plan", action: onManageSubscription)
                            .buttonStyle(BayaCashOutlinedButtonStyle())
                    }
                }
            }
            .padding(16)
        }
    }

    // Step 4-equivalent: the phone always pushes to the relay now (see
    // GoLiveViewModel.IngestState) — this row tells the creator that's
    // what's about to happen, or explains why they're seeing the
    // manual-entry fallback instead of hiding the reason.
    @ViewBuilder
    private var ingestStatusRow: some View {
        switch viewModel.ingestState {
        case .loading:
            Text("Setting up your relay stream…")
                .font(.caption)
                .foregroundColor(.gray)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, 4)
        case .ready:
            Text("Streaming to your BayaCash Relay — configure where it fans out under Destinations.")
                .font(.caption)
                .foregroundColor(.bayaAccent)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, 4)
        case let .unavailable(message):
            VStack(alignment: .leading, spacing: 4) {
                Text(message).font(.caption).foregroundColor(.bayaError)
                Button("Retry relay setup") { viewModel.retryIngestURL() }
                    .buttonStyle(BayaCashOutlinedButtonStyle())
            }
            .padding(.bottom, 4)
        }
    }

    private var statusBar: some View {
        let (label, color): (String, Color) = {
            switch viewModel.streamState {
            case .idle, .previewReady: return ("Ready", .gray)
            case .connecting: return ("Connecting…", .orange)
            case .live: return ("LIVE", .bayaAccent)
            case let .reconnecting(attempt): return ("Reconnecting (attempt \(attempt))…", Color(red: 0.85, green: 0.47, blue: 0.02))
            case let .error(_, message): return ("Error: \(message)", .bayaError)
            case .stopped: return ("Stopped", .gray)
            default: return ("", .gray)
            }
        }()
        return Group {
            if !label.isEmpty {
                Text(label)
                    .font(.headline)
                    .foregroundColor(color)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
            }
        }
    }

    private var destinationForm: some View {
        VStack(spacing: 8) {
            TextField("Label (e.g. \"YouTube\")", text: Binding(
                get: { viewModel.destination.label }, set: { viewModel.onLabelChange($0) }
            )).textFieldStyle(BayaCashTextFieldStyle())

            TextField("rtmp://a.rtmp.youtube.com/live2", text: Binding(
                get: { viewModel.destination.rtmpUrl }, set: { viewModel.onRtmpURLChange($0) }
            )).textFieldStyle(BayaCashTextFieldStyle())

            TextField("Stream key", text: Binding(
                get: { viewModel.destination.streamKey }, set: { viewModel.onStreamKeyChange($0) }
            )).textFieldStyle(BayaCashTextFieldStyle())

            if let error = viewModel.destination.validationError {
                Text(error).font(.caption).foregroundColor(.bayaError)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

private struct PermissionDeniedContent: View {
    var body: some View {
        VStack(spacing: 8) {
            Spacer()
            Text("Camera & microphone access needed")
                .font(.title3).bold()
                .foregroundColor(.bayaTextPrimary)
            Text("BayaCash needs both to go live. Enable them in your phone's Settings → BayaCash → Camera / Microphone.")
                .font(.body)
                .foregroundColor(.bayaTextSecondary)
                .multilineTextAlignment(.center)
            Spacer()
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
