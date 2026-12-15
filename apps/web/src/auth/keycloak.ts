import Keycloak from 'keycloak-js';
import { setAuthToken } from '../api/client.js';

/**
 * ADR-011 — SPA OIDC session (Keycloak, authorization-code + PKCE S256).
 *
 * The SPA is a PUBLIC client: no secret, PKCE protects the code exchange.
 * keycloak-js holds the tokens in memory; the API client consumes them via
 * the Authorization header, and the API verifies them against the realm
 * JWKS (RS256, issuer-pinned — see apps/api core/identity.ts).
 *
 * Config: zero-config dev defaults (compose Keycloak on :8080, realm
 * `aegis`, client `aegis-web`); override with VITE_KEYCLOAK_URL /
 * VITE_KEYCLOAK_REALM / VITE_KEYCLOAK_CLIENT_ID for other environments.
 */
const keycloak = new Keycloak({
  url: import.meta.env.VITE_KEYCLOAK_URL ?? 'http://localhost:8080',
  realm: import.meta.env.VITE_KEYCLOAK_REALM ?? 'aegis',
  clientId: import.meta.env.VITE_KEYCLOAK_CLIENT_ID ?? 'aegis-web',
});

let refreshTimer: ReturnType<typeof setInterval> | null = null;

/** Push the current IdP token into the API client (single source of truth). */
function syncToken(): void {
  setAuthToken(keycloak.token ?? null);
}

/**
 * Proactive refresh: renew while at least 60s of validity remain, well
 * before the (short-lived) access token expires. A failed renewal means the
 * session is gone — re-authenticate through the IdP.
 */
async function refreshOrLogin(): Promise<void> {
  try {
    const refreshed = await keycloak.updateToken(60);
    if (refreshed) syncToken();
  } catch {
    await keycloakLogin();
  }
}

/**
 * Bootstrap the OIDC session BEFORE the first render. `check-sso` restores
 * an existing IdP session silently (silent-check iframe) without redirecting;
 * when unauthenticated, the app shows the sign-in screen and keycloakLogin()
 * starts the auth-code + PKCE redirect.
 */
export async function initKeycloak(): Promise<void> {
  const authenticated = await keycloak.init({
    onLoad: 'check-sso',
    pkceMethod: 'S256',
    silentCheckSsoRedirectUri: `${window.location.origin}/silent-check-sso.html`,
  });

  syncToken();

  if (authenticated) {
    keycloak.onTokenExpired = () => {
      void refreshOrLogin();
    };
    refreshTimer = setInterval(() => {
      void refreshOrLogin();
    }, 30_000);
  }
}

export async function keycloakLogin(): Promise<void> {
  await keycloak.login({ redirectUri: window.location.origin });
}

/**
 * ADR-011: logout is the IdP's job — end the Keycloak session (and its
 * cookies) so the next visit starts unauthenticated. The caller clears
 * local state BEFORE this redirect.
 */
export async function keycloakLogout(): Promise<void> {
  await keycloak.logout({ redirectUri: window.location.origin });
}