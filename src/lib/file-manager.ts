import { createHmac } from 'node:crypto';
import { decodeBase64Secret } from '../config.js';

const JWT_HEADER_B64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_BATCH_KEYS = 100;
const SINGLE_CONCURRENCY = 6;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/u;

export interface PresignedUploadTarget {
  uploadUrl: string;
  key: string;
  downloadUrl?: string;
  expiresAt?: string;
}

export interface FileManagerClientOptions {
  baseUrl: string;
  appId: string;
  appSecret: string;
  userId: string;
  obsBucket: string;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
}

export class FileManagerError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = 'FileManagerError';
  }
}

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signHs256Jwt(payload: Record<string, unknown>, secretKey: Buffer): string {
  const signingInput = `${JWT_HEADER_B64}.${encodeBase64UrlJson(payload)}`;
  const signature = createHmac('sha256', secretKey).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

/**
 * Signs JWT for FileManager internal upload endpoints (POST /v1/file/internal/resource/presigned/url):
 * payload.sub is an OBJECT { userId, appId, authType: 2 }, iat is epoch ms.
 */
export function signObsCredentialJwt(params: {
  appId: string;
  userId: string;
  secretKey: Buffer;
  iatMs?: number;
}): string {
  return signHs256Jwt(
    {
      sub: {
        userId: params.userId,
        appId: params.appId,
        authType: 2,
      },
      iat: params.iatMs ?? Date.now(),
    },
    params.secretKey,
  );
}

/**
 * Signs JWT for POST /v1/file/internal/resource/temp-access-url[/batch] (Java InternalJwtSigner.java protocol):
 * payload.sub is a JSON STRING '{"userId":"...","authType":2}', iat is epoch ms.
 */
export function signTempAccessUrlJwt(params: {
  userId: string;
  secretKey: Buffer;
  iatMs?: number;
}): string {
  return signHs256Jwt(
    {
      sub: JSON.stringify({
        userId: params.userId,
        authType: 2,
      }),
      iat: params.iatMs ?? Date.now(),
    },
    params.secretKey,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 8192 || !/^https?:\/\//iu.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    throw new FileManagerError(`FileManager responded with HTTP ${response.status}`, response.status);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    throw new FileManagerError('FileManager returned empty response body');
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
        return JSON.parse(text);
      }
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new FileManagerError('FileManager response exceeded maximum size');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export class FileManagerClient {
  private readonly baseUrl: string;
  private readonly appId: string;
  private readonly secretKey: Buffer;
  private readonly userId: string;
  private readonly obsBucket: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private readonly timeoutMs: number;

  constructor(options: FileManagerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.appId = options.appId;
    this.secretKey = decodeBase64Secret(options.appSecret);
    this.userId = options.userId || 'aigc-service';
    this.obsBucket = options.obsBucket;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  /**
   * Requests a presigned PUT upload URL from POST /v1/file/internal/resource/presigned/url.
   */
  async requestUploadUrl(
    fileSha256: string,
    fileName: string,
    expireSeconds = 3600,
  ): Promise<PresignedUploadTarget> {
    if (typeof fileSha256 !== 'string' || !SHA256_HEX_REGEX.test(fileSha256)) {
      throw new FileManagerError('Invalid file_sha256: expected 64 lowercase hex characters');
    }
    if (
      typeof fileName !== 'string' ||
      fileName.trim().length === 0 ||
      fileName.length > 255 ||
      fileName.includes('/') ||
      fileName.includes('\\') ||
      fileName.includes('..') ||
      /\p{Cc}/u.test(fileName)
    ) {
      throw new FileManagerError('Invalid file_name for presigned upload');
    }
    if (typeof expireSeconds !== 'number' || !Number.isSafeInteger(expireSeconds) || expireSeconds <= 0) {
      throw new FileManagerError('Invalid expire_seconds for presigned upload');
    }

    const started = this.nowMs();
    const signal = AbortSignal.timeout(this.timeoutMs);
    const token = signObsCredentialJwt({
      appId: this.appId,
      userId: this.userId,
      secretKey: this.secretKey,
      iatMs: started,
    });

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/file/internal/resource/presigned/url`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          appId: this.appId,
          userId: this.userId,
          token,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          file_sha256: fileSha256,
          file_name: fileName,
          expire_seconds: expireSeconds,
        }),
      });
    } catch (err) {
      if (signal.aborted) {
        throw new FileManagerError('FileManager presigned upload URL request timed out');
      }
      const msg = err instanceof Error ? err.message : 'network error';
      throw new FileManagerError(`FileManager presigned upload URL request failed: ${msg}`);
    }

    const raw = await readBoundedJson(response);
    const data = isRecord(raw) && !isRecord(raw.upload) && isRecord(raw.data) ? raw.data : raw;
    if (!isRecord(data) || !isRecord(data.upload)) {
      throw new FileManagerError('FileManager presigned upload response is malformed');
    }
    if (data.upload.method !== 'PUT') {
      throw new FileManagerError('FileManager presigned upload method must be PUT');
    }
    if (!isSafeHttpUrl(data.upload.url)) {
      throw new FileManagerError('FileManager returned invalid presigned upload URL');
    }

    const downloadUrl =
      isRecord(data.download) && isSafeHttpUrl(data.download.url) ? data.download.url : undefined;
    const expiresAt =
      typeof data.upload.expires_at === 'string' && data.upload.expires_at.trim().length > 0
        ? data.upload.expires_at
        : undefined;

    return {
      uploadUrl: data.upload.url,
      ...(downloadUrl ? { downloadUrl } : {}),
      key: `mcp-files/${this.appId}/${fileSha256}`,
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  /**
   * Resolves temporary preview URLs via POST /v1/file/internal/resource/temp-access-url/batch,
   * falling back to single-key POST /v1/file/internal/resource/temp-access-url if batch fails.
   * Never throws: returns { urls, ok, error } so list rendering is never blocked.
   */
  async resolveTempAccessUrls(
    objectKeys: string[],
    expireSeconds = 900,
  ): Promise<{ urls: Map<string, string>; ok: boolean; error?: string }> {
    const uniqueKeys = [...new Set(objectKeys.map((k) => k.trim()).filter((k) => k.length > 0))];
    if (uniqueKeys.length === 0) {
      return { urls: new Map(), ok: true };
    }

    const clampedExpire = Math.min(Math.max(1, Math.floor(expireSeconds)), 3600);
    const urls = new Map<string, string>();
    let anyResponsive = false;
    let lastError: string | undefined;

    for (let offset = 0; offset < uniqueKeys.length; offset += MAX_BATCH_KEYS) {
      const batch = uniqueKeys.slice(offset, offset + MAX_BATCH_KEYS);
      const batchResult = await this.requestBatchTempUrls(batch, clampedExpire);
      if (batchResult.ok) {
        anyResponsive = true;
        for (const [k, v] of batchResult.urls) {
          urls.set(k, v);
        }
        continue;
      }

      lastError = batchResult.error;
      const fallbackResult = await this.requestSingleTempUrlsFallback(batch, clampedExpire);
      if (fallbackResult.ok) {
        anyResponsive = true;
        for (const [k, v] of fallbackResult.urls) {
          urls.set(k, v);
        }
      } else if (fallbackResult.error) {
        lastError = fallbackResult.error;
      }
    }

    if (anyResponsive) {
      return { urls, ok: true };
    }
    return {
      urls,
      ok: false,
      error: lastError ?? '无法连接 FileManager 换取临时播放链接',
    };
  }

  private async requestBatchTempUrls(
    keys: string[],
    expireSeconds: number,
  ): Promise<{ ok: boolean; urls: Map<string, string>; error?: string }> {
    try {
      const response = await this.postTempAccessUrl('/v1/file/internal/resource/temp-access-url/batch', {
        bucket_name: this.obsBucket,
        object_keys: keys,
        expire_seconds: expireSeconds,
      });
      const json = await readBoundedJson(response);
      if (!isRecord(json) || !Array.isArray(json.data)) {
        return { ok: false, urls: new Map(), error: 'FileManager 批量换链返回格式异常' };
      }

      const requested = new Set(keys);
      const urls = new Map<string, string>();
      for (const item of json.data) {
        if (isRecord(item) && typeof item.object_key === 'string' && requested.has(item.object_key) && isSafeHttpUrl(item.url)) {
          urls.set(item.object_key, item.url);
        }
      }
      return { ok: true, urls };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'batch temp-access-url failed';
      return { ok: false, urls: new Map(), error: message };
    }
  }

  private async requestSingleTempUrlsFallback(
    keys: string[],
    expireSeconds: number,
  ): Promise<{ ok: boolean; urls: Map<string, string>; error?: string }> {
    const urls = new Map<string, string>();
    let anySuccess = false;
    let lastError: string | undefined;

    for (let offset = 0; offset < keys.length; offset += SINGLE_CONCURRENCY) {
      const slice = keys.slice(offset, offset + SINGLE_CONCURRENCY);
      const outcomes = await Promise.allSettled(
        slice.map(async (key) => {
          const response = await this.postTempAccessUrl('/v1/file/internal/resource/temp-access-url', {
            bucket_name: this.obsBucket,
            object_key: key,
            expire_seconds: expireSeconds,
          });
          if (response.status === 404) {
            return { key, url: null };
          }
          const json = await readBoundedJson(response);
          const url = isRecord(json) && isSafeHttpUrl(json.url) ? json.url : null;
          return { key, url };
        }),
      );

      for (const outcome of outcomes) {
        if (outcome.status === 'fulfilled') {
          anySuccess = true;
          if (outcome.value.url) {
            urls.set(outcome.value.key, outcome.value.url);
          }
        } else {
          lastError = outcome.reason instanceof Error ? outcome.reason.message : 'single temp-access-url failed';
        }
      }
    }

    return { ok: anySuccess, urls, ...(lastError ? { error: lastError } : {}) };
  }

  private postTempAccessUrl(path: string, body: Record<string, unknown>): Promise<Response> {
    const token = signTempAccessUrlJwt({
      userId: this.userId,
      secretKey: this.secretKey,
      iatMs: this.nowMs(),
    });
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        appId: this.appId,
        userId: this.userId,
        token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  }
}
