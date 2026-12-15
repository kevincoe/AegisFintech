import { generateKeyPairSync } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, type JWK } from 'jose';

/**
 * ADR-011 — local test OIDC issuer (hermetic, Keycloak-free).
 *
 * Serves a JWKS endpoint on 127.0.0.1 (ephemeral port) and mints RS256 access
 * tokens signed with a locally generated key pair, so integration suites can
 * prove the resource-server path (JWKS verification, issuer pinning, role
 * gating, JIT provisioning) WITHOUT a running Keycloak. Real Keycloak is
 * proven by the live smoke (docker compose + `npm run kc:bootstrap`), not by
 * unit tests — the suite stays hermetic either way.
 *
 * Usage in a suite:
 *   const issuer = await startTestOidcIssuer();
 *   process.env.KEYCLOAK_URL = issuer.url;   // BEFORE importing the app
 *   const { buildApp } = await import('../../src/app.js');
 *   ...
 *   const token = await issuer.mintToken({ sub, email, roles: ['ops'] });
 */
export interface TestOidcIssuer {
  /** Issuer URL to point KEYCLOAK_URL at (and the token `iss` claim). */
  url: string;
  /** Mint an RS256 access token signed with the test key. */
  mintToken(options: {
    sub: string;
    email: string;
    name?: string;
    roles?: string[];
    azp?: string;
    /** Seconds until expiry; NEGATIVE mints an already-expired token. */
    expiresIn?: number;
    /** Override the iss claim (default: the issuer URL — wrong-issuer probe). */
    issuer?: string;
  }): Promise<string>;
  /** Shut the JWKS server down. */
  stop(): Promise<void>;
}

const KEY_ID = 'aegis-test-key-1';

export async function startTestOidcIssuer(): Promise<TestOidcIssuer> {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    // Default KeyObject encoding — jose signs/exports KeyObjects directly.
  });

  const publicJwk = (await exportJWK(publicKey)) as JWK;
  publicJwk.alg = 'RS256';
  publicJwk.kid = KEY_ID;
  publicJwk.use = 'sig';

  const server: Server = createServer((request, response) => {
    if (request.url === '/realms/aegis/protocol/openid-connect/certs') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not_found' }));
  });

  // Ephemeral port — parallel vitest workers never collide on a fixed port.
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}/realms/aegis`;

  return {
    url,
    async mintToken(options) {
      const now = Math.floor(Date.now() / 1000);
      const expiresIn = options.expiresIn ?? 300;
      return new SignJWT({
        email: options.email,
        name: options.name ?? options.email.split('@')[0],
        preferred_username: options.email.split('@')[0],
        realm_access: { roles: options.roles ?? [] },
        ...(options.azp ? { azp: options.azp } : {}),
      })
        .setProtectedHeader({ alg: 'RS256', kid: KEY_ID })
        .setIssuer(options.issuer ?? url)
        .setSubject(options.sub)
        .setIssuedAt(now)
        .setNotBefore(now - 5)
        .setExpirationTime(now + expiresIn)
        .sign(privateKey);
    },
    stop() {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}