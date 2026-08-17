package com.bayacash.mobile.ui.components

import android.Manifest
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue

/**
 * Requests CAMERA + RECORD_AUDIO up front (both required — this app has
 * no audio-only or camera-only mode) and reports the result once via
 * [onResult]. Composed once at the top of the Go Live flow, per the
 * blueprint's "Camera + mic permission flow" checklist item.
 */
@Composable
fun CameraMicPermissionGate(onResult: (granted: Boolean) -> Unit) {
    var requested by remember { mutableStateOf(false) }

    val launcher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { results ->
        val granted = results[Manifest.permission.CAMERA] == true &&
            results[Manifest.permission.RECORD_AUDIO] == true
        onResult(granted)
    }

    LaunchedEffect(Unit) {
        if (!requested) {
            requested = true
            launcher.launch(arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO))
        }
    }
}
