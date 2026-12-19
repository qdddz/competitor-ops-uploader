import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, loadConfig, loadDatabaseConfig, parseBasePath } from '../config.js';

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
