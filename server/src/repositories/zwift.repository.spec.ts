import {
  ZwiftRepository,
  officialGameClientId,
  officialLauncherClientId,
  officialTokenUrl,
} from '#src/repositories/zwift.repository';
import assert from 'node:assert/strict';
import { test } from 'node:test';

function jwtWithPayload(payload: { readonly azp: string; readonly typ: string }) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');

  return `${header}.${body}.sig`;
}

await test('officialTokens uses Keycloak OIDC token endpoint with Zwift Game Client', async (t) => {
  const calls: Array<{ url: string; params: URLSearchParams }> = [];
  t.mock.method(globalThis, 'fetch', (input: URL | string, init?: RequestInit) => {
    assert.ok(init?.body instanceof URLSearchParams);
    calls.push({ url: String(input), params: init.body });

    return Promise.resolve(
      Response.json({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 300,
      }),
    );
  });

  const repo = new ZwiftRepository();
  const tokens = await repo.officialTokens('rider@example.test', 'secret');
  assert.equal(tokens.access_token, 'access-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, officialTokenUrl);
  assert.equal(calls[0]?.params.get('client_id'), officialGameClientId);
  assert.equal(calls[0]?.params.get('grant_type'), 'password');
  assert.equal(calls[0]?.params.get('username'), 'rider@example.test');
  assert.equal(calls[0]?.params.get('password'), 'secret');
});

await test('officialLogin caches tokens, refreshes via refresh_token rotation, and falls back to password', async (t) => {
  let step = 0;
  const grants: Array<{ grantType: string | null; clientId: string | null; refreshToken: string | null }> = [];

  t.mock.method(globalThis, 'fetch', (_input: URL | string, init?: RequestInit) => {
    assert.ok(init?.body instanceof URLSearchParams);
    grants.push({
      grantType: init.body.get('grant_type'),
      clientId: init.body.get('client_id'),
      refreshToken: init.body.get('refresh_token'),
    });
    step++;

    if (step === 1) {
      return Promise.resolve(
        Response.json({
          access_token: 'access-1',
          refresh_token: 'refresh-1',
          expires_in: 600,
        }),
      );
    }

    if (step === 2) {
      return Promise.resolve(
        Response.json({
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          expires_in: 600,
        }),
      );
    }

    if (step === 3) {
      return Promise.resolve(new Response(null, { status: 400 }));
    }

    return Promise.resolve(
      Response.json({
        access_token: 'access-3',
        refresh_token: 'refresh-3',
        expires_in: 600,
      }),
    );
  });

  const repo = new ZwiftRepository();
  assert.equal(await repo.officialLogin('rider@example.test', 'secret', { playerId: 7 }), 'access-1');
  // Second call within TTL reuses cached access token without calling fetch.
  assert.equal(await repo.officialLogin('rider@example.test', 'secret', { playerId: 7 }), 'access-1');
  assert.equal(grants.length, 1);

  // Forced refresh uses cached refresh_token and rotates it.
  assert.equal(
    await repo.officialLogin('rider@example.test', 'secret', { playerId: 7, forceRefresh: true }),
    'access-2',
  );
  assert.deepEqual(grants[1], {
    grantType: 'refresh_token',
    clientId: officialGameClientId,
    refreshToken: 'refresh-1',
  });

  // When refresh_token fails, password grant fallback runs using rotated token first.
  assert.equal(
    await repo.officialLogin('rider@example.test', 'secret', { playerId: 7, forceRefresh: true }),
    'access-3',
  );
  assert.deepEqual(grants[2], {
    grantType: 'refresh_token',
    clientId: officialGameClientId,
    refreshToken: 'refresh-2',
  });
  assert.deepEqual(grants[3], {
    grantType: 'password',
    clientId: officialGameClientId,
    refreshToken: null,
  });

  // Invalidate clears cache so next call logs in fresh.
  repo.invalidate(7);
  await repo.officialLogin('rider@example.test', 'secret', { playerId: 7 });
  assert.equal(grants.length, 5);
});

await test('officialLogin supports refresh_token credentials with JWT azp detection and concurrent deduplication', async (t) => {
  const launcherRefresh = jwtWithPayload({ azp: officialLauncherClientId, typ: 'Offline' });
  const grants: Array<{ grantType: string | null; clientId: string | null; refreshToken: string | null }> = [];

  t.mock.method(globalThis, 'fetch', async (_input: URL | string, init?: RequestInit) => {
    assert.ok(init?.body instanceof URLSearchParams);
    grants.push({
      grantType: init.body.get('grant_type'),
      clientId: init.body.get('client_id'),
      refreshToken: init.body.get('refresh_token'),
    });
    await Promise.resolve();

    return Response.json({
      access_token: 'launcher-access',
      refresh_token: 'launcher-refresh-next',
      expires_in: 600,
    });
  });

  const repo = new ZwiftRepository();
  const [first, second] = await Promise.all([
    repo.officialLogin('refresh_token', launcherRefresh, { playerId: 9 }),
    repo.officialLogin('refresh_token', launcherRefresh, { playerId: 9 }),
  ]);

  assert.equal(first, 'launcher-access');
  assert.equal(second, 'launcher-access');
  assert.equal(grants.length, 1);
  assert.deepEqual(grants[0], {
    grantType: 'refresh_token',
    clientId: officialLauncherClientId,
    refreshToken: launcherRefresh,
  });
});
