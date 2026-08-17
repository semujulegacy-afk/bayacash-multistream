package com.bayacash.mobile.navigation

import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import com.bayacash.mobile.BayaCashApp
import com.bayacash.mobile.overlay.GlOverlayCompositor
import com.bayacash.mobile.streaming.StreamPackRtmpController
import com.bayacash.mobile.ui.destinations.DestinationsScreen
import com.bayacash.mobile.ui.destinations.DestinationsViewModel
import com.bayacash.mobile.ui.golive.GoLiveScreen
import com.bayacash.mobile.ui.golive.GoLiveViewModel
import com.bayacash.mobile.ui.login.LoginScreen
import com.bayacash.mobile.ui.login.LoginViewModel
import com.bayacash.mobile.ui.subscription.SubscriptionScreen
import com.bayacash.mobile.ui.subscription.SubscriptionViewModel

private object Routes {
    const val LOGIN = "login"
    const val GO_LIVE = "go_live/{username}"
    const val DESTINATIONS = "destinations"
    const val SUBSCRIPTION = "subscription"
    fun goLive(username: String) = "go_live/$username"
}

@Composable
fun BayaCashNavHost() {
    val navController = rememberNavController()
    val context = LocalContext.current
    val app = context.applicationContext as BayaCashApp

    val startDestination = if (app.authRepository.isLoggedIn()) {
        Routes.goLive(app.authRepository.currentUsername() ?: "")
    } else {
        Routes.LOGIN
    }

    NavHost(navController = navController, startDestination = startDestination) {
        composable(Routes.LOGIN) {
            val viewModel = viewModel { LoginViewModel(app.authRepository) }
            LoginScreen(
                viewModel = viewModel,
                onLoggedIn = { username ->
                    navController.navigateToGoLive(username)
                },
            )
        }
        composable(Routes.GO_LIVE) { backStackEntry ->
            val username = backStackEntry.arguments?.getString("username").orEmpty()
            val viewModel = viewModel {
                GoLiveViewModel(
                    streamController = StreamPackRtmpController(context.applicationContext),
                    relayRepository = app.relayRepository,
                    overlayEventClient = app.overlayEventClient,
                    // A fresh compositor per Go Live screen instance —
                    // it's torn down in GoLiveViewModel.onCleared() (see
                    // that class's release() call on GlOverlayCompositor)
                    // rather than held app-wide, since it holds an
                    // EGL-context-owning background thread that should
                    // only exist while this screen is actually in use.
                    overlayCompositor = GlOverlayCompositor(),
                    username = username,
                )
            }
            GoLiveScreen(
                viewModel = viewModel,
                username = username,
                onManageDestinations = { navController.navigate(Routes.DESTINATIONS) },
                onManageSubscription = { navController.navigate(Routes.SUBSCRIPTION) },
            )
        }
        composable(Routes.DESTINATIONS) {
            val viewModel = viewModel { DestinationsViewModel(app.relayRepository) }
            DestinationsScreen(viewModel = viewModel)
        }
        composable(Routes.SUBSCRIPTION) {
            val viewModel = viewModel { SubscriptionViewModel(app.relayRepository) }
            SubscriptionScreen(viewModel = viewModel)
        }
    }
}

private fun NavHostController.navigateToGoLive(username: String) {
    navigate(Routes.goLive(username)) {
        popUpTo(Routes.LOGIN) { inclusive = true }
    }
}
