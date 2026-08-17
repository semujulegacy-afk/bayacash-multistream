package com.bayacash.mobile.data

import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.Path

// Everything here requires a creator JWT — attached by AuthInterceptor
// (see NetworkModule.createRelayApi()), not passed as a parameter on each
// call, so this interface stays a 1:1 mirror of routes/relay.js's shapes
// without Authorization-header plumbing cluttering every method.
interface RelayApi {

    @POST("/api/relay/destinations")
    suspend fun addDestination(@Body request: AddDestinationRequest): Response<DestinationResponse>

    @GET("/api/relay/destinations")
    suspend fun listDestinations(): Response<DestinationListResponse>

    @PATCH("/api/relay/destinations/{id}")
    suspend fun updateDestination(
        @Path("id") id: String,
        @Body request: PatchDestinationRequest,
    ): Response<DestinationResponse>

    @DELETE("/api/relay/destinations/{id}")
    suspend fun deleteDestination(@Path("id") id: String): Response<SimpleSuccessResponse>

    @GET("/api/relay/ingest-url")
    suspend fun getIngestUrl(): Response<IngestUrlResponse>

    @POST("/api/relay/subscription/checkout")
    suspend fun startCheckout(@Body request: CheckoutRequest): Response<CheckoutResponse>

    @GET("/api/relay/subscription")
    suspend fun getSubscriptionStatus(): Response<SubscriptionStatusResponse>

    @POST("/api/relay/subscription/cancel")
    suspend fun cancelSubscription(@Body request: CancelSubscriptionRequest): Response<SimpleSuccessResponse>
}
