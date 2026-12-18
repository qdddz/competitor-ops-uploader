import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { PresignedUploadTarget } from './file-manager.js';
import { computeFileSha256 } from './media.js';

export interface ObsUploaderConfig {
  timeoutSeconds?: number;
  fetchImpl?: typeof fetch;
  requestUploadUrl: (fileSha256: string, fileName: string) => Promise<PresignedUploadTarget>;
}

export interface StorageUploadFileParams {
  filePath: string;
  fileName: string;
  contentType: string;
  sha256?: string;
}

export class ObsStorageError extends Error {
  constructor(message: string, readonly statusCode = 0, readonly code?: string) {
    super(message);
    this.name = 'ObsStorageError';
  }
}

function redactObsText(value: string): string {
  return value
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, '[redacted-url]')
    .replace(
      /\b(?:authorization|x-amz-security-token|x-obs-security-token|security[_-]?token|access[_-]?key(?:[_-]?id)?|awsaccesskeyid|secret(?:[_-]?access)?[_-]?key|signature|credential)\b\s*[:=]\s*\S+/giu,
      '[redacted-secret]',
    )
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, 500);
}

async function readBoundedErrorText(response: Response, limit = 2048): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, limit);
  } catch {
    return '';
  }
}

export interface StorageUploader {
  uploadFile(params: StorageUploadFileParams): Promise<{ etag?: string; key: string }>;
  deleteObject(key: string): Promise<void>;
  close(): void;
}

export class ObsStorageUploader implements StorageUploader {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: ObsUploaderConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async uploadFile(params: StorageUploadFileParams): Promise<{ etag?: string; key: string }> {
    const fileStats = await stat(params.filePath);
    const sha256 = params.sha256 ?? (await computeFileSha256(params.filePath));
    const target = await this.config.requestUploadUrl(sha256, params.fileName);

    const signal = AbortSignal.timeout((this.config.timeoutSeconds ?? 120) * 1000);
    const stream = createReadStream(params.filePath);

    const requestInit: RequestInit & { duplex: 'half' } = {
      method: 'PUT',
      duplex: 'half',
      signal,
      headers: {
        'content-type': params.contentType,
        'content-length': String(fileStats.size),
      },
      body: stream as unknown as BodyInit,
    };

    let response: Response;
    try {
      response = await this.fetchImpl(target.uploadUrl, requestInit);
    } catch (err) {
      stream.destroy();
      if (signal.aborted) {
        throw new ObsStorageError('OBS 上传超时');
      }
      const msg = err instanceof Error ? redactObsText(err.message) : 'network error';
      throw new ObsStorageError(`OBS 上传失败: ${msg}`);
    }

    if (response.status < 200 || response.status >= 300) {
      const bodyText = await readBoundedErrorText(response);
      const redacted = redactObsText(bodyText);
      const detail = redacted ? `: ${redacted}` : '';
      throw new ObsStorageError(`OBS 上传失败 (HTTP ${response.status})${detail}`, response.status);
    }

    await response.body?.cancel().catch(() => undefined);
    const etag = response.headers.get('etag') ?? undefined;
    return {
      ...(etag ? { etag } : {}),
      key: target.key,
    };
  }

  async deleteObject(key: string): Promise<void> {
    console.warn(`[obs-client] skip deleteObject for content-addressed key: ${redactObsText(key)}`);
  }

  close(): void {}
}
