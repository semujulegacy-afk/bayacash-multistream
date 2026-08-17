import Foundation

/// Every state the Go Live screen can be in. Modeled explicitly (rather
/// than a couple of Bools) for the same reason as Android's
/// `StreamState.kt`: the blueprint calls out "connection-quality/error
/// handling" as its own item — those need to be distinguishable states,
/// not just "is streaming: true/false".
enum StreamState: Equatable {
    case idle
    case requestingPermissions
    case permissionsDenied
    case previewReady // camera preview running, not yet pushing
    case connecting
    case live(startedAt: Date)
    // Distinguishes "we lost the connection and are retrying on our own"
    // from a terminal .error the creator has to act on — a flaky mobile
    // network dropping for a few seconds shouldn't look the same as a
    // bad stream key to the person watching their own Go Live screen.
    case reconnecting(attempt: Int)
    case error(reason: StreamError, message: String)
    case stopped
}

enum StreamError {
    case invalidTarget       // failed local validation before ever connecting
    case authRejected        // server rejected the stream key / not authorized
    case connectionLost      // dropped mid-stream, retries exhausted
    case networkUnavailable  // no usable network at all
    case cameraOrMicFailure  // capture pipeline itself failed
    case unknown
}
