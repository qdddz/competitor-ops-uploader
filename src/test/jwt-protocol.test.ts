import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { ConfigError, decodeBase64Secret, loadConfig } from '../config.js';
import {
  FileManagerClient,
  signObsCredentialJwt,
  signTempAccessUrlJwt,
} from '../lib/file-manager.js';

function verifyJwt(token: string, base64Secret: string) {
  const parts = token.split('.');
  assert.equal(parts.length, 3, 'JWT must have 3 segments');
  assert.equal(token.includes('='), false, 'JWT must use unpadded base64url');
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as Record<string, unknown>;
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;
  const expectedSig = createHmac('sha256', Buffer.from(base64Secret, 'base64'))
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  assert.equal(sigB64, expectedSig);
  assert.deepEqual(header, { alg: 'HS256', typ: 'JWT' });
  return payload;
}

test('decodeBase64Secret supports short test key fakeTokenKey and long production keys', () => {
  const shortKey = decodeBase64Secret('fakeTokenKey');
  assert.equal(shortKey.length, 9);

  const longSecret = Buffer.alloc(32, 0x42).toString('base64');
  const longKey = decodeBase64Secret(longSecret);
  assert.equal(longKey.length, 32);

  assert.throws(() => decodeBase64Secret(''), ConfigError);
  assert.throws(() => decodeBase64Secret('not-valid-b64!'), ConfigError);
});

test('loadConfig validates FILE_MANAGER_INTERNAL_APP_ID without underscore and applies defaults', () => {
  const cfg = loadConfig({
    FILE_MANAGER_INTERNAL_APP_ID: 'aigc-service',
    FILE_MANAGER_INTERNAL_APP_SECRET: 'fakeTokenKey',
    OBS_ENDPOINT: 'https://obs.cn-north-4.myhuaweicloud.com',
    OBS_BUCKET: 'my-bucket',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/aigc',
  });
  assert.equal(cfg.port, 3800);
  assert.equal(cfg.fileManager.baseUrl, 'http://inner-elb:5010');
  assert.equal(cfg.fileManager.userId, 'aigc-service');
  assert.equal(cfg.obs.region, 'cn-north-4');
  assert.equal(cfg.obs.pathStyle, true);

  assert.throws(
    () =>
      loadConfig({
        FILE_MANAGER_INTERNAL_APP_ID: 'aigc_service',
        FILE_MANAGER_INTERNAL_APP_SECRET: 'fakeTokenKey',
        OBS_ENDPOINT: 'https://obs.cn-north-4.myhuaweicloud.com',
        OBS_BUCKET: 'my-bucket',
        DATABASE_URL: 'postgres://user:pass@localhost:5432/aigc',
      }),
    /must not contain "_"/,
  );
});

test('Dual JWT protocols differ on sub claim (object vs JSON string) for both short and long secrets', () => {
  const longSecret = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
  for (const secret of ['fakeTokenKey', longSecret]) {
    const key = decodeBase64Secret(secret);
    const obsJwt = signObsCredentialJwt({
      appId: 'aigc-service',
      userId: 'aigc-service',
      secretKey: key,
      iatMs: 1766020000123,
    });
    const obsPayload = verifyJwt(obsJwt, secret);
    assert.deepEqual(obsPayload.sub, {
      userId: 'aigc-service',
      appId: 'aigc-service',
      authType: 2,
    });
    assert.equal(obsPayload.iat, 1766020000123);

    const urlJwt = signTempAccessUrlJwt({
      userId: 'aigc-service',
      secretKey: key,
      iatMs: 1766020000456,
    });
    const urlPayload = verifyJwt(urlJwt, secret);
    assert.equal(typeof urlPayload.sub, 'string');
    assert.deepEqual(JSON.parse(urlPayload.sub as string), {
      userId: 'aigc-service',
      authType: 2,
    });
    assert.equal(urlPayload.iat, 1766020000456);
  }
});

test('FileManagerClient caches OBS credentials with 30s early expiry and deduplicates concurrent calls', async () => {
  let now = 1_000_000;
  let calls = 0;

  const client = new FileManagerClient({
    baseUrl: 'http://inner-elb:5010',
    appId: 'aigc-service',
    appSecret: 'fakeTokenKey',
    userId: 'aigc-service',
    obsBucket: 'test-bucket',
    nowMs: () => now,
    fetchImpl: async (input, init) => {
      calls += 1;
      assert.equal(String(input), 'http://inner-elb:5010/v1/file/internal/credential/obs');
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.body, JSON.stringify({ refresh: true }));
      const headers = init?.headers as Record<string, string>;
      verifyJwt(headers.token, 'fakeTokenKey');
      await new Promise((r) => setTimeout(r, 15));
      return new Response(
        JSON.stringify({
          credential: {
            access_key: `AK_${calls}`,
            security_key: `SK_${calls}`,
            security_token: `ST_${calls}`,
          },
          cache_ttl_seconds: 60,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  // Concurrent callers share one upstream request
  const [c1, c2] = await Promise.all([client.getObsCredentials(), client.getObsCredentials()]);
  assert.equal(calls, 1);
  assert.equal(c1.accessKeyId, 'AK_1');
  assert.equal(c2.accessKeyId, 'AK_1');

  // Within 30s window (TTL=60s, refreshAt = +30s), cache is reused
  now += 29_000;
  const c3 = await client.getObsCredentials();
  assert.equal(calls, 1);
  assert.equal(c3.accessKeyId, 'AK_1');

  // At +30s (30s before TTL expiry), cache refreshes
  now += 1_000;
  const c4 = await client.getObsCredentials();
  assert.equal(calls, 2);
  assert.equal(c4.accessKeyId, 'AK_2');
});

test('FileManagerClient batch temp-access-url falls back to single-key endpoint and never throws', async () => {
  const seenPaths: string[] = [];
  const client = new FileManagerClient({
    baseUrl: 'http://inner-elb:5010',
    appId: 'aigc-service',
    appSecret: 'fakeTokenKey',
    userId: 'aigc-service',
    obsBucket: 'test-bucket',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      seenPaths.push(url.pathname);
      const headers = init?.headers as Record<string, string>;
      const payload = verifyJwt(headers.token, 'fakeTokenKey');
      assert.equal(typeof payload.sub, 'string');

      if (url.pathname.endsWith('/batch')) {
        return new Response('upstream error', { status: 502 });
      }
      const body = JSON.parse(String(init?.body)) as { object_key: string };
      return new Response(
        JSON.stringify({ url: `https://obs.example.com/${body.object_key}?sig=1` }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const result = await client.resolveTempAccessUrls(['vgee/competitor/1/v1/video.mp4', 'vgee/competitor/1/v1/cover.jpg']);
  assert.equal(result.ok, true);
  assert.equal(result.urls.get('vgee/competitor/1/v1/video.mp4'), 'https://obs.example.com/vgee/competitor/1/v1/video.mp4?sig=1');
  assert.equal(result.urls.get('vgee/competitor/1/v1/cover.jpg'), 'https://obs.example.com/vgee/competitor/1/v1/cover.jpg?sig=1');
  assert.ok(seenPaths.includes('/v1/file/internal/resource/temp-access-url/batch'));
  assert.ok(seenPaths.includes('/v1/file/internal/resource/temp-access-url'));

  const failingClient = new FileManagerClient({
    baseUrl: 'http://inner-elb:5010',
    appId: 'aigc-service',
    appSecret: 'fakeTokenKey',
    userId: 'aigc-service',
    obsBucket: 'test-bucket',
    fetchImpl: async () => new Response('down', { status: 503 }),
  });
  const failed = await failingClient.resolveTempAccessUrls(['vgee/competitor/1/v1/video.mp4']);
  assert.equal(failed.ok, false);
  assert.equal(failed.urls.size, 0);
  assert.ok(failed.error);
});
