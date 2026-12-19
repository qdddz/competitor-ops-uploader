import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, loadConfig, loadDatabaseConfig, parseBasePath, parseDatabaseSchema } from '../config.js';

const BASE_ENV = {
  FILE_MANAGER_INTERNAL_APP_ID: 'aigc-service',
  FILE_MANAGER_INTERNAL_APP_SECRET: 'fakeTokenKey',
  OBS_ENDPOINT: 'https://obs.cn-north-4.myhuaweicloud.com',
  OBS_BUCKET: 'my-bucket',
};

test('Mode A: DATABASE_URL without credentials + DB_USER + DB_PASSWORD preserves special characters verbatim', () => {
  const specialPassword = 'p@ss#w0rd%20?x:y/z!';
  const cfg = loadConfig({
    ...BASE_ENV,
    DATABASE_URL: 'postgres://postgres-host:5432/aigc',
    DB_USER: 'ops_user@tenant',
    DB_PASSWORD: specialPassword,
  });

  assert.deepEqual(cfg.database, {
    host: 'postgres-host',
    port: 5432,
    database: 'aigc',
    user: 'ops_user@tenant',
    password: specialPassword,
  });
  assert.equal('connectionString' in cfg.database, false);
});

test('Mode B: fully split DB_HOST / DB_PORT / DB_NAME / DB_USER / DB_PASSWORD / DB_SSL', () => {
  const cfgDefaultPort = loadDatabaseConfig({
    DB_HOST: '10.0.1.25',
    DB_NAME: 'aigc_prod',
    DB_USER: 'aigc',
    DB_PASSWORD: 'secret#123%abc',
  });
  assert.deepEqual(cfgDefaultPort, {
    host: '10.0.1.25',
    port: 5432,
    database: 'aigc_prod',
    user: 'aigc',
    password: 'secret#123%abc',
  });

  const cfgCustomSsl = loadDatabaseConfig({
    DB_HOST: 'pg.internal',
    DB_PORT: '6432',
    DB_NAME: 'aigc_prod',
    DB_USER: 'aigc',
    DB_PASSWORD: 'secret',
    DB_SSL: 'true',
  });
  assert.deepEqual(cfgCustomSsl, {
    host: 'pg.internal',
    port: 6432,
    database: 'aigc_prod',
    user: 'aigc',
    password: 'secret',
    ssl: true,
  });

  const cfgSslDisabled = loadDatabaseConfig({
    DB_HOST: 'pg.internal',
    DB_NAME: 'aigc_prod',
    DB_USER: 'aigc',
    DB_PASSWORD: 'secret',
    DB_SSL: 'false',
  });
  assert.equal(cfgSslDisabled.ssl, false);
});

test('Mode C: backward-compatible full DATABASE_URL with embedded credentials and sslmode', () => {
  const cfg = loadDatabaseConfig({
    DATABASE_URL: 'postgresql://legacy_user:p%40ss%23word@db.example.local:5439/aigc_db?sslmode=require',
  });
  assert.deepEqual(cfg, {
    host: 'db.example.local',
    port: 5439,
    database: 'aigc_db',
    user: 'legacy_user',
    password: 'p@ss#word',
    ssl: true,
  });
});

test('DB_USER and DB_PASSWORD override credentials embedded in DATABASE_URL', () => {
  const overridePass = 'New#Pass@With%Special:Chars?';
  const cfg = loadDatabaseConfig({
    DATABASE_URL: 'postgres://old_user:old_pass@postgres-host:5432/aigc?sslmode=disable',
    DB_USER: 'new_user',
    DB_PASSWORD: overridePass,
  });
  assert.deepEqual(cfg, {
    host: 'postgres-host',
    port: 5432,
    database: 'aigc',
    user: 'new_user',
    password: overridePass,
    ssl: false,
  });

  const partialOverride = loadDatabaseConfig({
    DATABASE_URL: 'postgres://kept_user:old_pass@postgres-host:5432/aigc',
    DB_PASSWORD: overridePass,
  });
  assert.equal(partialOverride.user, 'kept_user');
  assert.equal(partialOverride.password, overridePass);
});

test('Missing or invalid database configuration throws ConfigError without leaking secrets', () => {
  assert.throws(
    () => loadDatabaseConfig({}),
    (err: unknown) => err instanceof ConfigError && /DATABASE_URL|DB_HOST/.test(err.message),
  );

  assert.throws(
    () =>
      loadDatabaseConfig({
        DATABASE_URL: 'postgres://postgres-host:5432/aigc',
        DB_PASSWORD: 'super-secret-do-not-leak',
      }),
    (err: unknown) =>
      err instanceof ConfigError &&
      /user/i.test(err.message) &&
      !err.message.includes('super-secret-do-not-leak'),
  );

  assert.throws(
    () =>
      loadDatabaseConfig({
        DATABASE_URL: 'postgres://postgres-host:5432/aigc',
        DB_USER: 'aigc',
      }),
    (err: unknown) => err instanceof ConfigError && /password/i.test(err.message),
  );

  const rawLeakyUrl = 'postgres://u:super-secret-url-password@bad host:5432/aigc';
  assert.throws(
    () => loadDatabaseConfig({ DATABASE_URL: rawLeakyUrl }),
    (err: unknown) =>
      err instanceof ConfigError &&
      !err.message.includes('super-secret-url-password') &&
      !err.message.includes(rawLeakyUrl),
  );

  assert.throws(
    () =>
      loadDatabaseConfig({
        DB_HOST: 'pg-host',
        DB_NAME: 'aigc',
        DB_USER: 'u',
        DB_PASSWORD: 'secret-value-xyz',
        DB_SSL: 'maybe',
      }),
    (err: unknown) =>
      err instanceof ConfigError &&
      /DB_SSL/.test(err.message) &&
      !err.message.includes('secret-value-xyz'),
  );
});

test('OBS_ENDPOINT is optional and accepts empty, bare domain, http://, and https:// values', () => {
  const minEnv = {
    FILE_MANAGER_INTERNAL_APP_ID: 'aigc-service',
    FILE_MANAGER_INTERNAL_APP_SECRET: 'fakeTokenKey',
    OBS_BUCKET: 'my-bucket',
    DATABASE_URL: 'postgres://user:pass@postgres-host:5432/aigc',
  };

  const omitted = loadConfig(minEnv);
  assert.equal(omitted.obs.endpoint, undefined);

  const blank = loadConfig({ ...minEnv, OBS_ENDPOINT: '   ' });
  assert.equal(blank.obs.endpoint, undefined);

  const bareDomain = loadConfig({ ...minEnv, OBS_ENDPOINT: 'obs.cn-north-4.myhuaweicloud.com' });
  assert.equal(bareDomain.obs.endpoint, 'obs.cn-north-4.myhuaweicloud.com');

  const httpEndpoint = loadConfig({ ...minEnv, OBS_ENDPOINT: 'http://obs.internal:9000/custom' });
  assert.equal(httpEndpoint.obs.endpoint, 'http://obs.internal:9000/custom');

  const httpsEndpoint = loadConfig({ ...minEnv, OBS_ENDPOINT: 'https://obs.cn-north-4.myhuaweicloud.com' });
  assert.equal(httpsEndpoint.obs.endpoint, 'https://obs.cn-north-4.myhuaweicloud.com');
});

test('parseBasePath and loadConfig normalize BASE_PATH and reject unsafe values', () => {
  const minEnv = {
    FILE_MANAGER_INTERNAL_APP_ID: 'aigc-service',
    FILE_MANAGER_INTERNAL_APP_SECRET: 'fakeTokenKey',
    OBS_BUCKET: 'my-bucket',
    DATABASE_URL: 'postgres://user:pass@postgres-host:5432/aigc',
  };

  assert.equal(parseBasePath(undefined), '');
  assert.equal(parseBasePath(''), '');
  assert.equal(parseBasePath('   '), '');
  assert.equal(parseBasePath('/'), '');
  assert.equal(parseBasePath(' / '), '');
  assert.equal(parseBasePath('poc-uploader'), '/poc-uploader');
  assert.equal(parseBasePath('/poc-uploader/'), '/poc-uploader');
  assert.equal(parseBasePath(' /a/b/ '), '/a/b');

  assert.equal(loadConfig(minEnv).basePath, '');
  assert.equal(loadConfig({ ...minEnv, BASE_PATH: '/' }).basePath, '');
  assert.equal(loadConfig({ ...minEnv, BASE_PATH: '/poc-uploader/' }).basePath, '/poc-uploader');

  for (const invalid of [
    '../etc',
    '/poc/../admin',
    '/poc//sub',
    '//',
    '/poc?tab=1',
    '/poc#hash',
    '/poc\\sub',
    '/poc uploader',
    '/poc\tuploader',
    '/poc\u0007',
  ]) {
    assert.throws(
      () => parseBasePath(invalid),
      (err: unknown) => err instanceof ConfigError && /BASE_PATH/.test(err.message),
      `Expected ConfigError for invalid BASE_PATH=${JSON.stringify(invalid)}`,
    );
    assert.throws(
      () => loadConfig({ ...minEnv, BASE_PATH: invalid }),
      (err: unknown) => err instanceof ConfigError,
    );
  }
});

test('DATABASE_SCHEMA and DATABASE_URL ?options= configure pg Pool options and reject invalid schema identifiers', () => {
  const minEnv = {
    FILE_MANAGER_INTERNAL_APP_ID: 'aigc-service',
    FILE_MANAGER_INTERNAL_APP_SECRET: 'fakeTokenKey',
    OBS_BUCKET: 'my-bucket',
  };

  // 1. DATABASE_SCHEMA alone sets -c search_path=<schema>,public
  const withSchema = loadConfig({
    ...minEnv,
    DATABASE_URL: 'postgres://user:pass@postgres-host:5432/aigc',
    DATABASE_SCHEMA: 'aigc_creation_service',
  });
  assert.equal(withSchema.database.options, '-c search_path=aigc_creation_service,public');

  // 2. DATABASE_URL ?options= passthrough when DATABASE_SCHEMA is unset
  const withUrlOptions = loadDatabaseConfig({
    DATABASE_URL:
      'postgres://user:pass@postgres-host:5432/aigc?options=-csearch_path%3Daigc_creation_service%2Cpublic',
  });
  assert.equal(withUrlOptions.options, '-csearch_path=aigc_creation_service,public');

  // 3. Coexistence: DATABASE_SCHEMA + non-search_path URL options preserves both
  const withBoth = loadDatabaseConfig({
    DATABASE_URL: 'postgres://user:pass@postgres-host:5432/aigc?options=-c%20statement_timeout%3D5000',
    DATABASE_SCHEMA: 'aigc_creation_service',
  });
  assert.equal(withBoth.options, '-c statement_timeout=5000 -c search_path=aigc_creation_service,public');

  // 3b. Priority: DATABASE_SCHEMA overrides existing search_path in URL options while keeping other options
  const overrideSearchPath = loadDatabaseConfig({
    DATABASE_URL:
      'postgres://user:pass@postgres-host:5432/aigc?options=-c%20statement_timeout%3D5000%20-csearch_path%3Dold_schema%2Cpublic',
    DATABASE_SCHEMA: 'aigc_creation_service',
  });
  assert.equal(overrideSearchPath.options, '-c statement_timeout=5000 -c search_path=aigc_creation_service,public');

  // 4. Blank/undefined DATABASE_SCHEMA is treated as unset
  assert.equal(parseDatabaseSchema(undefined), undefined);
  assert.equal(parseDatabaseSchema(''), undefined);
  assert.equal(parseDatabaseSchema('   '), undefined);
  assert.equal(parseDatabaseSchema('_valid_63_' + 'a'.repeat(53)), '_valid_63_' + 'a'.repeat(53));

  // 5. Invalid DATABASE_SCHEMA values throw ConfigError
  for (const invalid of [
    'aigc;DROP',
    'MySchema',
    'aigc,public',
    '"aigc"',
    "'aigc'",
    'aigc schema',
    '1bad_start',
    'a'.repeat(64),
  ]) {
    assert.throws(
      () => parseDatabaseSchema(invalid),
      (err: unknown) => err instanceof ConfigError && /DATABASE_SCHEMA/.test(err.message),
      `Expected ConfigError for invalid DATABASE_SCHEMA=${JSON.stringify(invalid)}`,
    );
    assert.throws(
      () =>
        loadDatabaseConfig({
          DATABASE_URL: 'postgres://user:pass@postgres-host:5432/aigc',
          DATABASE_SCHEMA: invalid,
        }),
      (err: unknown) => err instanceof ConfigError && /DATABASE_SCHEMA/.test(err.message),
    );
  }
});
