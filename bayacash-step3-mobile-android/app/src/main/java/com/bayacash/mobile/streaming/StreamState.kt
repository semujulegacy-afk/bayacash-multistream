package com.bayacash.mobile.streaming

// Every state the Go Live screen can be in. Modeled explicitly (rather
// than a couple of booleans) because the blueprint calls out
// "connection-quality/error handling (dropped connection, bad key,
// network loss)" as its own checklist item — those need to be
// distinguishable states, not just "is streaming: true/false".
sealed class StreamState {
    object Idle : StreamState()
    object RequestingPermissions : StreamState()
    object PermissionsDenied : StreamState()
    object PreviewReady : StreamState() // camera preview running, not yet pushing
    object Connecting : StreamState()
    data class Live(val startedAtMillis: Long) : StreamState()
    // Distinguishes "we lost the connection and are retrying on our own"
    // from a terminal Error the creator has to act on — a flaky mobile
    // network dropping for a few seconds shouldn't look the same as a
    // bad stream key to the person watching their own Go Live screen.
    data class Reconnecting(val attempt: Int) : StreamState()
    data class Error(val reason: StreamError, val message: String) : StreamState()
    object Stopped : StreamState()
}

enum class StreamError {
    INVALID_TARGET,        // failed local validation before ever connecting
    AUTH_REJECTED,          // server rejected the stream key / not authorized
    CONNECTION_LOST,        // dropped mid-stream, retries exhausted
    NETWORK_UNAVAILABLE,    // no usable network at all
    CAMERA_OR_MIC_FAILURE,  // capture pipeline itself failed
    UNKNOWN,
}
