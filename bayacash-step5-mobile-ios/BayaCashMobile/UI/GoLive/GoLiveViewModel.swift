import Foundation
import Combine

struct DestinationInputState: Equatable {
    var label: String = ""
    var rtmpUrl: String = ""
    var streamKey: String = ""
    var validationError: String?
}

/// Step 4-equivalent: the app's push target defaults to the creator's
/// own relay ingest URL (`GET /api/relay/ingest-url`), fetched once per
/// screen visit. Manual entry becomes the `.unavailable` fallback — e.g.
/// no network on first load — rather than the default path. Mirrors
/// Android's `IngestState`.
enum IngestState: Equatable {
    case loading
    case ready(StreamTarget)
    case unavailable(String)

    static func == (lhs: IngestState, rhs: IngestState) -> Bool {
        switch (lhs, rhs) {
        case (.loading, .loading): return true
        case let (.ready(a), .ready(b)): return a.ingestURL() == b.ingestURL()
        case let (.unavailable(a), .unavailable(b)): return a == b
        default: return false
        }
    }
}

@MainActor
final class GoLiveViewModel: ObservableObject {
    @Published private(set) var destination = DestinationInputState()
    @Published private(set) var streamState: StreamState = .idle
    @Published private(set) var ingestState: IngestState = .loading
    @Published private(set) var overlay = OverlayUIState()

    private let streamController: StreamController
    private let relayRepository: RelayRepository
    private let overlayEventClient: OverlayEventClient
    private let overlayCompositor: OverlayCompositor
    private let username: String
    // Matches the portrait capture resolution HaishinKit's default
    // camera stream targets — see DECISIONS.md's Step 5 note for why
    // this isn't read back from the stream itself yet, same open item
    // Android's DECISIONS.md flags for its own hardcoded resolution.
    private let renderer: OverlayImageRenderer

    private var cancellables = Set<AnyCancellable>()
    private var overlayEventsTask: Task<Void, Never>?
    private var expireTipAlertTask: Task<Void, Never>?

    init(
        streamController: StreamController,
        relayRepository: RelayRepository,
        overlayEventClient: OverlayEventClient,
        overlayCompositor: OverlayCompositor,
        username: String,
        renderer: OverlayImageRenderer = OverlayImageRenderer(widthPx: 1080, heightPx: 1920)
    ) {
        self.streamController = streamController
        self.relayRepository = relayRepository
        self.overlayEventClient = overlayEventClient
        self.overlayCompositor = overlayCompositor
        self.username = username
        self.renderer = renderer

        streamController.statePublisher
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in self?.streamState = state }
            .store(in: &cancellables)

        streamController.attachOverlayCompositor(overlayCompositor)
        loadIngestURL()
        observeOverlayEvents()
        expireTipAlertsPeriodically()
    }

    func onPermissionsResult(granted: Bool) {
        if granted {
            streamController.startPreview()
        }
        // A denial is surfaced by the Go Live screen staying on its
        // permission-explainer UI (it never calls startPreview / renders
        // camera controls without a grant) — no separate state needed
        // here since streamController.state stays .idle either way.
    }

    func onLabelChange(_ value: String) { destination.label = value; destination.validationError = nil }
    func onRtmpURLChange(_ value: String) { destination.rtmpUrl = value; destination.validationError = nil }
    func onStreamKeyChange(_ value: String) { destination.streamKey = value; destination.validationError = nil }

    func retryIngestURL() {
        ingestState = .loading
        loadIngestURL()
    }

    private func loadIngestURL() {
        Task {
            switch await relayRepository.getIngestURL() {
            case let .success(body):
                if body.success, let server = body.server, let streamKey = body.streamKey, let ingestUrl = body.ingestUrl {
                    ingestState = .ready(StreamTarget.relay(server: server, streamKey: streamKey, ingestUrl: ingestUrl))
                } else {
                    ingestState = .unavailable(body.message ?? "Couldn't set up relay streaming — enter a destination manually below.")
                }
            case let .failure(message):
                ingestState = .unavailable(message)
            }
        }
    }

    // GET /tip/:username/events (see Overlay/SSEOverlayEventClient.swift)
    // — one long-lived subscription for the life of this view model,
    // same lifecycle as the stream itself (both torn down in release()).
    private func observeOverlayEvents() {
        overlayEventsTask = Task {
            for await event in overlayEventClient.events(username: username) {
                overlay = OverlayEventReducer.reduce(overlay, event: event, now: Date())
                pushOverlayImage()
            }
        }
    }

    // Tip alerts auto-dismiss after OverlayEventReducer.tipAlertVisibleSeconds
    // with no server-pushed "hide now" event — polling a task tick is
    // simpler and cheap enough (once/second) than a per-alert scheduled
    // task that has to be cancelled/replaced on every overlapping tip.
    private func expireTipAlertsPeriodically() {
        expireTipAlertTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                let cleared = OverlayEventReducer.clearExpiredTipAlert(overlay, now: Date(), visibleFor: OverlayEventReducer.tipAlertVisibleSeconds)
                if cleared != overlay {
                    overlay = cleared
                    pushOverlayImage()
                }
            }
        }
    }

    private func pushOverlayImage() {
        overlayCompositor.updateOverlayImage(renderer.render(overlay))
    }

    func goLive() {
        if case let .ready(target) = ingestState {
            streamController.goLive(target: target)
            return
        }

        // Fallback path — relay ingest URL wasn't available.
        let error = StreamTargetValidator.validate(rtmpUrl: destination.rtmpUrl, streamKey: destination.streamKey)
        if let error {
            destination.validationError = error
            return
        }
        streamController.goLive(target: StreamTarget(
            label: destination.label.isEmpty ? "My stream" : destination.label,
            rtmpUrl: destination.rtmpUrl.trimmingCharacters(in: .whitespaces),
            streamKey: destination.streamKey.trimmingCharacters(in: .whitespaces)
        ))
    }

    func stop() { streamController.stop() }

    func release() {
        overlayEventsTask?.cancel()
        expireTipAlertTask?.cancel()
        streamController.release()
    }
}
