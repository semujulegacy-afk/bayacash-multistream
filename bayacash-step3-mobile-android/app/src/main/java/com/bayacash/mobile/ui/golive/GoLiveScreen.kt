package com.bayacash.mobile.ui.golive

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.bayacash.mobile.streaming.StreamState
import com.bayacash.mobile.ui.components.CameraMicPermissionGate

@Composable
fun GoLiveScreen(
    viewModel: GoLiveViewModel,
    username: String,
    onManageDestinations: () -> Unit = {},
    onManageSubscription: () -> Unit = {},
) {
    var permissionsGranted by remember { mutableStateOf<Boolean?>(null) }
    val uiState by viewModel.uiState.collectAsState()

    if (permissionsGranted == null) {
        CameraMicPermissionGate { granted ->
            permissionsGranted = granted
            viewModel.onPermissionsResult(granted)
        }
        return
    }

    if (permissionsGranted == false) {
        PermissionDeniedContent()
        return
    }

    Column(modifier = Modifier.fillMaxSize()) {
        // Camera preview surface. StreamPack's compose module
        // (streampack-compose) provides a composable preview surface
        // (see the StreamPack README's Compose section) — wiring the
        // real `CameraPreview`-equivalent composable here is a small,
        // isolated follow-up once this is opened in Android Studio
        // against the actual library; a placeholder keeps this screen's
        // layout and state wiring complete and reviewable independent of
        // that. See StreamPackRtmpController.kt's header note.
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .background(Color.Black),
            contentAlignment = Alignment.Center,
        ) {
            Text("Camera preview", color = Color.White.copy(alpha = 0.6f))
        }

        StatusBar(uiState.streamState)

        Column(modifier = Modifier.padding(16.dp)) {
            when (uiState.streamState) {
                is StreamState.Live, is StreamState.Connecting, is StreamState.Reconnecting -> {
                    OutlinedButton(
                        onClick = viewModel::stop,
                        modifier = Modifier.fillMaxWidth(),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                    ) {
                        Text("Stop stream")
                    }
                }
                else -> {
                    IngestStatusRow(uiState.ingestState, viewModel::retryIngestUrl)
                    if (uiState.ingestState is IngestState.Unavailable) {
                        DestinationForm(viewModel, uiState)
                    }
                    Button(
                        onClick = viewModel::goLive,
                        modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                    ) {
                        Text("Go Live")
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedButton(onClick = onManageDestinations, modifier = Modifier.weight(1f)) {
                            Text("Destinations")
                        }
                        OutlinedButton(onClick = onManageSubscription, modifier = Modifier.weight(1f)) {
                            Text("Multistream plan")
                        }
                    }
                }
            }
        }
    }
}

// Step 4: the phone always pushes to the relay now (see
// GoLiveViewModel.IngestState) — this row tells the creator that's what's
// about to happen, or explains why they're seeing the manual-entry
// fallback instead of hiding the reason.
@Composable
private fun IngestStatusRow(ingestState: IngestState, onRetry: () -> Unit) {
    when (ingestState) {
        is IngestState.Loading -> Text(
            "Setting up your relay stream…",
            style = MaterialTheme.typography.bodySmall,
            color = Color.Gray,
            modifier = Modifier.padding(bottom = 8.dp),
        )
        is IngestState.Ready -> Text(
            "Streaming to your BayaCash Relay — configure where it fans out under Destinations.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.primary,
            modifier = Modifier.padding(bottom = 8.dp),
        )
        is IngestState.Unavailable -> Column(modifier = Modifier.padding(bottom = 8.dp)) {
            Text(ingestState.message, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            OutlinedButton(onClick = onRetry, modifier = Modifier.padding(top = 4.dp)) {
                Text("Retry relay setup")
            }
        }
    }
}

@Composable
private fun StatusBar(state: StreamState) {
    val (label, color) = when (state) {
        is StreamState.Idle, StreamState.PreviewReady -> "Ready" to Color.Gray
        StreamState.Connecting -> "Connecting…" to MaterialTheme.colorScheme.secondary
        is StreamState.Live -> "LIVE" to MaterialTheme.colorScheme.primary
        is StreamState.Reconnecting -> "Reconnecting (attempt ${state.attempt})…" to Color(0xFFD97706)
        is StreamState.Error -> "Error: ${state.message}" to MaterialTheme.colorScheme.error
        StreamState.Stopped -> "Stopped" to Color.Gray
        else -> "" to Color.Gray
    }
    if (label.isNotEmpty()) {
        Box(modifier = Modifier.fillMaxWidth().padding(PaddingValues(horizontal = 16.dp, vertical = 8.dp))) {
            Text(label, color = color, style = MaterialTheme.typography.labelLarge)
        }
    }
}

@Composable
private fun DestinationForm(viewModel: GoLiveViewModel, uiState: GoLiveUiState) {
    val d = uiState.destination
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = d.label,
            onValueChange = viewModel::onLabelChange,
            label = { Text("Label (e.g. \"YouTube\")") },
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = d.rtmpUrl,
            onValueChange = viewModel::onRtmpUrlChange,
            label = { Text("RTMP server URL") },
            placeholder = { Text("rtmp://a.rtmp.youtube.com/live2") },
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = d.streamKey,
            onValueChange = viewModel::onStreamKeyChange,
            label = { Text("Stream key") },
            modifier = Modifier.fillMaxWidth(),
        )
        d.validationError?.let {
            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
private fun PermissionDeniedContent() {
    Column(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("Camera & microphone access needed", style = MaterialTheme.typography.titleMedium)
        Text(
            "BayaCash needs both to go live. Enable them in your phone's Settings → Apps → BayaCash → Permissions.",
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.padding(top = 8.dp),
        )
    }
}
