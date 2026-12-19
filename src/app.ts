import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Busboy from 'busboy';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { parseBasePath } from './config.js';
import { AdminAuth, SESSION_COOKIE_NAME } from './lib/auth.js';
import { FileManagerError, type FileManagerClient } from './lib/file-manager.js';
import {
  MAX_COVER_BYTES,
  MAX_VIDEO_BYTES,
  MediaValidationError,
  checkMediaTools,
  extractCoverFromVideo,
  probeAndValidateVideo,
  streamToTempFileWithLimit,
  validateUploadedCover,
} from './lib/media.js';
import { ObsStorageError, type StorageUploader } from './lib/obs-client.js';
import {
  CompetitorRepository,
  RepositoryConflictError,
  RepositoryNotFoundError,
  type CompetitorListStatus,
  type CompetitorVideoRecord,
} from './lib/repository.js';
import { generateUlid, isValidUlid } from './lib/ulid.js';
import {
  InputValidationError,
  parseCreateCompetitorInput,
  parseUpdateCompetitorInput,
} from './lib/validation.js';

export interface AppDependencies {
  repository: Pick<
    CompetitorRepository,
    | 'ping'
    | 'listPresets'
    | 'createPreset'
    | 'updatePreset'
    | 'softDeletePreset'
    | 'resetAnalysisId'
    | 'restorePreset'
    | 'hardDeletePreset'
  >;
  fileManager: Pick<FileManagerClient, 'requestUploadUrl' | 'resolveTempAccessUrls'>;
  storage: Pick<StorageUploader, 'uploadFile' | 'deleteObject'>;
  auth: AdminAuth;
  basePath?: string;
  publicDir?: string;
  checkMediaToolsFn?: typeof checkMediaTools;
  probeVideoFn?: typeof probeAndValidateVideo;
  validateCoverFn?: typeof validateUploadedCover;
  extractCoverFn?: typeof extractCoverFromVideo;
}

interface ParsedMultipartUpload {
  fields: Record<string, string>;
  video?: { path: string; sizeBytes: number; sha256: string };
  cover?: { path: string; sizeBytes: number };
}

function parseMultipartUpload(req: Request, tempDir: string): Promise<ParsedMultipartUpload> {
  return new Promise((resolvePromise, rejectPromise) => {
    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      rejectPromise(new InputValidationError('请求必须使用 multipart/form-data 格式'));
      return;
    }

    let busboy: Busboy.Busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: {
          fields: 40,
          fieldSize: 32 * 1024,
          files: 2,
          fileSize: MAX_VIDEO_BYTES,
        },
      });
    } catch {
      rejectPromise(new InputValidationError('无法解析 multipart 请求头'));
      return;
    }

    const fields: Record<string, string> = {};
    const fileTasks: Promise<void>[] = [];
    let videoInfo: { path: string; sizeBytes: number; sha256: string } | undefined;
    let coverInfo: { path: string; sizeBytes: number } | undefined;
    let aborted = false;

    const fail = (err: Error) => {
      if (aborted) return;
      aborted = true;
      req.unpipe(busboy);
      rejectPromise(err);
    };

    busboy.on('field', (name, value) => {
      fields[name] = value;
    });

    busboy.on('file', (fieldName, fileStream, info) => {
      if (aborted) {
        fileStream.resume();
        return;
      }

      if (fieldName === 'video') {
        if (videoInfo) {
          fileStream.resume();
          fail(new InputValidationError('每次只能上传一个视频文件'));
          return;
        }
        if (!info.filename) {
          fileStream.resume();
          return;
        }
        const targetPath = join(tempDir, 'upload.mp4');
        const task = streamToTempFileWithLimit(
          fileStream,
          targetPath,
          MAX_VIDEO_BYTES,
          `视频大小不能超过 ${MAX_VIDEO_BYTES.toLocaleString('en-US')} 字节（50 MB）`,
        ).then((res) => {
          videoInfo = { path: targetPath, sizeBytes: res.sizeBytes, sha256: res.sha256 };
        });
        fileTasks.push(task);
        task.catch(fail);
        return;
      }

      if (fieldName === 'cover') {
        if (coverInfo) {
          fileStream.resume();
          fail(new InputValidationError('每次只能上传一张封面图'));
          return;
        }
        if (!info.filename) {
          fileStream.resume();
          return;
        }
        const targetPath = join(tempDir, 'upload.cover');
        const task = streamToTempFileWithLimit(
          fileStream,
          targetPath,
          MAX_COVER_BYTES,
          '封面图片不能超过 10 MB',
        ).then((res) => {
          coverInfo = { path: targetPath, sizeBytes: res.sizeBytes };
        });
        fileTasks.push(task);
        task.catch(fail);
        return;
      }

      fileStream.resume();
      fail(new InputValidationError(`不支持的文件字段: ${fieldName}`));
    });

    busboy.on('filesLimit', () => {
      fail(new InputValidationError('上传文件数量超出限制（最多视频 + 封面共 2 个文件）'));
    });

    busboy.on('fieldsLimit', () => {
      fail(new InputValidationError('表单字段数量超出限制'));
    });

    busboy.on('error', (err: Error) => {
      fail(new InputValidationError(`上传流解析失败: ${err.message}`));
    });

    req.on('aborted', () => {
      fail(new InputValidationError('客户端中断了上传连接', 499));
    });

    busboy.on('finish', async () => {
      if (aborted) return;
      try {
        await Promise.all(fileTasks);
        resolvePromise({
          fields,
          ...(videoInfo ? { video: videoInfo } : {}),
          ...(coverInfo ? { cover: coverInfo } : {}),
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error('文件接收失败'));
      }
    });

    req.pipe(busboy);
  });
}

function isManagedObjectKey(key: string | null): key is string {
  if (typeof key !== 'string' || key.length === 0) return false;
  if (key.includes('..') || /\p{Cc}/u.test(key)) return false;
  return key.startsWith('vgee/competitor/') || key.startsWith('mcp-files/');
}

function resolveItemPreviewUrl(key: string | null, signedUrls: Map<string, string>): string | null {
  if (!key) return null;
  if (/^https?:\/\//iu.test(key)) return key;
  return signedUrls.get(key) ?? null;
}

function parseListStatusQuery(raw: unknown): CompetitorListStatus {
  if (raw === undefined || raw === '') {
    return 'active';
  }
  if (raw === 'active' || raw === 'archived' || raw === 'all') {
    return raw;
  }
  throw new InputValidationError('无效的 status 参数，仅支持 active / archived / all');
}

function parseUlidParam(raw: unknown): string {
  const id = String(raw ?? '').trim();
  if (!isValidUlid(id)) {
    throw new InputValidationError('无效的竞品 ID 格式');
  }
  return id;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  const basePath = parseBasePath(deps.basePath);
  const publicDir = deps.publicDir ?? resolve(process.cwd(), 'public');
  const mediaToolsChecker = deps.checkMediaToolsFn ?? checkMediaTools;
  const probeVideo = deps.probeVideoFn ?? probeAndValidateVideo;
  const validateCover = deps.validateCoverFn ?? validateUploadedCover;
  const extractCover = deps.extractCoverFn ?? extractCoverFromVideo;

  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  const sendHealthz = (_req: Request, res: Response) => {
    res.status(200).json({
      ok: true,
      service: 'competitor-ops-uploader',
      timestamp: new Date().toISOString(),
    });
  };

  // Always expose /healthz at root for Dockerfile HEALTHCHECK and K8s probes.
  app.get('/healthz', sendHealthz);

  const router = express.Router();

  router.get('/healthz', sendHealthz);

  router.get('/api/auth/me', (req, res) => {
    res.status(200).json({
      authEnabled: deps.auth.isEnabled(),
      authenticated: deps.auth.isAuthenticated(req),
    });
  });

  router.post('/api/login', (req, res) => {
    if (!deps.auth.isEnabled()) {
      res.status(200).json({ ok: true, authEnabled: false, authenticated: true });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password || !deps.auth.verifyPassword(password)) {
      res.status(401).json({ error: '管理口令不正确' });
      return;
    }
    const token = deps.auth.createSessionToken();
    const isHttps = req.secure || req.get('x-forwarded-proto') === 'https';
    // Keep Cookie Path=/ so outer reverse-proxy prefixes (e.g. /vgee/poc-uploader/) still send the session cookie.
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttps,
      path: '/',
      maxAge: 12 * 60 * 60 * 1000,
    });
    res.status(200).json({ ok: true, authEnabled: true, authenticated: true });
  });

  router.post('/api/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    res.status(200).json({ ok: true });
  });

  router.get('/api/status', deps.auth.requireAuth, async (_req, res) => {
    const [db, fm, media] = await Promise.all([
      deps.repository.ping(),
      (async () => {
        const started = performance.now();
        try {
          await deps.fileManager.requestUploadUrl('0'.repeat(64), 'probe.mp4');
          return {
            ok: true,
            latencyMs: Math.round(performance.now() - started),
            uploadMode: 'presigned' as const,
          };
        } catch (err) {
          return {
            ok: false,
            latencyMs: Math.round(performance.now() - started),
            error: err instanceof Error ? err.message : 'FileManager 预签名上传地址获取失败',
          };
        }
      })(),
      mediaToolsChecker(),
    ]);

    res.status(200).json({
      ok: db.ok && fm.ok && media.ok,
      db,
      fileManager: fm,
      media,
    });
  });

  const attachPreviewUrls = async (rows: CompetitorVideoRecord[]) => {
    const objectKeys: string[] = [];
    for (const row of rows) {
      if (isManagedObjectKey(row.videoObjectKey)) objectKeys.push(row.videoObjectKey);
      if (isManagedObjectKey(row.coverObjectKey)) objectKeys.push(row.coverObjectKey);
    }

    let resolved: { ok: boolean; urls: Map<string, string>; error?: string };
    try {
      resolved = await deps.fileManager.resolveTempAccessUrls(objectKeys, 900);
    } catch (err) {
      resolved = {
        ok: false,
        urls: new Map<string, string>(),
        error: err instanceof Error ? err.message : 'FileManager 临时地址换取失败',
      };
    }

    const items = rows.map((row) => ({
      ...row,
      videoPreviewUrl: resolveItemPreviewUrl(row.videoObjectKey, resolved.urls),
      coverPreviewUrl: resolveItemPreviewUrl(row.coverObjectKey, resolved.urls),
    }));

    return { items, resolved };
  };

  router.get('/api/competitors', deps.auth.requireAuth, async (req, res, next) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const platform = typeof req.query.platform === 'string' ? req.query.platform : undefined;
      const status = parseListStatusQuery(req.query.status);
      const rows = await deps.repository.listPresets({ q, platform, status });
      const { items, resolved } = await attachPreviewUrls(rows);

      res.status(200).json({
        items,
        previewStatus: {
          ok: resolved.ok,
          ...(resolved.error ? { error: resolved.error } : {}),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/competitors', deps.auth.requireAuth, async (req, res, next) => {
    let tempDir: string | undefined;
    const uploadedKeys: string[] = [];

    try {
      tempDir = await mkdtemp(join(tmpdir(), 'competitor-ops-'));
      const upload = await parseMultipartUpload(req, tempDir);
      if (!upload.video || upload.video.sizeBytes < 1) {
        throw new InputValidationError('请上传 MP4 视频文件');
      }

      const metadata = parseCreateCompetitorInput(upload.fields);
      const probed = await probeVideo(upload.video.path, upload.video.sha256);

      const cover = upload.cover
        ? await validateCover(upload.cover.path)
        : await extractCover(probed.filePath, probed.durationMs, tempDir);

      const id = generateUlid();
      const externalVideoId = metadata.externalVideoId ?? id;

      try {
        const videoUpload = await deps.storage.uploadFile({
          filePath: probed.filePath,
          contentType: 'video/mp4',
          fileName: 'video.mp4',
          sha256: probed.sha256,
        });
        uploadedKeys.push(videoUpload.key);

        const coverUpload = await deps.storage.uploadFile({
          filePath: cover.filePath,
          contentType: cover.contentType,
          fileName: `cover.${cover.ext}`,
        });
        uploadedKeys.push(coverUpload.key);

        const item = await deps.repository.createPreset({
          id,
          title: metadata.title,
          platform: metadata.platform,
          externalVideoId,
          videoObjectKey: videoUpload.key,
          coverObjectKey: coverUpload.key,
          videoSha256: probed.sha256,
          videoSizeBytes: probed.sizeBytes,
          durationSeconds: probed.durationSeconds,
          sourceUrl: metadata.sourceUrl,
          brandName: metadata.brandName,
          modelName: metadata.modelName,
          reason: metadata.reason,
          publishedOn: metadata.publishedOn,
          heatValue: metadata.heatValue,
          views: metadata.views,
          sortOrder: metadata.sortOrder,
        });

        res.status(201).json({
          item,
          probe: {
            durationMs: probed.durationMs,
            durationSeconds: probed.durationSeconds,
            sizeBytes: probed.sizeBytes,
            sha256: probed.sha256,
            width: probed.width ?? null,
            height: probed.height ?? null,
            coverGenerated: cover.generated,
          },
        });
      } catch (err) {
        if (uploadedKeys.length > 0) {
          await Promise.allSettled(uploadedKeys.map((key) => deps.storage.deleteObject(key)));
        }
        throw err;
      }
    } catch (err) {
      next(err);
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  router.patch('/api/competitors/:id', deps.auth.requireAuth, async (req, res, next) => {
    try {
      const id = parseUlidParam(req.params.id);
      const patch = parseUpdateCompetitorInput((req.body ?? {}) as Record<string, unknown>);
      const item = await deps.repository.updatePreset(id, patch);
      res.status(200).json({ item });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/competitors/:id/reset-analysis', deps.auth.requireAuth, async (req, res, next) => {
    try {
      const id = parseUlidParam(req.params.id);
      let newId = generateUlid();
      while (newId === id) {
        newId = generateUlid();
      }
      const { item: updated, previousId } = await deps.repository.resetAnalysisId(id, newId);
      const { items } = await attachPreviewUrls([updated]);
      res.status(200).json({
        item: items[0],
        previousId,
        message: '已重置拆解状态，刷新工作台竞品列表后点击「引用创作」即可重新拆解',
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/competitors/:id/restore', deps.auth.requireAuth, async (req, res, next) => {
    try {
      const id = parseUlidParam(req.params.id);
      const item = await deps.repository.restorePreset(id);
      res.status(200).json({ item });
    } catch (err) {
      next(err);
    }
  });

  const handleHardDelete = async (id: string, res: Response) => {
    const deleted = await deps.repository.hardDeletePreset(id);
    res.status(200).json({ ok: true, id: deleted.id, deleted: true, mode: 'hard' });
  };

  router.delete('/api/competitors/:id/permanent', deps.auth.requireAuth, async (req, res, next) => {
    try {
      const id = parseUlidParam(req.params.id);
      await handleHardDelete(id, res);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/api/competitors/:id', deps.auth.requireAuth, async (req, res, next) => {
    try {
      const id = parseUlidParam(req.params.id);
      if (req.query.hard === 'true' || req.query.hard === '1') {
        await handleHardDelete(id, res);
        return;
      }
      const deleted = await deps.repository.softDeletePreset(id);
      res.status(200).json({ ok: true, id: deleted.id, deleted: true, mode: 'soft' });
    } catch (err) {
      next(err);
    }
  });

  router.use(express.static(publicDir, { redirect: false }));
  router.get('/', (_req, res) => {
    res.sendFile(join(publicDir, 'index.html'));
  });

  if (basePath) {
    const lastSegment = basePath.slice(basePath.lastIndexOf('/') + 1);
    // Intercept exact sub-path requests without trailing slash before mounting router,
    // returning a relative Location so outer gateway prefixes (e.g. /vgee) are preserved.
    app.use((req, res, next) => {
      if ((req.method === 'GET' || req.method === 'HEAD') && req.path === basePath) {
        const queryIdx = req.originalUrl.indexOf('?');
        const query = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '';
        res.redirect(302, `${lastSegment}/${query}`);
        return;
      }
      next();
    });
    app.use(basePath, router);
  } else {
    app.use(router);
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof InputValidationError || err instanceof MediaValidationError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    if (err instanceof RepositoryConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof RepositoryNotFoundError) {
      res.status(404).json({ error: err.message });
      return;
    }
    if (err instanceof ObsStorageError || err instanceof FileManagerError) {
      res.status(502).json({ error: err.message });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'JSON 请求体格式错误' });
      return;
    }
    const message = err instanceof Error ? err.message : '服务器内部错误';
    console.error('[competitor-ops-uploader] unhandled error:', message);
    res.status(500).json({ error: '服务器处理失败，请查看容器日志' });
  });

  return app;
}
