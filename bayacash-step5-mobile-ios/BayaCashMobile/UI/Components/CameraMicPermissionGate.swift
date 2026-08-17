import SwiftUI
import AVFoundation

/// Requests camera + microphone up front (both required — this app has
/// no audio-only or camera-only mode) and reports the result once via
/// `onResult`. Composed once at the top of the Go Live flow, per the
/// blueprint's "Camera + mic permission flow" checklist item — same role
/// as Android's `CameraMicPermissionGate` in `PermissionGate.kt`.
///
/// A SwiftUI `View` rather than a plain function so it can drive
/// `.task {}` the same way Android's version drives `LaunchedEffect`,
/// while rendering nothing itself — the Go Live screen conditionally
/// shows this only until the first result comes back (see
/// `GoLiveView`'s `.permissionsDenied`/`.requestingPermissions` cases).
struct CameraMicPermissionGate: View {
    let onResult: (_ granted: Bool) -> Void

    var body: some View {
        Color.clear
            .task {
                let cameraGranted = await requestAccess(for: .video)
                let micGranted = await requestAccess(for: .audio)
                onResult(cameraGranted && micGranted)
            }
    }

    private func requestAccess(for mediaType: AVMediaType) async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: mediaType) {
        case .authorized:
            return true
        case .notDetermined:
            return await AVCaptureDevice.requestAccess(for: mediaType)
        case .denied, .restricted:
            return false
        @unknown default:
            return false
        }
    }
}
