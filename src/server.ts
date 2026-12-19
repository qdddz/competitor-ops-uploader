import 'dotenv/config';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { AdminAuth } from './lib/auth.js';
import { FileManagerClient } from './lib/file-manager.js';
import { ObsStorageUploader } from './lib/obs-client.js';
import { CompetitorRepository } from './lib/repository.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = resolve(__dirname, '..', 'public');

function main() {
  const config = loadConfig();

  const pool = new Pool({
    ...config.database,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  const fileManager = new FileManagerClient({
    baseUrl: config.fileManager.baseUrl,
    appId: config.fileManager.internalAppId,
    appSecret: config.fileManager.internalAppSecret,
    userId: config.fileManager.userId,
    obsBucket: config.obs.bucket,
  });

  const storage = new ObsStorageUploader({
    timeoutSeconds: 120,
    requestUploadUrl: (sha256, fileName) => fileManager.requestUploadUrl(sha256, fileName),
  });

  const repository = new CompetitorRepository(pool);
  const auth = new AdminAuth(config.adminPassword);

  const app = createApp({
    repository,
    fileManager,
    storage,
    auth,
    basePath: config.basePath,
    publicDir,
  });

  const dbOptionsSummary = config.database.options ?? 'default';
  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(
      `[competitor-ops-uploader] listening on http://0.0.0.0:${config.port}${config.basePath || '/'} (basePath=${config.basePath || '/'}, db=${config.database.host}:${config.database.port}/${config.database.database}, dbOptions=${dbOptionsSummary}, auth=${auth.isEnabled() ? 'enabled' : 'open'})`,
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`[competitor-ops-uploader] received ${signal}, shutting down...`);
    server.close(async () => {
      storage.close();
      await pool.end().catch(() => undefined);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main();
