import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createApp } from '../app.js';
import { AdminAuth } from '../lib/auth.js';
import { FileManagerClient, FileManagerError } from '../lib/file-manager.js';
import { computeFileSha256 } from '../lib/media.js';
import { ObsStorageError, ObsStorageUploader, type StorageUploader } from '../lib/obs-client.js';
import { CompetitorRepository, type CompetitorVideoRow, type Queryable } from '../lib/repository.js';
import { ULID_REGEX } from '../lib/ulid.js';

interface RecordedQuery {
  text: string;
  values: unknown[];
}

class InMemoryPgDouble implements Queryable {
  readonly queries: RecordedQuery[] = [];
  readonly rows = new Map<string, CompetitorVideoRow>();

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<{ rows: T[]; rowCount?: number | null }> {
    this.queries.push({ text, values });
    const normalized = text.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('SELECT 1')) {
      return { rows: [{ ok: 1 } as unknown as T], rowCount: 1 };
    }

    if (normalized.startsWith('INSERT INTO t_competitor_video')) {
      const [
        id,
        appId,
        title,
        videoObjectKey,
        coverObjectKey,
        videoSha256,
        videoSizeBytes,
        durationSeconds,
        sourceUrl,
        platform,
        externalVideoId,
        sortOrder,
        brandName,
        modelName,
        reason,
        publishedOn,
        heatValue,
        views,
        actor,
      ] = values as [
        string,
        string,
        string,
        string,
        string,
        string,
        number,
        number,
        string | null,
        string,
        string,
        number,
        string | null,
        string | null,
        string | null,
        string | null,
        number | null,
        number | null,
        string,
      ];

      // Simulate PostgreSQL CHECK constraints & unique index idx_competitor_video_ext_unique
      assert.equal(appId, '__platform__');
      assert.equal(actor, '__platform__');
      assert.match(id, ULID_REGEX);
      assert.match(videoSha256, /^[a-f0-9]{64}$/);
      assert.ok(durationSeconds >= 1 && durationSeconds <= 120);
      assert.ok(videoSizeBytes >= 1 && videoSizeBytes <= 50_000_000);

      for (const existing of this.rows.values()) {
        if (
          existing.deleted_at == null &&
          existing.app_id === appId &&
          existing.platform === platform &&
          existing.external_video_id === externalVideoId
        ) {
          const err = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          throw err;
        }
      }

      const now = new Date();
      const row: CompetitorVideoRow = {
        id,
        app_id: appId,
        product_id: null,
        source_type: 'preset',
        visibility: 'public',
        title,
        video_asset_id: null,
        cover_asset_id: null,
        video_object_key: videoObjectKey,
        cover_object_key: coverObjectKey,
        video_sha256: videoSha256,
        video_size_bytes: String(videoSizeBytes),
        duration_seconds: durationSeconds,
        source_url: sourceUrl,
        platform,
        external_video_id: externalVideoId,
        sort_order: sortOrder,
        brand_name: brandName,
        model_name: modelName,
        reason,
        published_on: publishedOn,
        heat_value: heatValue === null ? null : String(heatValue),
        views: views === null ? null : String(views),
        create_user_id: actor,
        update_user_id: actor,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
      this.rows.set(id, row);
      return { rows: [row as unknown as T], rowCount: 1 };
    }

    if (normalized.startsWith('SELECT id, app_id,')) {
      const onlyActive = normalized.includes('deleted_at IS NULL');
      const onlyArchived = normalized.includes('deleted_at IS NOT NULL') && !normalized.includes('ORDER BY (deleted_at IS NOT NULL)');
      const archivedOnly =
        normalized.includes('WHERE ') &&
        normalized.split('ORDER BY')[0].includes('deleted_at IS NOT NULL');

      const list = [...this.rows.values()]
        .filter((r) => {
          if (onlyActive) return r.deleted_at == null;
          if (archivedOnly || onlyArchived) return r.deleted_at != null;
          return true;
        })
        .sort((a, b) => {
          if (normalized.includes('(deleted_at IS NOT NULL) ASC')) {
            const ad = a.deleted_at != null ? 1 : 0;
            const bd = b.deleted_at != null ? 1 : 0;
            if (ad !== bd) return ad - bd;
          }
          const ah = a.heat_value === null ? -1 : Number(a.heat_value);
          const bh = b.heat_value === null ? -1 : Number(b.heat_value);
          if (bh !== ah) return bh - ah;
          if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
          return a.id.localeCompare(b.id);
        });
      return { rows: list as unknown as T[], rowCount: list.length };
    }

    if (normalized.startsWith('UPDATE t_competitor_video SET deleted_at = now()')) {
      const [id, appId, actor] = values as [string, string, string];
      assert.equal(appId, '__platform__');
      assert.equal(actor, '__platform__');
      const row = this.rows.get(id);
      if (!row || row.deleted_at != null) {
        return { rows: [], rowCount: 0 };
      }
      row.deleted_at = new Date();
      row.delete_user_id = actor;
      row.update_user_id = actor;
      return { rows: [{ id } as unknown as T], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE t_competitor_video SET id = $2')) {
      const [id, newId, appId, actor] = values as [string, string, string, string];
      assert.equal(appId, '__platform__');
      assert.equal(actor, '__platform__');
      const row = this.rows.get(id);
      if (!row || row.deleted_at != null) {
        return { rows: [], rowCount: 0 };
      }
      const nextExternalId = row.external_video_id === id ? newId : row.external_video_id;
      for (const existing of this.rows.values()) {
        if (
          existing.id !== id &&
          existing.deleted_at == null &&
          existing.app_id === row.app_id &&
          existing.platform === row.platform &&
          existing.external_video_id === nextExternalId
        ) {
          throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
        }
      }
      this.rows.delete(id);
      row.id = newId;
      row.external_video_id = nextExternalId;
      row.update_user_id = actor;
      row.updated_at = new Date();
      this.rows.set(newId, row);
      return { rows: [row as unknown as T], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE t_competitor_video SET deleted_at = NULL')) {
      const [id, appId, actor] = values as [string, string, string];
      assert.equal(appId, '__platform__');
      assert.equal(actor, '__platform__');
      const row = this.rows.get(id);
      if (!row || row.deleted_at == null) {
        return { rows: [], rowCount: 0 };
      }
      for (const existing of this.rows.values()) {
        if (
          existing.id !== id &&
          existing.deleted_at == null &&
          existing.app_id === row.app_id &&
          existing.platform === row.platform &&
          existing.external_video_id === row.external_video_id
        ) {
          throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
        }
      }
      row.deleted_at = null;
      row.delete_user_id = null;
      row.update_user_id = actor;
      row.updated_at = new Date();
      return { rows: [row as unknown as T], rowCount: 1 };
    }

    if (normalized.startsWith('DELETE FROM t_competitor_video')) {
      const [id, appId] = values as [string, string];
      assert.equal(appId, '__platform__');
      const row = this.rows.get(id);
      if (!row || row.app_id !== appId || row.source_type !== 'preset' || row.visibility !== 'public') {
        return { rows: [], rowCount: 0 };
      }
      this.rows.delete(id);
      return { rows: [{ id } as unknown as T], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE t_competitor_video SET')) {
      const id = values[0] as string;
      const row = this.rows.get(id);
      if (!row || row.deleted_at != null) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes('title = $3')) {
        row.title = values[2] as string;
      }
      row.update_user_id = '__platform__';
      row.updated_at = new Date();
      return { rows: [row as unknown as T], rowCount: 1 };
    }

    throw new Error(`Unexpected SQL in test double: ${normalized}`);
  }
}

function makeTestMp4(outPath: string): void {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=green:s=240x180:r=10:d=1.2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      outPath,
    ],
    { stdio: 'pipe' },
  );
}

test('API integration: healthz, UI HTML, ADMIN_PASSWORD auth, presigned upload, 502 mapping, list preview, edit, soft-delete', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'competitor-api-test-'));
  let failTempAccessUrl = false;
  let injectedUploadError: Error | undefined;

  // Mock FileManager HTTP server
  const fmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/file/internal/resource/presigned/url') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          file_sha256: string;
          file_name: string;
          expire_seconds: number;
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            upload: {
              method: 'PUT',
              url: `https://obs-presigned.local/mcp-files/test-app/${body.file_sha256}?file=${encodeURIComponent(body.file_name)}&Signature=sig`,
              expires_at: '2026-12-18T14:00:00Z',
            },
            download: {
              url: `https://obs-preview.local/mcp-files/test-app/${body.file_sha256}`,
            },
          }),
        );
        return;
      }
      if (req.url === '/v1/file/internal/resource/temp-access-url/batch') {
        if (failTempAccessUrl) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'fm down' }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { object_keys: string[] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: body.object_keys.map((key) => ({
              object_key: key,
              url: `https://obs-preview.local/${key}?signed=1`,
            })),
          }),
        );
        return;
      }
      if (req.url === '/v1/file/internal/resource/temp-access-url') {
        res.writeHead(failTempAccessUrl ? 502 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(failTempAccessUrl ? { error: 'fm down' } : { url: 'https://obs-preview.local/single' }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((r) => fmServer.listen(0, '127.0.0.1', r));
  const fmPort = (fmServer.address() as AddressInfo).port;

  const uploadedObjects = new Map<string, { contentType: string; fileName: string; size: number }>();
  const deletedObjects: string[] = [];
  const mockStorage: StorageUploader = {
    async uploadFile({ filePath, fileName, contentType, sha256 }) {
      if (injectedUploadError) {
        const err = injectedUploadError;
        injectedUploadError = undefined;
        throw err;
      }
      const buf = await readFile(filePath);
      const hash = sha256 ?? (await computeFileSha256(filePath));
      const key = `mcp-files/test-app/${hash}`;
      uploadedObjects.set(key, { contentType, fileName, size: buf.length });
      return { etag: 'etag-test', key };
    },
    async deleteObject(key) {
      deletedObjects.push(key);
    },
    close() {},
  };

  const pg = new InMemoryPgDouble();
  const repository = new CompetitorRepository(pg);
  const fileManager = new FileManagerClient({
    baseUrl: `http://127.0.0.1:${fmPort}`,
    appId: 'test-app',
    appSecret: 'fakeTokenKey',
    userId: 'aigc-service',
    obsBucket: 'test-bucket',
  });
  const auth = new AdminAuth('secret-pass-123');
  const app = createApp({
    repository,
    fileManager,
    storage: mockStorage,
    auth,
    publicDir: resolve(process.cwd(), 'public'),
  });

  let apiServer: Server | undefined;
  try {
    apiServer = await new Promise<Server>((resolveServer) => {
      const s = app.listen(0, '127.0.0.1', () => resolveServer(s));
    });
    const baseUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

    // 1. /healthz and / HTML page return 200 without auth
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /竞品视频运营管理台/);

    // 2. Auth protection
    const unauthStatus = await fetch(`${baseUrl}/api/status`);
    assert.equal(unauthStatus.status, 401);

    const badLogin = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-pass-123' }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /competitor_ops_session=/);
    assert.match(setCookie, /HttpOnly/i);
    const cookieHeader = setCookie.split(';')[0];

    const statusRes = await fetch(`${baseUrl}/api/status`, { headers: { cookie: cookieHeader } });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      db: { ok: boolean };
      fileManager: { ok: boolean; uploadMode?: string };
      media: { ok: boolean };
    };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.db.ok, true);
    assert.equal(statusJson.fileManager.ok, true);
    assert.equal(statusJson.fileManager.uploadMode, 'presigned');
    assert.equal(statusJson.media.ok, true);

    // 3. Upload real MP4 without cover -> auto cover extracted and uploaded
    const mp4Path = join(workDir, 'sample.mp4');
    makeTestMp4(mp4Path);
    const mp4Bytes = await readFile(mp4Path);

    const form = new FormData();
    form.set('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'sample.mp4');
    form.set('title', '测试竞品视频');
    form.set('platform', 'douyin');
    form.set('external_video_id', 'ext-1001');
    form.set('brand_name', '华为');
    form.set('model_name', 'Pura 80');
    form.set('heat_value', '8888');
    form.set('views', '120000');
    form.set('published_on', '2026-12-18');
    form.set('sort_order', '50');

    const createRes = await fetch(`${baseUrl}/api/competitors`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
      body: form,
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      item: { id: string; videoObjectKey: string; coverObjectKey: string; durationSeconds: number };
      probe: { coverGenerated: boolean; durationMs: number };
    };
    assert.match(created.item.id, ULID_REGEX);
    assert.match(created.item.videoObjectKey, /^mcp-files\/test-app\/[0-9a-f]{64}$/);
    assert.match(created.item.coverObjectKey, /^mcp-files\/test-app\/[0-9a-f]{64}$/);
    assert.equal(created.probe.coverGenerated, true);
    assert.equal(uploadedObjects.get(created.item.videoObjectKey)?.contentType, 'video/mp4');
    assert.equal(uploadedObjects.get(created.item.videoObjectKey)?.fileName, 'video.mp4');
    assert.equal(uploadedObjects.get(created.item.coverObjectKey)?.contentType, 'image/jpeg');
    assert.equal(uploadedObjects.get(created.item.coverObjectKey)?.fileName, 'cover.jpg');

    // 4. Duplicate external_video_id triggers 409 AND invokes deleteObject cleanup
    const dupForm = new FormData();
    dupForm.set('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'sample.mp4');
    dupForm.set('title', '重复外部ID测试');
    dupForm.set('platform', 'douyin');
    dupForm.set('external_video_id', 'ext-1001');
    const dupRes = await fetch(`${baseUrl}/api/competitors`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
      body: dupForm,
    });
    assert.equal(dupRes.status, 409);
    const dupJson = (await dupRes.json()) as { error: string };
    assert.match(dupJson.error, /external_video_id/);
    assert.equal(deletedObjects.length, 2, 'Uploaded keys before PG conflict should trigger deleteObject');

    // 4b. FileManagerError and ObsStorageError map to HTTP 502 (not 500)
    for (const err of [
      new FileManagerError('FM presigned failed', 503),
      new ObsStorageError('OBS PUT failed', 403),
    ]) {
      injectedUploadError = err;
      const errForm = new FormData();
      errForm.set('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'sample.mp4');
      errForm.set('title', '502 错误映射测试');
      errForm.set('platform', 'douyin');
      const errRes = await fetch(`${baseUrl}/api/competitors`, {
        method: 'POST',
        headers: { cookie: cookieHeader },
        body: errForm,
      });
      assert.equal(errRes.status, 502);
    }

    // 5. List items resolves preview URLs for BOTH mcp-files/ and legacy vgee/competitor/ keys
    const legacyId = '01JLEGACY00000000000000001';
    pg.rows.set(legacyId, {
      id: legacyId,
      app_id: '__platform__',
      product_id: null,
      source_type: 'preset',
      visibility: 'public',
      title: '历史预制竞品',
      video_asset_id: null,
      cover_asset_id: null,
      video_object_key: `vgee/competitor/${legacyId}/v1/video.mp4`,
      cover_object_key: `vgee/competitor/${legacyId}/v1/cover.jpg`,
      video_sha256: 'b'.repeat(64),
      video_size_bytes: '1024',
      duration_seconds: 5,
      source_url: null,
      platform: 'douyin',
      external_video_id: 'legacy-1',
      sort_order: 200,
      brand_name: null,
      model_name: null,
      reason: null,
      published_on: null,
      heat_value: null,
      views: null,
      create_user_id: '__platform__',
      update_user_id: '__platform__',
      created_at: new Date(),
      updated_at: new Date(),
    });

    const listRes = await fetch(`${baseUrl}/api/competitors`, { headers: { cookie: cookieHeader } });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      items: Array<{ id: string; videoObjectKey: string; videoPreviewUrl: string | null; coverPreviewUrl: string | null }>;
      previewStatus: { ok: boolean };
    };
    assert.equal(listJson.items.length, 2);
    assert.equal(listJson.previewStatus.ok, true);
    const newItem = listJson.items.find((i) => i.id === created.item.id)!;
    const legacyItem = listJson.items.find((i) => i.id === legacyId)!;
    assert.ok(newItem.videoPreviewUrl?.includes('mcp-files/test-app/'));
    assert.ok(newItem.coverPreviewUrl?.includes('mcp-files/test-app/'));
    assert.ok(legacyItem.videoPreviewUrl?.includes(`vgee/competitor/${legacyId}/v1/video.mp4`));
    assert.ok(legacyItem.coverPreviewUrl?.includes(`vgee/competitor/${legacyId}/v1/cover.jpg`));

    failTempAccessUrl = true;
    const degradedListRes = await fetch(`${baseUrl}/api/competitors`, { headers: { cookie: cookieHeader } });
    assert.equal(degradedListRes.status, 200);
    const degradedJson = (await degradedListRes.json()) as {
      items: Array<{ id: string; videoPreviewUrl: string | null }>;
      previewStatus: { ok: boolean; error?: string };
    };
    assert.equal(degradedJson.items.length, 2);
    assert.equal(degradedJson.items[0].videoPreviewUrl, null);
    assert.equal(degradedJson.previewStatus.ok, false);

    // 6. PATCH updates title and sets update_user_id = '__platform__'
    const patchRes = await fetch(`${baseUrl}/api/competitors/${created.item.id}`, {
      method: 'PATCH',
      headers: { cookie: cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '已更新标题' }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as { item: { title: string } };
    assert.equal(patchJson.item.title, '已更新标题');

    // 7. DELETE executes soft delete pairing deleted_at = now() and delete_user_id = '__platform__'
    const deleteRes = await fetch(`${baseUrl}/api/competitors/${created.item.id}`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    assert.equal(deleteRes.status, 200);
    const deleteSql = pg.queries.find((q) => q.text.includes('delete_user_id = $3'));
    assert.ok(deleteSql, 'Soft delete SQL must pair deleted_at and delete_user_id');
    assert.match(deleteSql.text, /deleted_at\s*=\s*now\(\)/);
    assert.equal(deleteSql.values[2], '__platform__');

    // Logout clears session
    await fetch(`${baseUrl}/api/logout`, { method: 'POST', headers: { cookie: cookieHeader } });
  } finally {
    if (apiServer) {
      await new Promise<void>((r) => apiServer!.close(() => r()));
    }
    await new Promise<void>((r) => fmServer.close(() => r()));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('ObsStorageUploader streams files via presigned PUT URL, redacts errors, and makes deleteObject a no-op', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'competitor-obs-put-test-'));
  const receivedPuts: Array<{
    url: string;
    method: string | undefined;
    contentType: string | undefined;
    contentLength: string | undefined;
    sha256: string;
    byteLength: number;
  }> = [];
  let forcePutStatus = 200;

  const obsServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (forcePutStatus !== 200) {
        res.writeHead(forcePutStatus, { 'content-type': 'text/plain' });
        res.end(`Forbidden for https://secret-bucket.obs.local/put?AccessKeyId=AK123&Signature=SIG456`);
        return;
      }
      const buf = Buffer.concat(chunks);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      receivedPuts.push({
        url: req.url ?? '',
        method: req.method,
        contentType: req.headers['content-type'],
        contentLength: req.headers['content-length'],
        sha256,
        byteLength: buf.length,
      });
      res.writeHead(200, { etag: `"etag-${sha256.slice(0, 8)}"` });
      res.end();
    });
  });

  await new Promise<void>((r) => obsServer.listen(0, '127.0.0.1', r));
  const obsPort = (obsServer.address() as AddressInfo).port;

  const fmRequests: Array<{ file_sha256: string; file_name: string }> = [];
  const fmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/file/internal/resource/presigned/url') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          file_sha256: string;
          file_name: string;
        };
        fmRequests.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            upload: {
              method: 'PUT',
              url: `http://127.0.0.1:${obsPort}/mcp-files/test-app/${body.file_sha256}?file=${encodeURIComponent(body.file_name)}&Signature=secret-sig`,
              expires_at: '2026-12-18T14:00:00Z',
            },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((r) => fmServer.listen(0, '127.0.0.1', r));
  const fmPort = (fmServer.address() as AddressInfo).port;

  try {
    const fileManager = new FileManagerClient({
      baseUrl: `http://127.0.0.1:${fmPort}`,
      appId: 'test-app',
      appSecret: 'fakeTokenKey',
      userId: 'aigc-service',
      obsBucket: 'test-bucket',
    });

    const uploader = new ObsStorageUploader({
      timeoutSeconds: 10,
      requestUploadUrl: (sha256, fileName) => fileManager.requestUploadUrl(sha256, fileName),
    });

    const videoPath = join(workDir, 'video.mp4');
    const videoBytes = Buffer.from('fake-mp4-stream-payload-0123456789');
    const videoSha = createHash('sha256').update(videoBytes).digest('hex');
    await writeFile(videoPath, videoBytes);

    // 1. Precomputed sha256 upload
    const videoResult = await uploader.uploadFile({
      filePath: videoPath,
      fileName: 'video.mp4',
      contentType: 'video/mp4',
      sha256: videoSha,
    });
    assert.equal(videoResult.key, `mcp-files/test-app/${videoSha}`);
    assert.equal(videoResult.etag, `"etag-${videoSha.slice(0, 8)}"`);

    // 2. Streaming SHA-256 computed automatically when sha256 omitted (cover flow)
    const coverPath = join(workDir, 'cover.png');
    const coverBytes = Buffer.from('fake-png-bytes-abcdef');
    const coverSha = createHash('sha256').update(coverBytes).digest('hex');
    await writeFile(coverPath, coverBytes);

    const coverResult = await uploader.uploadFile({
      filePath: coverPath,
      fileName: 'cover.png',
      contentType: 'image/png',
    });
    assert.equal(coverResult.key, `mcp-files/test-app/${coverSha}`);
    assert.equal(coverResult.etag, `"etag-${coverSha.slice(0, 8)}"`);

    assert.deepEqual(fmRequests, [
      { file_sha256: videoSha, file_name: 'video.mp4', expire_seconds: 3600 },
      { file_sha256: coverSha, file_name: 'cover.png', expire_seconds: 3600 },
    ]);

    assert.equal(receivedPuts.length, 2);
    assert.equal(receivedPuts[0].method, 'PUT');
    assert.equal(receivedPuts[0].contentType, 'video/mp4');
    assert.equal(receivedPuts[0].contentLength, String(videoBytes.length));
    assert.equal(receivedPuts[0].sha256, videoSha);

    assert.equal(receivedPuts[1].method, 'PUT');
    assert.equal(receivedPuts[1].contentType, 'image/png');
    assert.equal(receivedPuts[1].contentLength, String(coverBytes.length));
    assert.equal(receivedPuts[1].sha256, coverSha);

    // 3. Non-2xx PUT throws ObsStorageError with statusCode and redacts presigned URL/secrets
    forcePutStatus = 403;
    await assert.rejects(
      () =>
        uploader.uploadFile({
          filePath: coverPath,
          fileName: 'cover.png',
          contentType: 'image/png',
          sha256: coverSha,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ObsStorageError);
        assert.equal(err.statusCode, 403);
        assert.equal(err.message.includes('AK123'), false);
        assert.equal(err.message.includes('SIG456'), false);
        assert.equal(err.message.includes('secret-bucket.obs.local'), false);
        assert.match(err.message, /\[redacted-url\]/);
        return true;
      },
    );

    // 4. deleteObject is a no-op and close does not throw
    await uploader.deleteObject(`mcp-files/test-app/${videoSha}`);
    uploader.close();
  } finally {
    await new Promise<void>((r) => obsServer.close(() => r()));
    await new Promise<void>((r) => fmServer.close(() => r()));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('API integration (sub-path BASE_PATH=/poc-uploader): relative redirect, static assets without root paths, cookie Path=/, and CRUD', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'competitor-subpath-test-'));

  const fmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/file/internal/resource/presigned/url') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          file_sha256: string;
          file_name: string;
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            upload: {
              method: 'PUT',
              url: `https://obs-presigned.local/mcp-files/test-app/${body.file_sha256}?file=${encodeURIComponent(body.file_name)}&Signature=sig`,
              expires_at: '2026-12-18T14:00:00Z',
            },
          }),
        );
        return;
      }
      if (req.url === '/v1/file/internal/resource/temp-access-url/batch') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { object_keys: string[] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: body.object_keys.map((key) => ({
              object_key: key,
              url: `https://obs-preview.local/${key}?signed=1`,
            })),
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((r) => fmServer.listen(0, '127.0.0.1', r));
  const fmPort = (fmServer.address() as AddressInfo).port;

  const mockStorage: StorageUploader = {
    async uploadFile({ filePath, sha256 }) {
      const hash = sha256 ?? (await computeFileSha256(filePath));
      return { etag: 'etag-subpath', key: `mcp-files/test-app/${hash}` };
    },
    async deleteObject() {},
    close() {},
  };

  const pg = new InMemoryPgDouble();
  const repository = new CompetitorRepository(pg);
  const fileManager = new FileManagerClient({
    baseUrl: `http://127.0.0.1:${fmPort}`,
    appId: 'test-app',
    appSecret: 'fakeTokenKey',
    userId: 'aigc-service',
    obsBucket: 'test-bucket',
  });
  const auth = new AdminAuth('secret-pass-123');
  const app = createApp({
    repository,
    fileManager,
    storage: mockStorage,
    auth,
    basePath: '/poc-uploader',
    publicDir: resolve(process.cwd(), 'public'),
  });

  let apiServer: Server | undefined;
  try {
    apiServer = await new Promise<Server>((resolveServer) => {
      const s = app.listen(0, '127.0.0.1', () => resolveServer(s));
    });
    const origin = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

    // 1. Root /healthz remains available at 200
    const rootHealthRes = await fetch(`${origin}/healthz`);
    assert.equal(rootHealthRes.status, 200);
    const subHealthRes = await fetch(`${origin}/poc-uploader/healthz`);
    assert.equal(subHealthRes.status, 200);

    // 2. Exact sub-path without trailing slash returns 302 relative redirect (no leading '/')
    const redirectRes = await fetch(`${origin}/poc-uploader`, { redirect: 'manual' });
    assert.equal(redirectRes.status, 302);
    assert.equal(redirectRes.headers.get('location'), 'poc-uploader/');

    const redirectQueryRes = await fetch(`${origin}/poc-uploader?tab=1`, { redirect: 'manual' });
    assert.equal(redirectQueryRes.status, 302);
    assert.equal(redirectQueryRes.headers.get('location'), 'poc-uploader/?tab=1');

    const headRedirectRes = await fetch(`${origin}/poc-uploader`, { method: 'HEAD', redirect: 'manual' });
    assert.equal(headRedirectRes.status, 302);
    assert.equal(headRedirectRes.headers.get('location'), 'poc-uploader/');

    // 3. Trailing slash and static assets return 200 and use relative paths only
    const htmlRes = await fetch(`${origin}/poc-uploader/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /竞品视频运营管理台/);
    assert.equal(htmlText.includes('href="/styles.css"'), false);
    assert.equal(htmlText.includes('src="/app.js"'), false);
    assert.equal(htmlText.includes('href="./styles.css"'), true);
    assert.equal(htmlText.includes('src="./app.js"'), true);

    const cssRes = await fetch(`${origin}/poc-uploader/styles.css`);
    assert.equal(cssRes.status, 200);

    const jsRes = await fetch(`${origin}/poc-uploader/app.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();
    assert.equal(jsText.includes("'/api/"), false);
    assert.equal(jsText.includes('`/api/'), false);
    assert.equal(jsText.includes("'./api/"), true);

    // 4. Login sets session cookie with Path=/ and sub-path APIs work end-to-end
    const loginRes = await fetch(`${origin}/poc-uploader/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-pass-123' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /competitor_ops_session=/);
    assert.match(setCookie, /Path=\//i);
    assert.equal(/Path=\/poc-uploader/i.test(setCookie), false);
    const cookieHeader = setCookie.split(';')[0];

    const statusRes = await fetch(`${origin}/poc-uploader/api/status`, {
      headers: { cookie: cookieHeader },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { ok: boolean };
    assert.equal(statusJson.ok, true);

    // 5. CRUD under /poc-uploader/api/competitors
    const mp4Path = join(workDir, 'subpath-sample.mp4');
    makeTestMp4(mp4Path);
    const mp4Bytes = await readFile(mp4Path);

    const form = new FormData();
    form.set('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'subpath-sample.mp4');
    form.set('title', '子路径竞品视频');
    form.set('platform', 'douyin');
    form.set('external_video_id', 'subpath-ext-1');

    const createRes = await fetch(`${origin}/poc-uploader/api/competitors`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
      body: form,
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { item: { id: string; title: string } };
    assert.equal(created.item.title, '子路径竞品视频');

    const listRes = await fetch(`${origin}/poc-uploader/api/competitors`, {
      headers: { cookie: cookieHeader },
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { items: Array<{ id: string }> };
    assert.equal(listJson.items.length, 1);
    assert.equal(listJson.items[0].id, created.item.id);

    const patchRes = await fetch(`${origin}/poc-uploader/api/competitors/${created.item.id}`, {
      method: 'PATCH',
      headers: { cookie: cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '子路径已更新标题' }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as { item: { title: string } };
    assert.equal(patchJson.item.title, '子路径已更新标题');

    const deleteRes = await fetch(`${origin}/poc-uploader/api/competitors/${created.item.id}`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    assert.equal(deleteRes.status, 200);
    const deleteJson = (await deleteRes.json()) as { ok: boolean; id: string; deleted: boolean; mode: string };
    assert.equal(deleteJson.ok, true);
    assert.equal(deleteJson.id, created.item.id);
    assert.equal(deleteJson.deleted, true);
    assert.equal(deleteJson.mode, 'soft');

    // 6. Sub-path archived list, restore, reset-analysis, and permanent hard delete
    const archivedRes = await fetch(`${origin}/poc-uploader/api/competitors?status=archived`, {
      headers: { cookie: cookieHeader },
    });
    assert.equal(archivedRes.status, 200);
    const archivedJson = (await archivedRes.json()) as {
      items: Array<{ id: string; deletedAt: string | null }>;
    };
    assert.equal(archivedJson.items.length, 1);
    assert.equal(archivedJson.items[0].id, created.item.id);
    assert.ok(archivedJson.items[0].deletedAt);

    const restoreRes = await fetch(`${origin}/poc-uploader/api/competitors/${created.item.id}/restore`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(restoreRes.status, 200);
    const restoredJson = (await restoreRes.json()) as { item: { id: string; deletedAt: string | null } };
    assert.equal(restoredJson.item.deletedAt, null);

    const resetRes = await fetch(`${origin}/poc-uploader/api/competitors/${created.item.id}/reset-analysis`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(resetRes.status, 200);
    const resetJson = (await resetRes.json()) as {
      item: { id: string; externalVideoId: string; videoPreviewUrl: string | null };
      previousId: string;
      message: string;
    };
    assert.equal(resetJson.previousId, created.item.id);
    assert.notEqual(resetJson.item.id, created.item.id);
    assert.match(resetJson.item.id, ULID_REGEX);
    assert.equal(resetJson.item.externalVideoId, 'subpath-ext-1');
    assert.ok(resetJson.item.videoPreviewUrl);

    const permDeleteRes = await fetch(`${origin}/poc-uploader/api/competitors/${resetJson.item.id}/permanent`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    assert.equal(permDeleteRes.status, 200);
    const permDeleteJson = (await permDeleteRes.json()) as { id: string; deleted: boolean; mode: string };
    assert.equal(permDeleteJson.deleted, true);
    assert.equal(permDeleteJson.mode, 'hard');
    assert.equal(permDeleteJson.id, resetJson.item.id);
  } finally {
    if (apiServer) {
      await new Promise<void>((r) => apiServer!.close(() => r()));
    }
    await new Promise<void>((r) => fmServer.close(() => r()));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('API integration: reset-analysis, status=active|archived|all, restore (with 409 conflict), and hard delete', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'competitor-demo-ops-test-'));

  const fmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/file/internal/resource/temp-access-url/batch') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { object_keys: string[] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: body.object_keys.map((key) => ({
              object_key: key,
              url: `https://obs-preview.local/${key}?signed=1`,
            })),
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((r) => fmServer.listen(0, '127.0.0.1', r));
  const fmPort = (fmServer.address() as AddressInfo).port;

  const mockStorage: StorageUploader = {
    async uploadFile({ filePath, sha256 }) {
      const hash = sha256 ?? (await computeFileSha256(filePath));
      return { etag: 'etag-demo', key: `mcp-files/test-app/${hash}` };
    },
    async deleteObject() {},
    close() {},
  };

  const pg = new InMemoryPgDouble();
  const repository = new CompetitorRepository(pg);
  const fileManager = new FileManagerClient({
    baseUrl: `http://127.0.0.1:${fmPort}`,
    appId: 'test-app',
    appSecret: 'fakeTokenKey',
    userId: 'aigc-service',
    obsBucket: 'test-bucket',
  });
  const auth = new AdminAuth('secret-pass-123');
  const app = createApp({
    repository,
    fileManager,
    storage: mockStorage,
    auth,
    publicDir: resolve(process.cwd(), 'public'),
  });

  let apiServer: Server | undefined;
  try {
    apiServer = await new Promise<Server>((resolveServer) => {
      const s = app.listen(0, '127.0.0.1', () => resolveServer(s));
    });
    const baseUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

    const loginRes = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret-pass-123' }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];

    const mp4Path = join(workDir, 'demo.mp4');
    makeTestMp4(mp4Path);
    const mp4Bytes = await readFile(mp4Path);

    // 1. Upload record A without external_video_id (auto-set to id) -> reset-analysis updates both id and external_video_id
    const formA = new FormData();
    formA.set('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'demo-a.mp4');
    formA.set('title', '自动外部ID视频');
    formA.set('platform', 'douyin');
    const createARes = await fetch(`${baseUrl}/api/competitors`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
      body: formA,
    });
    assert.equal(createARes.status, 201);
    const createdA = (await createARes.json()) as { item: { id: string; externalVideoId: string } };
    assert.equal(createdA.item.externalVideoId, createdA.item.id);

    const resetARes = await fetch(`${baseUrl}/api/competitors/${createdA.item.id}/reset-analysis`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(resetARes.status, 200);
    const resetAJson = (await resetARes.json()) as {
      item: { id: string; externalVideoId: string; videoPreviewUrl: string | null };
      previousId: string;
      message: string;
    };
    assert.equal(resetAJson.previousId, createdA.item.id);
    assert.notEqual(resetAJson.item.id, createdA.item.id);
    assert.match(resetAJson.item.id, ULID_REGEX);
    assert.equal(resetAJson.item.externalVideoId, resetAJson.item.id);
    assert.ok(resetAJson.item.videoPreviewUrl);
    assert.match(resetAJson.message, /引用创作/);

    const resetSql = pg.queries.find((q) => q.text.includes('UPDATE t_competitor_video') && q.text.includes('id = $2::text'));
    assert.ok(resetSql, 'resetAnalysisId SQL must explicitly cast $1 and $2 as ::text');
    assert.match(resetSql.text, /id\s*=\s*\$2::text/);
    assert.match(
      resetSql.text,
      /external_video_id\s*=\s*CASE\s+WHEN\s+external_video_id\s*=\s*\$1::text\s+THEN\s+\$2::text\s+ELSE\s+external_video_id\s+END/,
    );
    assert.match(resetSql.text, /WHERE\s+id\s*=\s*\$1::text/);

    // Old ID no longer exists -> 404
    const resetOldRes = await fetch(`${baseUrl}/api/competitors/${createdA.item.id}/reset-analysis`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(resetOldRes.status, 404);

    // 2. Upload record B with custom external_video_id -> reset-analysis keeps custom external_video_id
    const formB = new FormData();
    formB.set('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'demo-b.mp4');
    formB.set('title', '自定义外部ID视频');
    formB.set('platform', 'kuaishou');
    formB.set('external_video_id', 'custom-ext-b');
    const createBRes = await fetch(`${baseUrl}/api/competitors`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
      body: formB,
    });
    assert.equal(createBRes.status, 201);
    const createdB = (await createBRes.json()) as { item: { id: string } };

    const resetBRes = await fetch(`${baseUrl}/api/competitors/${createdB.item.id}/reset-analysis`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(resetBRes.status, 200);
    const resetBJson = (await resetBRes.json()) as { item: { id: string; externalVideoId: string } };
    assert.notEqual(resetBJson.item.id, createdB.item.id);
    assert.equal(resetBJson.item.externalVideoId, 'custom-ext-b');

    // 3. Soft delete record B -> verify reset-analysis returns 404 on archived record, and status=active|archived|all
    const softDelB = await fetch(`${baseUrl}/api/competitors/${resetBJson.item.id}`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    assert.equal(softDelB.status, 200);
    const softDelBJson = (await softDelB.json()) as { id: string; deleted: boolean; mode: string };
    assert.equal(softDelBJson.deleted, true);
    assert.equal(softDelBJson.mode, 'soft');

    const resetArchivedRes = await fetch(`${baseUrl}/api/competitors/${resetBJson.item.id}/reset-analysis`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(resetArchivedRes.status, 404);

    const invalidStatusRes = await fetch(`${baseUrl}/api/competitors?status=bogus`, {
      headers: { cookie: cookieHeader },
    });
    assert.equal(invalidStatusRes.status, 400);

    const activeList = (await (
      await fetch(`${baseUrl}/api/competitors?status=active`, { headers: { cookie: cookieHeader } })
    ).json()) as { items: Array<{ id: string; deletedAt: string | null }> };
    assert.equal(activeList.items.length, 1);
    assert.equal(activeList.items[0].id, resetAJson.item.id);
    assert.equal(activeList.items[0].deletedAt, null);

    const archivedList = (await (
      await fetch(`${baseUrl}/api/competitors?status=archived`, { headers: { cookie: cookieHeader } })
    ).json()) as { items: Array<{ id: string; deletedAt: string | null }> };
    assert.equal(archivedList.items.length, 1);
    assert.equal(archivedList.items[0].id, resetBJson.item.id);
    assert.ok(archivedList.items[0].deletedAt);

    const allList = (await (
      await fetch(`${baseUrl}/api/competitors?status=all`, { headers: { cookie: cookieHeader } })
    ).json()) as { items: Array<{ id: string; deletedAt: string | null }> };
    assert.equal(allList.items.length, 2);
    assert.equal(allList.items[0].deletedAt, null);
    assert.ok(allList.items[1].deletedAt);

    // 4. Create active record C with same (kuaishou, custom-ext-b) -> restore B triggers 409 conflict
    const formC = new FormData();
    formC.set('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'demo-c.mp4');
    formC.set('title', '冲突占用视频');
    formC.set('platform', 'kuaishou');
    formC.set('external_video_id', 'custom-ext-b');
    const createCRes = await fetch(`${baseUrl}/api/competitors`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
      body: formC,
    });
    assert.equal(createCRes.status, 201);
    const createdC = (await createCRes.json()) as { item: { id: string } };

    const conflictRestoreRes = await fetch(`${baseUrl}/api/competitors/${resetBJson.item.id}/restore`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(conflictRestoreRes.status, 409);

    // Hard delete active record C using ?hard=true, then restore B succeeds and clears deleted_at / delete_user_id
    const hardDelCRes = await fetch(`${baseUrl}/api/competitors/${createdC.item.id}?hard=true`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    assert.equal(hardDelCRes.status, 200);
    const hardDelCJson = (await hardDelCRes.json()) as { id: string; deleted: boolean; mode: string };
    assert.equal(hardDelCJson.id, createdC.item.id);
    assert.equal(hardDelCJson.deleted, true);
    assert.equal(hardDelCJson.mode, 'hard');

    const restoreBRes = await fetch(`${baseUrl}/api/competitors/${resetBJson.item.id}/restore`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(restoreBRes.status, 200);
    const restoreBJson = (await restoreBRes.json()) as { item: { id: string; deletedAt: string | null } };
    assert.equal(restoreBJson.item.deletedAt, null);
    assert.equal(pg.rows.get(resetBJson.item.id)?.delete_user_id, null);

    // 5. Soft delete B again, then hard delete archived record via /permanent; repeating returns 404
    await fetch(`${baseUrl}/api/competitors/${resetBJson.item.id}`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    const permDelBRes = await fetch(`${baseUrl}/api/competitors/${resetBJson.item.id}/permanent`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    assert.equal(permDelBRes.status, 200);
    const permDelBJson = (await permDelBRes.json()) as { id: string; deleted: boolean; mode: string };
    assert.equal(permDelBJson.deleted, true);
    assert.equal(permDelBJson.mode, 'hard');

    const repeatHardDelRes = await fetch(`${baseUrl}/api/competitors/${resetBJson.item.id}/permanent`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    assert.equal(repeatHardDelRes.status, 404);

    // Also verify ?hard=1 on active record A works
    const hardDelARes = await fetch(`${baseUrl}/api/competitors/${resetAJson.item.id}?hard=1`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    assert.equal(hardDelARes.status, 200);
    const remaining = (await (
      await fetch(`${baseUrl}/api/competitors?status=all`, { headers: { cookie: cookieHeader } })
    ).json()) as { items: unknown[] };
    assert.equal(remaining.items.length, 0);
  } finally {
    if (apiServer) {
      await new Promise<void>((r) => apiServer!.close(() => r()));
    }
    await new Promise<void>((r) => fmServer.close(() => r()));
    await rm(workDir, { recursive: true, force: true });
  }
});
