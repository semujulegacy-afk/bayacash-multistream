package com.bayacash.mobile.ui.destinations

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Divider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.bayacash.mobile.data.RelayDestination

// Talks to the same POST/GET/PATCH/DELETE /api/relay/destinations
// endpoints Step 1 built — this screen is the "in-app UI to manage relay
// destinations" line item from the Step 4 blueprint checklist. The
// relay server itself (Step 2) fans a single relay ingest stream out to
// every enabled destination listed here.
@Composable
fun DestinationsScreen(viewModel: DestinationsViewModel) {
    val uiState by viewModel.uiState.collectAsState()

    Column(modifier = Modifier.fillMaxSize().padding(16.dp)) {
        Text("Multistream destinations", style = MaterialTheme.typography.titleLarge)
        Text(
            "Everyone you add here gets your stream automatically once you go live — the relay fans out to all enabled destinations.",
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.padding(top = 4.dp, bottom = 16.dp),
        )

        uiState.errorMessage?.let {
            Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(bottom = 8.dp))
        }

        if (uiState.loading) {
            CircularProgressIndicator()
        } else {
            LazyColumn(modifier = Modifier.weight(1f, fill = false)) {
                items(uiState.destinations, key = { it.id }) { destination ->
                    DestinationRow(destination, onToggle = { viewModel.toggleEnabled(destination) }, onDelete = { viewModel.delete(destination) })
                    Divider()
                }
            }
        }

        Divider(modifier = Modifier.padding(vertical = 16.dp))
        AddDestinationForm(viewModel, uiState)
    }
}

@Composable
private fun DestinationRow(destination: RelayDestination, onToggle: () -> Unit, onDelete: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(destination.label?.ifBlank { destination.platform } ?: destination.platform, style = MaterialTheme.typography.bodyLarge)
            Text(
                "${destination.platform} · key •••• ${destination.streamKeyLast4 ?: "----"}",
                style = MaterialTheme.typography.bodySmall,
            )
        }
        Switch(checked = destination.enabled, onCheckedChange = { onToggle() })
        TextButton(onClick = onDelete) { Text("Remove") }
    }
}

@Composable
private fun AddDestinationForm(viewModel: DestinationsViewModel, uiState: DestinationsUiState) {
    val form = uiState.form
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Add a destination", style = MaterialTheme.typography.titleMedium)
        OutlinedTextField(
            value = form.platform,
            onValueChange = viewModel::onPlatformChange,
            label = { Text("Platform (youtube, twitch, facebook, kick, tiktok, custom)") },
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = form.label,
            onValueChange = viewModel::onLabelChange,
            label = { Text("Label (optional)") },
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = form.rtmpUrl,
            onValueChange = viewModel::onRtmpUrlChange,
            label = { Text("RTMP server URL") },
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = form.streamKey,
            onValueChange = viewModel::onStreamKeyChange,
            label = { Text("Stream key") },
            modifier = Modifier.fillMaxWidth(),
        )
        form.validationError?.let {
            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
        Button(onClick = viewModel::addDestination, enabled = !uiState.submitting, modifier = Modifier.fillMaxWidth()) {
            Text(if (uiState.submitting) "Adding…" else "Add destination")
        }
    }
}
