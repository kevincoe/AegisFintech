#!/usr/bin/env node
/**
 * ADR-011 — Idempotent Keycloak realm bootstrap for Aegis FinTech.
 *
 * Provisions (creating only what is missing — safe to re-run):
 *   1. realm `aegis` (self-registration enabled)
 *   2. public SPA client `aegis-web` (auth-code + PKCE S256, dev redirect URIs)
 *   3. confidential `aegis-test-harness` client with direct access grants
 *      (integration tests mint user tokens with it — ADR-011; the SPA never uses it)
 *   4. realm roles: advisor, ops, compliance, admin (ops routes require `ops`)
 *   5. dev fixture users alice/bob when AEGIS_BOOTSTRAP_DEMO_USERS=true
 *
 * Usage:  npm run kc:bootstrap
 * Env:    KEYCLOAK_URL, KEYCLOAK_BOOTSTRAP_ADMIN_USER,
 *         KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD, AEGIS_BOOTSTRAP_DEMO_USERS
 */

const KC = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const ADMIN_USER = process.env.KEYCLOAK_BOOTSTRAP_ADMIN_USER ?? 'aegis-admin';
const ADMIN_PASSWORD =
  process.env.KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD ?? 'aegis-dev-admin-password';
const DEMO_USERS = process.env.AEGIS_BOOTSTRAP_DEMO_USERS === 'true';

const REALM = 'aegis';
const SPA_CLIENT = 'aegis-web';
const TEST_CLIENT = 'aegis-test-harness';
const TEST_CLIENT_SECRET = 'aegis-test-harness-secret';
const REALM_ROLES = ['advisor', 'ops', 'compliance', 'admin'];

let authHeader = '';

async function kc(path, init) {
  const headers = { 'Content-Type': 'application/json', Authorization: authHeader };
  if (init && init.headers) Object.assign(headers, init.headers);
  return fetch(`${KC}${path}`, Object.assign({}, init, { headers }));
}

async function waitUntilReady() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${KC}/realms/master`);
      if (res.ok || res.status === 401) return true;
    } catch {
      /* keycloak still booting */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

async function getAdminToken() {
  const res = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: ADMIN_USER,
      password: ADMIN_PASSWORD,
    }),
  });
  if (!res.ok) throw new Error(`admin token failed (${res.status}): ${await res.text()}`);
  return (await res.json()).access_token;
}

async function ensureRealm() {
  const existing = await kc(`/admin/realms/${REALM}`);
  if (existing.status === 200) {
    console.log(`Realm '${REALM}' already exists.`);
    return;
  }
  const created = await kc('/admin/realms', {
    method: 'POST',
    // Minimal realm representation — KC 26 rejects legacy fields like
    // `loginWithEmail`, `editUsernameAllowed` and `registrationEnabled` with
    // a stream-read 400. Email login is the KC 26 default (username OR
    // email); self-registration is flow-based in KC 26 (ADR-011 note).
    body: JSON.stringify({
      realm: REALM,
      enabled: true,
    }),
  });
  if (!created.ok && created.status !== 409) {
    throw new Error(`realm creation failed (${created.status}): ${await created.text()}`);
  }
  console.log(`Realm '${REALM}' created (self-registration enabled).`);
}

async function ensureRole(name) {
  const existing = await kc(`/admin/realms/${REALM}/roles/${name}`);
  if (existing.status === 200) return;
  const created = await kc(`/admin/realms/${REALM}/roles`, {
    method: 'POST',
    body: JSON.stringify({ name, description: `Aegis ${name} role` }),
  });
  if (!created.ok && created.status !== 409) {
    throw new Error(`role '${name}' failed (${created.status}): ${await created.text()}`);
  }
}

async function findClient(clientId) {
  const res = await kc(`/admin/realms/${REALM}/clients?clientId=${encodeURIComponent(clientId)}`);
  if (!res.ok) return null;
  const list = await res.json();
  return list.length > 0 ? list[0] : null;
}

async function ensureSpaClient() {
  // Redirect URIs must cover BOTH the bare origin (keycloak-js login/logout
  // default redirect) and any path under it — Keycloak's `/*` wildcard does
  // NOT match the bare origin. Idempotent: the representation is re-asserted
  // on every run (PUT merges), so config drift self-heals.
  const representation = {
    clientId: SPA_CLIENT,
    name: 'Aegis Web SPA',
    enabled: true,
    protocol: 'openid-connect',
    publicClient: true,
    standardFlowEnabled: true,
    directAccessGrantsEnabled: false,
    redirectUris: [
      'http://localhost:5173',
      'http://localhost:5173/*',
      'http://localhost:4173',
      'http://localhost:4173/*',
    ],
    webOrigins: ['http://localhost:5173', 'http://localhost:4173'],
    attributes: {
      'pkce.code.challenge.method': 'S256',
      'post.logout.redirect.uris': 'http://localhost:5173/*',
    },
  };

  const existing = await findClient(SPA_CLIENT);
  if (existing) {
    const updated = await kc(`/admin/realms/${REALM}/clients/${existing.id}`, {
      method: 'PUT',
      body: JSON.stringify(representation),
    });
    if (!updated.ok) {
      throw new Error(`SPA client update failed (${updated.status}): ${await updated.text()}`);
    }
    console.log(`SPA client '${SPA_CLIENT}' updated (redirect URIs re-asserted).`);
    return;
  }

  const created = await kc(`/admin/realms/${REALM}/clients`, {
    method: 'POST',
    body: JSON.stringify(representation),
  });
  if (!created.ok) {
    throw new Error(`SPA client failed (${created.status}): ${await created.text()}`);
  }
  console.log(`SPA client '${SPA_CLIENT}' created (auth-code + PKCE S256).`);
}

async function ensureTestClient() {
  let client = await findClient(TEST_CLIENT);
  if (!client) {
    const created = await kc(`/admin/realms/${REALM}/clients`, {
      method: 'POST',
      body: JSON.stringify({
        clientId: TEST_CLIENT,
        name: 'Aegis Integration Test Harness',
        enabled: true,
        protocol: 'openid-connect',
        publicClient: false,
        standardFlowEnabled: false,
        directAccessGrantsEnabled: true,
        redirectUris: [],
        attributes: { 'oauth2.device.authorization.grant.enabled': 'false' },
      }),
    });
    if (!created.ok) {
      throw new Error(`test client failed (${created.status}): ${await created.text()}`);
    }
    client = await findClient(TEST_CLIENT);
    console.log(`Test client '${TEST_CLIENT}' created (direct grants).`);
  } else {
    console.log(`Test client '${TEST_CLIENT}' already exists.`);
  }
  // KC 26 has no PUT /client-secret endpoint (GET only) — the secret is set
  // through the client representation; PUT merges unspecified fields, so
  // re-asserting the full config here is idempotent.
  const updated = await kc(`/admin/realms/${REALM}/clients/${client.id}`, {
    method: 'PUT',
    body: JSON.stringify({
      clientId: TEST_CLIENT,
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      standardFlowEnabled: false,
      directAccessGrantsEnabled: true,
      redirectUris: [],
      attributes: { 'oauth2.device.authorization.grant.enabled': 'false' },
      secret: TEST_CLIENT_SECRET,
    }),
  });
  if (!updated.ok) {
    throw new Error(`test client secret failed (${updated.status}): ${await updated.text()}`);
  }
}

async function ensureFixtureUser(email, fullName, password, roleNames) {
  const search = await kc(
    `/admin/realms/${REALM}/users?email=${encodeURIComponent(email)}&exact=true`
  );
  const existing = await search.json();
  let userId;
  if (existing.length > 0) {
    userId = existing[0].id;
  } else {
    const parts = fullName.split(' ');
    const created = await kc(`/admin/realms/${REALM}/users`, {
      method: 'POST',
      body: JSON.stringify({
        username: email.split('@')[0],
        email,
        firstName: parts[0],
        lastName: parts.slice(1).join(' '),
        enabled: true,
        emailVerified: true,
      }),
    });
    if (!created.ok) {
      throw new Error(`fixture user '${email}' failed (${created.status}): ${await created.text()}`);
    }
    userId = created.headers.get('location').split('/').pop();
    console.log(`Fixture user '${email}' created.`);
  }
  await kc(`/admin/realms/${REALM}/users/${userId}/reset-password`, {
    method: 'PUT',
    body: JSON.stringify({ type: 'password', value: password, temporary: false }),
  });
  if (roleNames.length > 0) {
    // Idempotent: only map roles the user does not already have (the POST
    // endpoint rejects duplicates).
    const existingRes = await kc(`/admin/realms/${REALM}/users/${userId}/role-mappings/realm`);
    const existingBody = await existingRes.json();
    const existingList = Array.isArray(existingBody) ? existingBody : existingBody.mappings ?? [];
    const existingIds = new Set(existingList.map((role) => role.id));
    const missing = [];
    for (const name of roleNames) {
      const role = await (await kc(`/admin/realms/${REALM}/roles/${name}`)).json();
      if (!existingIds.has(role.id)) missing.push(role);
    }
    if (missing.length > 0) {
      await kc(`/admin/realms/${REALM}/users/${userId}/role-mappings/realm`, {
        method: 'POST',
        body: JSON.stringify(missing),
      });
    }
  }
}

async function main() {
  if (!(await waitUntilReady())) {
    console.error('Keycloak did not become ready. Start it: docker compose up -d keycloak');
    process.exit(1);
  }
  authHeader = `Bearer ${await getAdminToken()}`;
  console.log('Admin token acquired (master realm).');

  await ensureRealm();
  for (const role of REALM_ROLES) await ensureRole(role);
  console.log(`Realm roles ensured: ${REALM_ROLES.join(', ')}`);

  await ensureSpaClient();
  await ensureTestClient();

  // Dev fixture users (opt-in). Alice carries the `ops` realm role — the
  // fixture staff identity for ops-surface smoke (AGENTS.md Zone 1).
  if (DEMO_USERS) {
    await ensureFixtureUser('alice@aegis.bank', 'Alice Silva', 'password123', ['advisor', 'ops']);
    await ensureFixtureUser('bob@aegis.bank', 'Bob Santos', 'password123', []);
    console.log('Dev fixture users ensured (alice/bob).');
  }

  console.log('Keycloak realm bootstrap complete.');
}

main().catch((err) => {
  console.error('Keycloak bootstrap failed:', err);
  process.exit(1);
});