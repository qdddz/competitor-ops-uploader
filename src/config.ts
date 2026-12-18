import { validateHeaderValue } from 'node:http';

export interface AppConfig {
  port: number;
  databaseUrl: string;
  adminPassword?: string;
  fileManager: {
    baseUrl: string;
    internalAppId: string;
    internalAppSecret: string;
    secretKey: Buffer;
    userId: string;
  };
  obs: {
    endpoint: string;
    bucket: string;
    region: string;
    pathStyle: boolean;
    caBundle?: string;
  };
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function decodeBase64Secret(raw: string | undefined): Buffer {
  const value = (raw ?? '').trim();
  if (!value) {
    throw new ConfigError('FILE_MANAGER_INTERNAL_APP_SECRET is required and must not be blank');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value) || value.length % 4 === 1) {
    throw new ConfigError('FILE_MANAGER_INTERNAL_APP_SECRET must be valid standard Base64');
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 0) {
    throw new ConfigError('FILE_MANAGER_INTERNAL_APP_SECRET must not decode to empty bytes');
  }
  return decoded;
}

function parseOrigin(raw: string | undefined, name: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || !/^https?:\/\/[^/@?#\\\s\p{Cc}]+\/?$/iu.test(trimmed) || !URL.canParse(trimmed)) {
    throw new ConfigError(`${name} must be a valid HTTP(S) origin (e.g. https://example.com)`);
  }
  const url = new URL(trimmed);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new ConfigError(`${name} must be a pure HTTP(S) origin without path, query, or credentials`);
  }
  return url.origin;
}

function parseInternalAppId(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (!value) {
    throw new ConfigError('FILE_MANAGER_INTERNAL_APP_ID is required');
  }
  if (value.includes('_')) {
    throw new ConfigError('FILE_MANAGER_INTERNAL_APP_ID must not contain "_"');
  }
  try {
    validateHeaderValue('appId', value);
  } catch {
    throw new ConfigError('FILE_MANAGER_INTERNAL_APP_ID contains invalid HTTP header characters');
  }
  return value;
}

function parseUserId(raw: string | undefined): string {
  const value = (raw ?? '').trim() || 'aigc-service';
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(value)) {
    throw new ConfigError('FILE_MANAGER_USER_ID must be 1..64 characters of [A-Za-z0-9_-]');
  }
  return value;
}

function parseBoolean(raw: string | undefined, defaultValue: boolean, name: string): boolean {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new ConfigError(`${name} must be "true" or "false"`);
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return 3800;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new ConfigError('PORT must be an integer between 1 and 65535');
  }
  return parsed;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const databaseUrl = (env.DATABASE_URL ?? '').trim();
  if (!databaseUrl) {
    throw new ConfigError('DATABASE_URL is required');
  }

  const baseUrl = parseOrigin(env.FILE_MANAGER_BASE_URL?.trim() || 'http://inner-elb:5010', 'FILE_MANAGER_BASE_URL');
  const internalAppId = parseInternalAppId(env.FILE_MANAGER_INTERNAL_APP_ID);
  const internalAppSecret = (env.FILE_MANAGER_INTERNAL_APP_SECRET ?? '').trim();
  const secretKey = decodeBase64Secret(internalAppSecret);
  const userId = parseUserId(env.FILE_MANAGER_USER_ID);

  const endpoint = parseOrigin(env.OBS_ENDPOINT, 'OBS_ENDPOINT');
  const bucket = (env.OBS_BUCKET ?? '').trim();
  if (!bucket) {
    throw new ConfigError('OBS_BUCKET is required');
  }
  const region = (env.OBS_REGION ?? '').trim() || 'cn-north-4';
  const pathStyle = parseBoolean(env.OBS_PATH_STYLE, true, 'OBS_PATH_STYLE');
  const caBundle = (env.OBS_CA_BUNDLE ?? '').trim() || undefined;
  const adminPassword = (env.ADMIN_PASSWORD ?? '').trim() || undefined;

  return {
    port: parsePort(env.PORT),
    databaseUrl,
    ...(adminPassword ? { adminPassword } : {}),
    fileManager: {
      baseUrl,
      internalAppId,
      internalAppSecret,
      secretKey,
      userId,
    },
    obs: {
      endpoint,
      bucket,
      region,
      pathStyle,
      ...(caBundle ? { caBundle } : {}),
    },
  };
}
