package com.bayacash.mobile

import android.app.Application
import com.bayacash.mobile.data.AuthRepository
import com.bayacash.mobile.data.NetworkModule
import com.bayacash.mobile.data.RelayRepository
import com.bayacash.mobile.data.TokenStore
import com.bayacash.mobile.overlay.OverlayEventClient
import com.bayacash.mobile.overlay.SseOverlayEventClient

// Manual DI on purpose — Step 3's DECISIONS.md flagged revisiting this
// once Step 4 added a real dependency graph. It has (RelayRepository,
// the overlay SSE client) but the screen count is still small enough
// (five, now) that Hilt's boilerplate still doesn't clearly pay for
// itself yet — kept as plain Application-held singletons, same pattern,
// just more of them. Revisit again once Step 5/6/7 add real platform
// variance (iOS obviously doesn't share this, but a shared
// KMP-style repository layer might be worth it once desktop's Step 7
// needs the same relay/subscription calls this file already wires up).
class BayaCashApp : Application() {
    lateinit var tokenStore: TokenStore
        private set
    lateinit var authRepository: AuthRepository
        private set
    lateinit var relayRepository: RelayRepository
        private set
    lateinit var overlayEventClient: OverlayEventClient
        private set

    override fun onCreate() {
        super.onCreate()
        tokenStore = TokenStore(this)
        authRepository = AuthRepository(NetworkModule.createAuthApi(), tokenStore)
        relayRepository = RelayRepository(NetworkModule.createRelayApi(tokenStore))
        overlayEventClient = SseOverlayEventClient()
    }
}
