import { validateHeaderValue } from 'node:http';

export interface DatabasePoolConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean | { rejectUnauthorized: boolean };
  options?: string;
}

export interface AppConfig {
  port: number;
  basePath: string;
  database: DatabasePoolConfig;
  adminPassword?: string;
  fileManager: {
    baseUrl: string;
    internalAppId: string;
    internalAppSecret: string;
    secretKey: Buffer;
    userId: string;
  };
  obs: {
    endpoint?: string;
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

export function parseBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '/') {
    return '';
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('\\') ||
    /[\s\p{Cc}]/u.test(trimmed)
  ) {
    throw new ConfigError(
      'BASE_PATH must be a clean URL path prefix without "..", "//", "?", "#", "\\", whitespace, or control characters',
    );
  }
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const normalized = withLeading.replace(/\/+$/, '');
  return normalized === '/' ? '' : normalized;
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

function parseOptionalBoolean(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  return parseBoolean(raw, false, name);
}

function parsePortValue(raw: string | undefined, defaultValue: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new ConfigError(`${name} must be an integer between 1 and 65535`);
  }
  return parsed;
}

interface ParsedUrlDatabase {
  host: string;
  port: number;
  database: string;
  user?: string;
  password?: string;
  ssl?: boolean | { rejectUnauthorized: boolean };
  options?: string;
}

const PG_SCHEMA_IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]{0,62}$/u;

export function parseDatabaseSchema(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const value = raw.trim();
  if (!PG_SCHEMA_IDENTIFIER_REGEX.test(value)) {
    throw new ConfigError(
      'DATABASE_SCHEMA must be a valid PostgreSQL identifier matching /^[a-z_][a-z0-9_]{0,62}$/',
    );
  }
  return value;
}

function resolveDatabaseOptions(schema: string | undefined, urlOptions: string | undefined): string | undefined {
  if (!schema) {
    return urlOptions || undefined;
  }
  const searchPathOption = `-c search_path=${schema},public`;
  if (!urlOptions) {
    return searchPathOption;
  }
  const withoutSearchPath = urlOptions
    .replace(/(?:-c\s*|--)?search_path\s*=\s*(?:"[^"]*"|'[^']*'|[^\s]+)/giu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return withoutSearchPath ? `${withoutSearchPath} ${searchPathOption}` : searchPathOption;
}

function safeDecodeComponent(value: string, fieldName: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ConfigError(`DATABASE_URL contains invalid percent-encoding in ${fieldName}`);
  }
}

function parseDatabaseUrl(rawUrl: string): ParsedUrlDatabase {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ConfigError(
      'DATABASE_URL must be a valid postgres:// or postgresql:// URL (if your password contains special characters, omit it from DATABASE_URL and set DB_USER / DB_PASSWORD)',
    );
  }

  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new ConfigError('DATABASE_URL must use postgres:// or postgresql:// protocol');
  }

  const rawHost = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  const host = safeDecodeComponent(rawHost, 'host').trim();
  if (!host) {
    throw new ConfigError('DATABASE_URL must include a database host');
  }

  const port = parsePortValue(url.port || undefined, 5432, 'DATABASE_URL port');

  const rawDb = url.pathname.replace(/^\/+/, '');
  const database = safeDecodeComponent(rawDb, 'database').trim();
  if (!database) {
    throw new ConfigError('DATABASE_URL must include a database name in the path');
  }

  const user = url.username ? safeDecodeComponent(url.username, 'username').trim() : undefined;
  const password = url.password ? safeDecodeComponent(url.password, 'password') : undefined;

  let ssl: boolean | { rejectUnauthorized: boolean } | undefined;
  const sslMode = url.searchParams.get('sslmode')?.trim().toLowerCase();
  const sslFlag = url.searchParams.get('ssl')?.trim().toLowerCase();
  if (sslMode) {
    if (sslMode === 'disable') {
      ssl = false;
    } else if (sslMode === 'no-verify' || sslMode === 'allow') {
      ssl = { rejectUnauthorized: false };
    } else if (['require', 'prefer', 'verify-ca', 'verify-full'].includes(sslMode)) {
      ssl = true;
    } else {
      throw new ConfigError(`Unsupported DATABASE_URL sslmode "${sslMode}"`);
    }
  } else if (sslFlag !== undefined) {
    if (sslFlag === 'true' || sslFlag === '1') {
      ssl = true;
    } else if (sslFlag === 'false' || sslFlag === '0') {
      ssl = false;
    } else {
      throw new ConfigError('DATABASE_URL ssl query parameter must be true or false');
    }
  }

  const rawOptions = url.searchParams.get('options')?.trim();
  const options = rawOptions ? rawOptions : undefined;

  return {
    host,
    port,
    database,
    ...(user ? { user } : {}),
    ...(password !== undefined && password.length > 0 ? { password } : {}),
    ...(ssl !== undefined ? { ssl } : {}),
    ...(options ? { options } : {}),
  };
}

export function loadDatabaseConfig(env: Record<string, string | undefined>): DatabasePoolConfig {
  const databaseUrl = (env.DATABASE_URL ?? '').trim();
  const envHost = (env.DB_HOST ?? '').trim();
  const envName = (env.DB_NAME ?? '').trim();
  const envUser = (env.DB_USER ?? '').trim();
  const envPassword = env.DB_PASSWORD;
  const envSsl = parseOptionalBoolean(env.DB_SSL, 'DB_SSL');
  const envSchema = parseDatabaseSchema(env.DATABASE_SCHEMA);

  if (!databaseUrl && (!envHost || !envName)) {
    throw new ConfigError(
      'Database configuration is required: provide DATABASE_URL (with optional DB_USER/DB_PASSWORD) or DB_HOST and DB_NAME',
    );
  }

  const parsedUrl = databaseUrl ? parseDatabaseUrl(databaseUrl) : undefined;

  const host = envHost || parsedUrl?.host || '';
  const port = env.DB_PORT?.trim()
    ? parsePortValue(env.DB_PORT, 5432, 'DB_PORT')
    : (parsedUrl?.port ?? 5432);
  const database = envName || parsedUrl?.database || '';
  const user = envUser || parsedUrl?.user || '';
  const hasEnvPassword = envPassword !== undefined && envPassword.length > 0;
  const password = hasEnvPassword ? envPassword : (parsedUrl?.password ?? '');
  const ssl = envSsl !== undefined ? envSsl : parsedUrl?.ssl;
  const options = resolveDatabaseOptions(envSchema, parsedUrl?.options);

  if (!host) {
    throw new ConfigError('Database host is required (set DATABASE_URL or DB_HOST)');
  }
  if (!database) {
    throw new ConfigError('Database name is required (set DATABASE_URL or DB_NAME)');
  }
  if (!user) {
    throw new ConfigError('Database user is required (set DB_USER or include username in DATABASE_URL)');
  }
  if (!password) {
    throw new ConfigError('Database password is required (set DB_PASSWORD or include password in DATABASE_URL)');
  }

  return {
    host,
    port,
    database,
    user,
    password,
    ...(ssl !== undefined ? { ssl } : {}),
    ...(options !== undefined ? { options } : {}),
  };
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const database = loadDatabaseConfig(env);

  const baseUrl = parseOrigin(env.FILE_MANAGER_BASE_URL?.trim() || 'http://inner-elb:5010', 'FILE_MANAGER_BASE_URL');
  const internalAppId = parseInternalAppId(env.FILE_MANAGER_INTERNAL_APP_ID);
  const internalAppSecret = (env.FILE_MANAGER_INTERNAL_APP_SECRET ?? '').trim();
  const secretKey = decodeBase64Secret(internalAppSecret);
  const userId = parseUserId(env.FILE_MANAGER_USER_ID);

  const endpoint = (env.OBS_ENDPOINT ?? '').trim() || undefined;
  const bucket = (env.OBS_BUCKET ?? '').trim();
  if (!bucket) {
    throw new ConfigError('OBS_BUCKET is required');
  }
  const region = (env.OBS_REGION ?? '').trim() || 'cn-north-4';
  const pathStyle = parseBoolean(env.OBS_PATH_STYLE, true, 'OBS_PATH_STYLE');
  const caBundle = (env.OBS_CA_BUNDLE ?? '').trim() || undefined;
  const adminPassword = (env.ADMIN_PASSWORD ?? '').trim() || undefined;

  return {
    port: parsePortValue(env.PORT, 3800, 'PORT'),
    basePath: parseBasePath(env.BASE_PATH),
    database,
    ...(adminPassword ? { adminPassword } : {}),
    fileManager: {
      baseUrl,
      internalAppId,
      internalAppSecret,
      secretKey,
      userId,
    },
    obs: {
      ...(endpoint ? { endpoint } : {}),
      bucket,
      region,
      pathStyle,
      ...(caBundle ? { caBundle } : {}),
    },
  };
}
