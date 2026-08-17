package com.bayacash.mobile.ui.subscription

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.net.toUri

// Calls the same POST /api/relay/subscription/checkout,
// GET /api/relay/subscription, POST /api/relay/subscription/cancel
// endpoints Step 1 built for the $17/mo tier — "in-app multistream
// subscription flow" from the Step 4 blueprint checklist. Checkout
// itself happens in a Custom Tab (real Stripe-hosted page), not
// re-implemented in-app — same approach Stripe recommends for mobile
// apps that don't use Stripe's native SDK.
@Composable
fun SubscriptionScreen(viewModel: SubscriptionViewModel) {
    val uiState by viewModel.uiState.collectAsState()
    val context = LocalContext.current

    LaunchedEffect(uiState.checkoutUrl) {
        val url = uiState.checkoutUrl ?: return@LaunchedEffect
        CustomTabsIntent.Builder().build().launchUrl(context, url.toUri())
        viewModel.onCheckoutLaunched()
    }

    Column(modifier = Modifier.fillMaxSize().padding(16.dp)) {
        Text("Multistream", style = MaterialTheme.typography.titleLarge)
        Text(
            "\$17/month — push to every destination you've added at once instead of just one.",
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.padding(top = 4.dp, bottom = 16.dp),
        )

        uiState.errorMessage?.let {
            Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(bottom = 8.dp))
        }

        when (val status = uiState.status) {
            SubscriptionStatusUi.Loading -> CircularProgressIndicator()
            SubscriptionStatusUi.None -> {
                Text("Not subscribed yet.", style = MaterialTheme.typography.bodyMedium)
                Button(onClick = viewModel::startCheckout, enabled = !uiState.busy, modifier = Modifier.fillMaxWidth().padding(top = 12.dp)) {
                    Text(if (uiState.busy) "Starting checkout…" else "Subscribe — \$17/mo")
                }
            }
            is SubscriptionStatusUi.Active -> {
                Text(
                    if (status.cancelAtPeriodEnd) {
                        "Active — won't renew after ${status.currentPeriodEnd ?: "the current period"}."
                    } else {
                        "Active — renews ${status.currentPeriodEnd ?: "automatically each month"}."
                    },
                    style = MaterialTheme.typography.bodyMedium,
                )
                if (!status.cancelAtPeriodEnd) {
                    OutlinedButton(onClick = { viewModel.cancel(atPeriodEnd = true) }, enabled = !uiState.busy, modifier = Modifier.fillMaxWidth().padding(top = 12.dp)) {
                        Text("Cancel subscription")
                    }
                }
            }
            is SubscriptionStatusUi.PastDue -> {
                Text("Payment failed — update your payment method to keep multistreaming.", color = MaterialTheme.colorScheme.error)
                Button(onClick = viewModel::startCheckout, enabled = !uiState.busy, modifier = Modifier.fillMaxWidth().padding(top = 12.dp)) {
                    Text("Fix payment")
                }
            }
            SubscriptionStatusUi.Cancelled -> {
                Text("Cancelled.", style = MaterialTheme.typography.bodyMedium)
                Button(onClick = viewModel::startCheckout, enabled = !uiState.busy, modifier = Modifier.fillMaxWidth().padding(top = 12.dp)) {
                    Text("Resubscribe — \$17/mo")
                }
            }
        }
    }
}
