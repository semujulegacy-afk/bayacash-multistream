package com.bayacash.mobile.ui.destinations

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.bayacash.mobile.data.RelayDestination
import com.bayacash.mobile.data.RelayRepository
import com.bayacash.mobile.data.RelayResult
import com.bayacash.mobile.streaming.StreamTargetValidator
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

data class AddDestinationFormState(
    val platform: String = "",
    val label: String = "",
    val rtmpUrl: String = "",
    val streamKey: String = "",
    val validationError: String? = null,
)

data class DestinationsUiState(
    val loading: Boolean = true,
    val destinations: List<RelayDestination> = emptyList(),
    val form: AddDestinationFormState = AddDestinationFormState(),
    val errorMessage: String? = null,
    val submitting: Boolean = false,
)

class DestinationsViewModel(private val relayRepository: RelayRepository) : ViewModel() {

    private val _uiState = MutableStateFlow(DestinationsUiState())
    val uiState: StateFlow<DestinationsUiState> = _uiState.asStateFlow()

    init {
        refresh()
    }

    fun refresh() {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(loading = true, errorMessage = null)
            when (val result = relayRepository.listDestinations()) {
                is RelayResult.Success -> _uiState.value = _uiState.value.copy(loading = false, destinations = result.value)
                is RelayResult.Failure -> _uiState.value = _uiState.value.copy(loading = false, errorMessage = result.message)
            }
        }
    }

    fun onPlatformChange(value: String) = updateForm { it.copy(platform = value, validationError = null) }
    fun onLabelChange(value: String) = updateForm { it.copy(label = value, validationError = null) }
    fun onRtmpUrlChange(value: String) = updateForm { it.copy(rtmpUrl = value, validationError = null) }
    fun onStreamKeyChange(value: String) = updateForm { it.copy(streamKey = value, validationError = null) }

    private fun updateForm(transform: (AddDestinationFormState) -> AddDestinationFormState) {
        _uiState.value = _uiState.value.copy(form = transform(_uiState.value.form))
    }

    fun addDestination() {
        val form = _uiState.value.form
        if (form.platform.isBlank()) {
            updateForm { it.copy(validationError = "Choose a platform (e.g. youtube, twitch, custom).") }
            return
        }
        // Reuses the same URL/key sanity checks Step 3's manual-entry
        // form used — same failure modes apply here (missing scheme,
        // pasted-key-into-URL-field, etc.).
        val error = StreamTargetValidator.validate(form.rtmpUrl, form.streamKey)
        if (error != null) {
            updateForm { it.copy(validationError = error) }
            return
        }

        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(submitting = true)
            val result = relayRepository.addDestination(
                platform = form.platform.trim().lowercase(),
                label = form.label.trim().ifBlank { null },
                rtmpUrl = form.rtmpUrl.trim(),
                streamKey = form.streamKey.trim(),
            )
            when (result) {
                is RelayResult.Success -> _uiState.value = _uiState.value.copy(
                    submitting = false,
                    form = AddDestinationFormState(),
                    destinations = _uiState.value.destinations + result.value,
                )
                is RelayResult.Failure -> _uiState.value = _uiState.value.copy(
                    submitting = false,
                    form = form.copy(validationError = result.message),
                )
            }
        }
    }

    fun toggleEnabled(destination: RelayDestination) {
        viewModelScope.launch {
            when (val result = relayRepository.setEnabled(destination.id, !destination.enabled)) {
                is RelayResult.Success -> _uiState.value = _uiState.value.copy(
                    destinations = _uiState.value.destinations.map { if (it.id == destination.id) result.value else it },
                )
                is RelayResult.Failure -> _uiState.value = _uiState.value.copy(errorMessage = result.message)
            }
        }
    }

    fun delete(destination: RelayDestination) {
        viewModelScope.launch {
            when (val result = relayRepository.deleteDestination(destination.id)) {
                is RelayResult.Success -> _uiState.value = _uiState.value.copy(
                    destinations = _uiState.value.destinations.filterNot { it.id == destination.id },
                )
                is RelayResult.Failure -> _uiState.value = _uiState.value.copy(errorMessage = result.message)
            }
        }
    }
}
