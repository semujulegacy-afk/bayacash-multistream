package com.bayacash.mobile.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable

private val DarkColors = darkColorScheme(
    primary = BayaGreen,
    secondary = BayaGreenDark,
    error = BayaRed,
    background = BayaSurfaceDark,
)

private val LightColors = lightColorScheme(
    primary = BayaGreen,
    secondary = BayaGreenDark,
    error = BayaRed,
)

@Composable
fun BayaCashTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    // A Go Live / camera-preview screen is almost always used dark in
    // practice (better preview contrast, less glare) — but don't force it
    // globally; the login screen benefits from following system theme.
    MaterialTheme(
        colorScheme = if (darkTheme) DarkColors else LightColors,
        content = content,
    )
}
