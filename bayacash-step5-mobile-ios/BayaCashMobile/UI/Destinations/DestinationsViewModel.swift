import Foundation

struct AddDestinationFormState: Equatable {
    var platform: String = ""
    var label: String = ""
    var rtmpUrl: String = ""
    var streamKey: String = ""
    var validationError: String?
}

@MainActor
final class DestinationsViewModel: ObservableObject {
    @Published private(set) var loading = true
    @Published private(set) var destinations: [RelayDestination] = []
    @Published private(set) var form = AddDestinationFormState()
    @Published private(set) var errorMessage: String?
    @Published private(set) var submitting = false

    private let relayRepository: RelayRepository

    init(relayRepository: RelayRepository) {
        self.relayRepository = relayRepository
        refresh()
    }

    func refresh() {
        Task {
            loading = true
            errorMessage = nil
            switch await relayRepository.listDestinations() {
            case let .success(list):
                loading = false
                destinations = list
            case let .failure(message):
                loading = false
                errorMessage = message
            }
        }
    }

    func onPlatformChange(_ value: String) { form.platform = value; form.validationError = nil }
    func onLabelChange(_ value: String) { form.label = value; form.validationError = nil }
    func onRtmpURLChange(_ value: String) { form.rtmpUrl = value; form.validationError = nil }
    func onStreamKeyChange(_ value: String) { form.streamKey = value; form.validationError = nil }

    func addDestination() {
        guard !form.platform.trimmingCharacters(in: .whitespaces).isEmpty else {
            form.validationError = "Choose a platform (e.g. youtube, twitch, custom)."
            return
        }
        // Reuses the same URL/key sanity checks the Go Live manual-entry
        // form uses — same failure modes apply here (missing scheme,
        // pasted-key-into-URL-field, etc.).
        if let error = StreamTargetValidator.validate(rtmpUrl: form.rtmpUrl, streamKey: form.streamKey) {
            form.validationError = error
            return
        }

        Task {
            submitting = true
            let result = await relayRepository.addDestination(
                platform: form.platform.trimmingCharacters(in: .whitespaces).lowercased(),
                label: form.label.trimmingCharacters(in: .whitespaces).isEmpty ? nil : form.label.trimmingCharacters(in: .whitespaces),
                rtmpUrl: form.rtmpUrl.trimmingCharacters(in: .whitespaces),
                streamKey: form.streamKey.trimmingCharacters(in: .whitespaces)
            )
            submitting = false
            switch result {
            case let .success(destination):
                form = AddDestinationFormState()
                destinations.append(destination)
            case let .failure(message):
                form.validationError = message
            }
        }
    }

    func toggleEnabled(_ destination: RelayDestination) {
        Task {
            switch await relayRepository.setEnabled(id: destination.id, enabled: !destination.enabled) {
            case let .success(updated):
                if let index = destinations.firstIndex(where: { $0.id == destination.id }) {
                    destinations[index] = updated
                }
            case let .failure(message):
                errorMessage = message
            }
        }
    }

    func delete(_ destination: RelayDestination) {
        Task {
            switch await relayRepository.deleteDestination(id: destination.id) {
            case .success:
                destinations.removeAll { $0.id == destination.id }
            case let .failure(message):
                errorMessage = message
            }
        }
    }
}
