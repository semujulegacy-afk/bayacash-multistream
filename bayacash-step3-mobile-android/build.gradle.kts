// Root build file — plugin versions declared here, applied per-module.
// Kept intentionally boring: no custom build logic, no convention plugins.
// This is a one-module app for the Step 3 MVP; revisit if Step 4's
// overlay-compositing work needs a second module (e.g. an isolated
// GPU-compositing library module) later.
//
// FIX #1 (found via CI, see .github/workflows/android.yml's first real
// run): `org.jetbrains.kotlin.plugin.compose` is the K2 Compose-compiler
// Gradle plugin — it only exists starting Kotlin 2.0.0 and doesn't
// resolve at all against Kotlin 1.9.x, which is what this file
// originally pinned. Bumped to 2.0.21 (the last 2.0.x patch release).
//
// FIX #2 (found via CI, a later run): AGP 8.5.2 /
// compileSdk 34 are too old for what StreamPack 3.2.0 pulls in
// transitively (androidx.core 1.17.0 and friends resolve to versions
// requiring AGP 8.9.1+ / compileSdk 36 — see the 39-issue AAR metadata
// failure on `:app:checkDebugAarMetadata`). Bumped AGP to 8.9.1, the
// minimum the error log itself names — deliberately not AGP 9.0 (Jan
// 2026), which requires a separate built-in-Kotlin-support migration
// unrelated to this fix. Kotlin stays at 2.0.21: since this project
// already uses the Compose Compiler Gradle plugin (not the legacy
// composeOptions.kotlinCompilerExtensionVersion), Kotlin 2.0+ is
// compatible with any Compose BOM version, so no Kotlin bump is needed
// here — see app/build.gradle.kts for the matching compileSdk/BOM bump.
plugins {
    id("com.android.application") version "8.9.1" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.0.21" apply false
}
