package com.bayacash.mobile.data

import com.bayacash.mobile.BuildConfig
import okhttp3.OkHttpClient
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.util.concurrent.TimeUnit

object NetworkModule {

    // BACKEND_BASE_URL is a BuildConfig field (app/build.gradle.kts) so a
    // debug build can point at a local backend via
    // `-PBACKEND_BASE_URL=http://10.0.2.2:5000` without touching source.
    fun createAuthApi(): AuthApi {
        val logging = HttpLoggingInterceptor().apply {
            // BASIC even in debug — this logs the login request, and while
            // the password itself isn't in query params or headers here,
            // there's no reason to risk BODY-level logging of an auth
            // endpoint landing in a shared device's logcat.
            level = if (BuildConfig.DEBUG) HttpLoggingInterceptor.Level.BASIC else HttpLoggingInterceptor.Level.NONE
        }

        val client = OkHttpClient.Builder()
            .addInterceptor(logging)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .build()

        return Retrofit.Builder()
            .baseUrl(BuildConfig.BACKEND_BASE_URL)
            .client(client)
            .addConverterFactory(GsonConverterFactory.create())
            .build()
            .create(AuthApi::class.java)
    }

    // Step 4 addition — same backend, same base URL, but every call needs
    // the creator's JWT attached (AuthInterceptor), which login itself
    // never did. Kept as a second client/Retrofit instance rather than
    // retrofitting AuthApi's client with the interceptor, so a stray bug
    // in AuthInterceptor can never affect the login flow it doesn't apply to.
    fun createRelayApi(tokenStore: TokenStore): RelayApi {
        val logging = HttpLoggingInterceptor().apply {
            level = if (BuildConfig.DEBUG) HttpLoggingInterceptor.Level.BASIC else HttpLoggingInterceptor.Level.NONE
        }

        val client = OkHttpClient.Builder()
            .addInterceptor(AuthInterceptor(tokenStore))
            .addInterceptor(logging)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .build()

        return Retrofit.Builder()
            .baseUrl(BuildConfig.BACKEND_BASE_URL)
            .client(client)
            .addConverterFactory(GsonConverterFactory.create())
            .build()
            .create(RelayApi::class.java)
    }
}
