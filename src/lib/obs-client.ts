import { createRequire } from 'node:module';
import { stat } from 'node:fs/promises';
import type { ObsTemporaryCredential } from './file-manager.js';

interface ObsCallbackResult {
  CommonMsg: {
    Status: number;
    Code?: string;
    Message?: string;
    RequestId?: string;
  };
  InterfaceResult?: {
    ETag?: string;
  };
}

interface ObsSdkInstance {
  util: { server?: string; signatureContext?: { signature: string } };
  putObject: (params: Record<string, unknown>, cb: (err: Error | null, res?: ObsCallbackResult) => void) => void;
  deleteObject: (params: Record<string, unknown>, cb: (err: Error | null, res?: ObsCallbackResult) => void) => void;
  refresh: (accessKeyId: string, secretAccessKey: string, securityToken: string | null) => void;
  close: () => void;
}

type ObsConstructor = new (config: Record<string, unknown>) => ObsSdkInstance;

const require = createRequire(import.meta.url);
const ObsClientCtor = require('esdk-obs-nodejs') as ObsConstructor;

export interface ObsUploaderConfig {
  endpoint: string;
  bucket: string;
  region: string;
  pathStyle: boolean;
  caBundle?: string;
  timeoutSeconds?: number;
  getCredentials: () => Promise<ObsTemporaryCredential>;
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
      /\b(?:authorization|x-amz-security-token|security[_-]?token|access[_-]?key(?:[_-]?id)?|secret(?:[_-]?access)?[_-]?key|signature|credential)\b\s*[:=]\s*\S+/giu,
      '[redacted-secret]',
    )
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, 500);
}

export interface StorageUploader {
  uploadFile(params: { key: string; filePath: string; contentType: string }): Promise<{ etag?: string }>;
  deleteObject(key: string): Promise<void>;
  close(): void;
}

export class ObsStorageUploader implements StorageUploader {
  private sdk?: ObsSdkInstance;

  constructor(private readonly config: ObsUploaderConfig) {}

  private ensureSdk(cred: ObsTemporaryCredential): ObsSdkInstance {
    if (!this.sdk) {
      this.sdk = new ObsClientCtor({
        access_key_id: cred.accessKeyId,
        secret_access_key: cred.secretAccessKey,
        security_token: cred.sessionToken,
        server: this.config.endpoint,
        region: this.config.region,
        path_style: this.config.pathStyle,
        signature: 'v2',
        is_signature_negotiation: false,
        ssl_verify: this.config.caBundle ?? true,
        max_retry_count: 0,
        timeout: this.config.timeoutSeconds ?? 120,
      });
    } else {
      this.sdk.refresh(cred.accessKeyId, cred.secretAccessKey, cred.sessionToken ?? null);
    }
    return this.sdk;
  }

  async uploadFile(params: { key: string; filePath: string; contentType: string }): Promise<{ etag?: string }> {
    const fileStats = await stat(params.filePath);
    const cred = await this.config.getCredentials();
    const sdk = this.ensureSdk(cred);

    return new Promise((resolve, reject) => {
      sdk.putObject(
        {
          Bucket: this.config.bucket,
          Key: params.key,
          SourceFile: params.filePath,
          ContentLength: fileStats.size,
          ContentType: params.contentType,
        },
        (err, result) => {
          if (err || !result) {
            const msg = err ? redactObsText(err.message) : 'empty OBS response';
            reject(new ObsStorageError(`OBS 上传失败: ${msg}`));
            return;
          }
          const { Status, Code, Message } = result.CommonMsg;
          if (!Number.isFinite(Status) || Status < 200 || Status >= 300 || Code) {
            const detail = Message ? `: ${redactObsText(Message)}` : '';
            reject(new ObsStorageError(`OBS 上传失败 (${Code ?? `HTTP ${Status}`})${detail}`, Status, Code));
            return;
          }
          resolve({ etag: result.InterfaceResult?.ETag });
        },
      );
    });
  }

  async deleteObject(key: string): Promise<void> {
    const cred = await this.config.getCredentials();
    const sdk = this.ensureSdk(cred);

    return new Promise((resolve, reject) => {
      sdk.deleteObject(
        {
          Bucket: this.config.bucket,
          Key: key,
        },
        (err, result) => {
          if (err || !result) {
            const msg = err ? redactObsText(err.message) : 'empty OBS response';
            reject(new ObsStorageError(`OBS 删除失败: ${msg}`));
            return;
          }
          const { Status, Code, Message } = result.CommonMsg;
          if ((!Number.isFinite(Status) || Status < 200 || Status >= 300 || Code) && Status !== 404) {
            const detail = Message ? `: ${redactObsText(Message)}` : '';
            reject(new ObsStorageError(`OBS 删除失败 (${Code ?? `HTTP ${Status}`})${detail}`, Status, Code));
            return;
          }
          resolve();
        },
      );
    });
  }

  close(): void {
    this.sdk?.close();
    this.sdk = undefined;
  }
}
