plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// See DECISIONS.md for the minSdk reasoning (target markets skew toward
// budget/older Android devices — UG/KE/NG per the blueprint).
android {
    namespace = "com.bayacash.mobile"
    // Bumped from 34 — StreamPack 3.2.0's transitive AndroidX deps
    // (androidx.core 1.17.0 etc.) require compileSdk 36+. See
    // root build.gradle.kts's AGP note; minSdk/targetSdk untouched.
    compileSdk = 36

    defaultConfig {
        applicationId = "com.bayacash.mobile"
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0-step3-mvp"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        // Overridable per build (local.properties / CI env) so a debug
        // build can point at a local backend without editing source.
        buildConfigField(
            "String", "BACKEND_BASE_URL",
            "\"${project.findProperty("BACKEND_BASE_URL") ?: "https://api.bayacash.app"}\""
        )
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        // StreamPack's RTMP extension bundles native SSL libs; if a future
        // step adds the SRT extension too, both ship libssl.so/libcrypto.so
        // and need this to resolve the conflict (see StreamPack's own
        // README packaging note). Harmless to set now even with RTMP-only.
        resources {
            pickFirsts += "**/*.so"
        }
    }
}

dependencies {
    // ── AndroidX / Compose ───────────────────────────────────────────────
    // Versions below bumped alongside compileSdk/AGP (see build.gradle.kts
    // notes) to match what StreamPack 3.2.0 was actually pulling in
    // transitively — core-ktx, lifecycle, and activity-compose sit
    // outside the Compose BOM's coverage so they're pinned explicitly
    // rather than left to resolve to whatever a transitive dep demands.
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.4")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.4")
    implementation("androidx.activity:activity-compose:1.10.1")
    // Compose BOM 2025.12.00 = Compose UI 1.10.x + Material3 1.4.0 —
    // matches the exact versions the AAR metadata error reported were
    // being pulled in transitively, per Google's official BOM mapping.
    implementation(platform("androidx.compose:compose-bom:2025.12.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.navigation:navigation-compose:2.7.7")
    debugImplementation("androidx.compose.ui:ui-tooling")
    // Step 4 — launches Stripe Checkout (multistream subscription) in a
    // Custom Tab rather than an in-app WebView or the native Stripe SDK;
    // see ui/subscription/SubscriptionScreen.kt.
    implementation("androidx.browser:browser:1.8.0")

    // ── Networking (creator login → Step 1 backend's JWT auth) ───────────
    implementation("com.squareup.retrofit2:retrofit:2.11.0")
    implementation("com.squareup.retrofit2:converter-gson:2.11.0")
    implementation("com.squareup.okhttp3:logging-interceptor:4.12.0")

    // ── Encrypted local token storage ─────────────────────────────────────
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    // ── StreamPack — camera/mic capture, hardware encode, RTMP push ──────
    // See DECISIONS.md for the version pin reasoning. `streampack-rtmp`
    // gives dynamic RTMP endpoint support (URL scheme-inferred); no SRT
    // extension in this MVP — RTMP is what every fan-out destination in
    // the blueprint (YouTube/Twitch/Facebook/Kick/TikTok/custom) expects.
    implementation("io.github.thibaultbee.streampack:streampack-core:3.2.0")
    implementation("io.github.thibaultbee.streampack:streampack-compose:3.2.0")
    implementation("io.github.thibaultbee.streampack:streampack-services:3.2.0")
    implementation("io.github.thibaultbee.streampack:streampack-rtmp:3.2.0")

    // ── Tests ───────────────────────────────────────────────────────────
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.8.1")
    testImplementation("io.mockk:mockk:1.13.11")
    testImplementation("app.cash.turbine:turbine:1.1.0")
    androidTestImplementation(platform("androidx.compose:compose-bom:2025.12.00"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
}
