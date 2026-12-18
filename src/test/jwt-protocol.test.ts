import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { ConfigError, decodeBase64Secret, loadConfig } from '../config.js';
import {
  FileManagerClient,
  FileManagerError,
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

test('FileManagerClient.requestUploadUrl sends object-sub JWT, validates inputs/response, and returns mcp-files key', async () => {
  const sampleSha = 'a'.repeat(64);
  let capturedBody: Record<string, unknown> | undefined;
  let capturedHeaders: Record<string, string> | undefined;

  const client = new FileManagerClient({
    baseUrl: 'http://inner-elb:5010',
    appId: 'aigc-service',
    appSecret: 'fakeTokenKey',
    userId: 'ops-user',
    obsBucket: 'test-bucket',
    nowMs: () => 1766020000123,
    fetchImpl: async (input, init) => {
      assert.equal(String(input), 'http://inner-elb:5010/v1/file/internal/resource/presigned/url');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      capturedHeaders = init?.headers as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;

      const payload = verifyJwt(capturedHeaders.token, 'fakeTokenKey');
      assert.deepEqual(payload.sub, {
        userId: 'ops-user',
        appId: 'aigc-service',
        authType: 2,
      });
      assert.equal(payload.iat, 1766020000123);

      return new Response(
        JSON.stringify({
          upload: {
            method: 'PUT',
            url: `https://obs.example.com/mcp-files/aigc-service/${sampleSha}?Signature=abc`,
            expires_at: '2026-12-18T14:00:00Z',
          },
          download: {
            url: `https://obs.example.com/download/mcp-files/aigc-service/${sampleSha}`,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const target = await client.requestUploadUrl(sampleSha, 'video.mp4', 1800);
  assert.deepEqual(capturedBody, {
    file_sha256: sampleSha,
    file_name: 'video.mp4',
    expire_seconds: 1800,
  });
  assert.equal(capturedHeaders?.appId, 'aigc-service');
  assert.equal(capturedHeaders?.userId, 'ops-user');
  assert.deepEqual(target, {
    uploadUrl: `https://obs.example.com/mcp-files/aigc-service/${sampleSha}?Signature=abc`,
    downloadUrl: `https://obs.example.com/download/mcp-files/aigc-service/${sampleSha}`,
    key: `mcp-files/aigc-service/${sampleSha}`,
    expiresAt: '2026-12-18T14:00:00Z',
  });

  // Validation errors for sha256 and fileName
  await assert.rejects(() => client.requestUploadUrl('not-sha256', 'video.mp4'), FileManagerError);
  await assert.rejects(() => client.requestUploadUrl('A'.repeat(64), 'video.mp4'), FileManagerError);
  await assert.rejects(() => client.requestUploadUrl(sampleSha, ''), FileManagerError);
  await assert.rejects(() => client.requestUploadUrl(sampleSha, '   '), FileManagerError);
  await assert.rejects(() => client.requestUploadUrl(sampleSha, 'sub/video.mp4'), FileManagerError);
  await assert.rejects(() => client.requestUploadUrl(sampleSha, 'sub\\video.mp4'), FileManagerError);
  await assert.rejects(() => client.requestUploadUrl(sampleSha, '../video.mp4'), FileManagerError);
  await assert.rejects(() => client.requestUploadUrl(sampleSha, 'a'.repeat(256)), FileManagerError);

  // Rejects non-PUT upload method
  const nonPutClient = new FileManagerClient({
    baseUrl: 'http://inner-elb:5010',
    appId: 'aigc-service',
    appSecret: 'fakeTokenKey',
    userId: 'ops-user',
    obsBucket: 'test-bucket',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          upload: { method: 'POST', url: 'https://obs.example.com/upload' },
        }),
        { status: 200 },
      ),
  });
  await assert.rejects(() => nonPutClient.requestUploadUrl(sampleSha, 'video.mp4'), FileManagerError);

  // Rejects unsafe upload URL
  const unsafeUrlClient = new FileManagerClient({
    baseUrl: 'http://inner-elb:5010',
    appId: 'aigc-service',
    appSecret: 'fakeTokenKey',
    userId: 'ops-user',
    obsBucket: 'test-bucket',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          upload: { method: 'PUT', url: 'ftp://obs.example.com/upload' },
        }),
        { status: 200 },
      ),
  });
  await assert.rejects(() => unsafeUrlClient.requestUploadUrl(sampleSha, 'video.mp4'), FileManagerError);

  // Propagates HTTP error status
  const errorClient = new FileManagerClient({
    baseUrl: 'http://inner-elb:5010',
    appId: 'aigc-service',
    appSecret: 'fakeTokenKey',
    userId: 'ops-user',
    obsBucket: 'test-bucket',
    fetchImpl: async () => new Response('upstream error', { status: 503 }),
  });
  await assert.rejects(
    () => errorClient.requestUploadUrl(sampleSha, 'video.mp4'),
    (err: unknown) => err instanceof FileManagerError && err.statusCode === 503,
  );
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
