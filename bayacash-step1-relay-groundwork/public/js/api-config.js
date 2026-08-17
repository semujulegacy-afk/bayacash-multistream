// public/js/api-config.js
//
// Single source of truth for the API base URL, shared by every fan-facing
// and creator-facing page. This exists because of one hard constraint:
//
//   On the WEBSITE, pages are served from the same origin as the API
//   (window.location.origin works fine — see login.html, dashboard.html,
//   discover.html, checkout.html, subscribe.html today).
//
//   Inside the Capacitor-wrapped iOS/Android app, the page is NOT served
//   from your Railway domain — it's loaded from a local webview origin
//   (capacitor://localhost on iOS, https://localhost on Android). If a
//   page still does `const API = window.location.origin`, every fetch()
//   silently points at the phone itself and fails.
//
// Fix: detect whether we're running inside the native shell and hardcode
// the real API origin in that one case. Every page should now do:
//
//   <script src="/js/api-config.js"></script>
//   <script> const API = window.BAYACASH_API_BASE; ... </script>
//
// instead of declaring its own `const API = window.location.origin`.
//
// ACTION NEEDED: replace PRODUCTION_API_BASE below with your real deployed
// origin (e.g. 'https://bayacash.up.railway.app' or your custom domain)
// before shipping the native build. Leaving it blank will make the app
// build work fine in a browser (falls through to same-origin) but fail
// inside the actual iOS/Android shell.
(function () {
  var PRODUCTION_API_BASE = ''; // <-- put your production origin here, e.g. 'https://api.bayacash.com'

  var isNative =
    !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) ||
    window.location.protocol === 'capacitor:' ||
    (window.location.hostname === 'localhost' && !!window.Capacitor);

  if (isNative) {
    if (!PRODUCTION_API_BASE) {
      console.error(
        '[api-config] Running inside the native app shell but PRODUCTION_API_BASE is empty in ' +
        'public/js/api-config.js — API calls will fail. Set it to your deployed backend origin.'
      );
    }
    window.BAYACASH_API_BASE = PRODUCTION_API_BASE;
  } else {
    // Regular browser (website or PWA installed to home screen) — same
    // origin as before, unchanged behavior for every existing page.
    window.BAYACASH_API_BASE = window.location.origin;
  }
})();
