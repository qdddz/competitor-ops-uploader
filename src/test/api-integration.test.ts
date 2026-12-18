import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createApp } from '../app.js';
import { AdminAuth } from '../lib/auth.js';
import { FileManagerClient } from '../lib/file-manager.js';
import type { StorageUploader } from '../lib/obs-client.js';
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
          existing.deleted_at === undefined &&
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
      };
      this.rows.set(id, row);
      return { rows: [row as unknown as T], rowCount: 1 };
    }

    if (normalized.startsWith('SELECT id, app_id,')) {
      const list = [...this.rows.values()]
        .filter((r) => r.deleted_at === undefined)
        .sort((a, b) => {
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
      if (!row || row.deleted_at !== undefined) {
        return { rows: [], rowCount: 0 };
      }
      row.deleted_at = new Date();
      row.delete_user_id = actor;
      row.update_user_id = actor;
      return { rows: [{ id } as unknown as T], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE t_competitor_video SET')) {
      const id = values[0] as string;
      const row = this.rows.get(id);
      if (!row || row.deleted_at !== undefined) {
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

test('API integration: healthz, UI HTML, ADMIN_PASSWORD auth, upload/OBS-rollback, list, edit, soft-delete', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'competitor-api-test-'));
  let failTempAccessUrl = false;

  // Mock FileManager HTTP server
  const fmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/file/internal/credential/obs') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            credential: {
              access_key: 'AK_TEST',
              security_key: 'SK_TEST',
              security_token: 'ST_TEST',
            },
            cache_ttl_seconds: 300,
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

  const uploadedObjects = new Map<string, { contentType: string; size: number }>();
  const deletedObjects: string[] = [];
  const mockStorage: StorageUploader = {
    async uploadFile({ key, filePath, contentType }) {
      const buf = await readFile(filePath);
      uploadedObjects.set(key, { contentType, size: buf.length });
      return { etag: 'etag-test' };
    },
    async deleteObject(key) {
      deletedObjects.push(key);
      uploadedObjects.delete(key);
    },
    close() {},
  };

  const pg = new InMemoryPgDouble();
  const repository = new CompetitorRepository(pg);
  const fileManager = new FileManagerClient({
    baseUrl: `http://127.0.0.1:${fmPort}`,
    appId: 'aigc-service',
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
    const statusJson = (await statusRes.json()) as { ok: boolean; db: { ok: boolean }; fileManager: { ok: boolean }; media: { ok: boolean } };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.db.ok, true);
    assert.equal(statusJson.fileManager.ok, true);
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
    assert.equal(created.item.videoObjectKey, `vgee/competitor/${created.item.id}/v1/video.mp4`);
    assert.equal(created.item.coverObjectKey, `vgee/competitor/${created.item.id}/v1/cover.jpg`);
    assert.equal(created.probe.coverGenerated, true);
    assert.equal(uploadedObjects.get(created.item.videoObjectKey)?.contentType, 'video/mp4');
    assert.equal(uploadedObjects.get(created.item.coverObjectKey)?.contentType, 'image/jpeg');

    // 4. Duplicate external_video_id triggers 409 AND rolls back OBS objects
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
    assert.equal(deletedObjects.length, 2, 'OBS objects uploaded before PG conflict must be rolled back');

    // 5. List items with FileManager preview URLs and resilient fallback when FM fails
    const listRes = await fetch(`${baseUrl}/api/competitors`, { headers: { cookie: cookieHeader } });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      items: Array<{ id: string; videoPreviewUrl: string | null; coverPreviewUrl: string | null }>;
      previewStatus: { ok: boolean };
    };
    assert.equal(listJson.items.length, 1);
    assert.equal(listJson.previewStatus.ok, true);
    assert.ok(listJson.items[0].videoPreviewUrl?.includes('signed=1'));

    failTempAccessUrl = true;
    const degradedListRes = await fetch(`${baseUrl}/api/competitors`, { headers: { cookie: cookieHeader } });
    assert.equal(degradedListRes.status, 200);
    const degradedJson = (await degradedListRes.json()) as {
      items: Array<{ id: string; videoPreviewUrl: string | null }>;
      previewStatus: { ok: boolean; error?: string };
    };
    assert.equal(degradedJson.items.length, 1);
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
