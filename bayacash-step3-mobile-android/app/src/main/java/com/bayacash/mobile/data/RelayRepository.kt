package com.bayacash.mobile.data

// Same shape as AuthRepository's LoginResult: turn Retrofit's
// Response<T>/exception surface into small sealed results the ViewModels
// can switch on without HTTP-status knowledge leaking upward.
sealed class RelayResult<out T> {
    data class Success<T>(val value: T) : RelayResult<T>()
    data class Failure(val message: String) : RelayResult<Nothing>()
}

class RelayRepository(private val api: RelayApi) {

    suspend fun listDestinations(): RelayResult<List<RelayDestination>> =
        safeCall { api.listDestinations() }.map { it.destinations }

    suspend fun addDestination(
        platform: String,
        label: String?,
        rtmpUrl: String,
        streamKey: String,
    ): RelayResult<RelayDestination> =
        safeCall { api.addDestination(AddDestinationRequest(platform, label, rtmpUrl, streamKey)) }
            .flatMapToValueOrFailure { it.destination }

    suspend fun setEnabled(id: String, enabled: Boolean): RelayResult<RelayDestination> =
        safeCall { api.updateDestination(id, PatchDestinationRequest(enabled = enabled)) }
            .flatMapToValueOrFailure { it.destination }

    suspend fun deleteDestination(id: String): RelayResult<Unit> =
        safeCall { api.deleteDestination(id) }.map { }

    // The relay ingest URL a creator streams to instead of a manually
    // typed destination — see routes/relay.js's GET /ingest-url (Step 4
    // addition) and StreamTarget.relay() on the streaming side, which
    // this feeds directly.
    suspend fun getIngestUrl(): RelayResult<IngestUrlResponse> =
        safeCall { api.getIngestUrl() }

    suspend fun startCheckout(successUrl: String, cancelUrl: String): RelayResult<CheckoutResponse> =
        safeCall { api.startCheckout(CheckoutRequest(successUrl, cancelUrl)) }

    suspend fun getSubscriptionStatus(): RelayResult<SubscriptionStatusResponse> =
        safeCall { api.getSubscriptionStatus() }

    suspend fun cancelSubscription(atPeriodEnd: Boolean = true): RelayResult<Unit> =
        safeCall { api.cancelSubscription(CancelSubscriptionRequest(atPeriodEnd)) }.map { }

    // Shared plumbing: run a Retrofit call, map HTTP failure/exception to
    // RelayResult.Failure with the backend's own message when present,
    // never leak the raw exception (same reasoning as AuthRepository).
    private suspend fun <T> safeCall(block: suspend () -> retrofit2.Response<T>): RelayResult<T> {
        return try {
            val response = block()
            val body = response.body()
            if (response.isSuccessful && body != null) {
                RelayResult.Success(body)
            } else {
                RelayResult.Failure(extractMessage(response) ?: genericErrorFor(response.code()))
            }
        } catch (e: Exception) {
            RelayResult.Failure("Couldn't reach BayaCash. Check your connection and try again.")
        }
    }

    // On a non-2xx response Retrofit puts the body in errorBody(), not
    // body() — but every failure path here is JSON matching one of the
    // ApiMessage DTOs, so parse it the same way Gson would have.
    private fun <T> extractMessage(response: retrofit2.Response<T>): String? {
        val raw = response.errorBody()?.string() ?: return (response.body() as? ApiMessage)?.message
        return try {
            com.google.gson.Gson().fromJson(raw, SimpleSuccessResponse::class.java)?.message
        } catch (e: Exception) {
            null
        }
    }

    private fun genericErrorFor(httpCode: Int): String = when (httpCode) {
        401 -> "Please log in again."
        403 -> "You don't have access to this."
        404 -> "Not found."
        409 -> "That's already the case."
        else -> "Something went wrong. Please try again."
    }

    private fun <T, R> RelayResult<T>.map(transform: (T) -> R): RelayResult<R> = when (this) {
        is RelayResult.Success -> RelayResult.Success(transform(value))
        is RelayResult.Failure -> this
    }

    private fun <T, R> RelayResult<T>.flatMapToValueOrFailure(extract: (T) -> R?): RelayResult<R> = when (this) {
        is RelayResult.Success -> {
            val extracted = extract(value)
            if (extracted != null) RelayResult.Success(extracted)
            else RelayResult.Failure("Something went wrong. Please try again.")
        }
        is RelayResult.Failure -> this
    }
}
