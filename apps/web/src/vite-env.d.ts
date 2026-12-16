/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Keycloak base URL (default: http://localhost:8080 — compose dev). */
  readonly VITE_KEYCLOAK_URL?: string;
  /** OIDC realm (default: aegis). */
  readonly VITE_KEYCLOAK_REALM?: string;
  /** Public SPA client id (default: aegis-web). */
  readonly VITE_KEYCLOAK_CLIENT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}