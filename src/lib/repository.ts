import type { CompetitorPlatform, UpdateCompetitorInput } from './validation.js';

export const PLATFORM_APP_ID = '__platform__';
export const PLATFORM_ACTOR = '__platform__';

export interface Queryable {
  query: <T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: T[]; rowCount?: number | null }>;
}

export type CompetitorListStatus = 'active' | 'archived' | 'all';

export interface CompetitorVideoRow extends Record<string, unknown> {
  id: string;
  app_id: string;
  product_id: string | null;
  source_type: string;
  visibility: string;
  title: string;
  video_asset_id: string | null;
  cover_asset_id: string | null;
  video_object_key: string | null;
  cover_object_key: string | null;
  video_sha256: string | null;
  video_size_bytes: string | number | null;
  duration_seconds: number | null;
  source_url: string | null;
  platform: string | null;
  external_video_id: string | null;
  sort_order: number;
  brand_name: string | null;
  model_name: string | null;
  reason: string | null;
  published_on: string | null;
  heat_value: string | number | null;
  views: string | number | null;
  create_user_id: string;
  update_user_id: string;
  created_at: string | Date;
  updated_at: string | Date;
  deleted_at?: string | Date | null;
}

export interface CompetitorVideoRecord {
  id: string;
  appId: string;
  sourceType: string;
  visibility: string;
  title: string;
  videoObjectKey: string | null;
  coverObjectKey: string | null;
  videoSha256: string | null;
  videoSizeBytes: number | null;
  durationSeconds: number | null;
  sourceUrl: string | null;
  platform: string | null;
  externalVideoId: string | null;
  sortOrder: number;
  brandName: string | null;
  modelName: string | null;
  reason: string | null;
  publishedOn: string | null;
  heatValue: number | null;
  views: number | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface CreatePresetParams {
  id: string;
  title: string;
  platform: CompetitorPlatform;
  externalVideoId: string;
  videoObjectKey: string;
  coverObjectKey: string;
  videoSha256: string;
  videoSizeBytes: number;
  durationSeconds: number;
  sourceUrl: string | null;
  brandName: string | null;
  modelName: string | null;
  reason: string | null;
  publishedOn: string | null;
  heatValue: number | null;
  views: number | null;
  sortOrder: number;
}

export class RepositoryConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepositoryConflictError';
  }
}

export class RepositoryNotFoundError extends Error {
  constructor(message = '未找到对应的竞品视频记录') {
    super(message);
    this.name = 'RepositoryNotFoundError';
  }
}

const SELECT_COLUMNS = `
  id,
  app_id,
  product_id,
  source_type,
  visibility,
  title,
  video_asset_id,
  cover_asset_id,
  video_object_key,
  cover_object_key,
  video_sha256,
  video_size_bytes,
  duration_seconds,
  source_url,
  platform,
  external_video_id,
  sort_order,
  brand_name,
  model_name,
  reason,
  to_char(published_on, 'YYYY-MM-DD') AS published_on,
  heat_value,
  views,
  create_user_id,
  update_user_id,
  created_at,
  updated_at,
  deleted_at
`;

function mapRow(row: CompetitorVideoRow): CompetitorVideoRecord {
  return {
    id: row.id.trim(),
    appId: row.app_id,
    sourceType: row.source_type,
    visibility: row.visibility,
    title: row.title,
    videoObjectKey: row.video_object_key,
    coverObjectKey: row.cover_object_key,
    videoSha256: row.video_sha256 ? row.video_sha256.trim() : null,
    videoSizeBytes: row.video_size_bytes === null ? null : Number(row.video_size_bytes),
    durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
    sourceUrl: row.source_url,
    platform: row.platform,
    externalVideoId: row.external_video_id,
    sortOrder: Number(row.sort_order),
    brandName: row.brand_name,
    modelName: row.model_name,
    reason: row.reason,
    publishedOn: row.published_on,
    heatValue: row.heat_value === null ? null : Number(row.heat_value),
    views: row.views === null ? null : Number(row.views),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    deletedAt:
      row.deleted_at === null || row.deleted_at === undefined
        ? null
        : row.deleted_at instanceof Date
          ? row.deleted_at.toISOString()
          : String(row.deleted_at),
  };
}

function escapeIlikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function isUniqueExternalIdViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const pgErr = err as { code?: string; constraint?: string };
  return pgErr.code === '23505';
}

export class CompetitorRepository {
  constructor(private readonly db: Queryable) {}

  async ping(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const started = performance.now();
    try {
      await this.db.query('SELECT 1 AS ok');
      return { ok: true, latencyMs: Math.round(performance.now() - started) };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        error: err instanceof Error ? err.message : 'database connection failed',
      };
    }
  }

  async listPresets(
    filter: { q?: string; platform?: string; status?: CompetitorListStatus } = {},
  ): Promise<CompetitorVideoRecord[]> {
    const status: CompetitorListStatus = filter.status ?? 'active';
    const conditions = [
      `app_id = $1`,
      `source_type = 'preset'`,
      `visibility = 'public'`,
    ];
    if (status === 'active') {
      conditions.push(`deleted_at IS NULL`);
    } else if (status === 'archived') {
      conditions.push(`deleted_at IS NOT NULL`);
    }
    const values: unknown[] = [PLATFORM_APP_ID];

    const search = filter.q?.trim();
    if (search) {
      values.push(`%${escapeIlikePattern(search)}%`);
      const param = `$${values.length}`;
      conditions.push(`(title ILIKE ${param} ESCAPE '\\' OR COALESCE(brand_name, '') ILIKE ${param} ESCAPE '\\' OR COALESCE(model_name, '') ILIKE ${param} ESCAPE '\\')`);
    }

    const platform = filter.platform?.trim();
    if (platform) {
      values.push(platform);
      conditions.push(`platform = $${values.length}`);
    }

    const orderPrefix = status === 'all' ? '(deleted_at IS NOT NULL) ASC, ' : '';
    const sql = `
      SELECT ${SELECT_COLUMNS}
      FROM t_competitor_video
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${orderPrefix}COALESCE(heat_value, -1) DESC, sort_order ASC, id ASC
    `;
    const { rows } = await this.db.query<CompetitorVideoRow>(sql, values);
    return rows.map(mapRow);
  }

  async createPreset(input: CreatePresetParams): Promise<CompetitorVideoRecord> {
    const sql = `
      INSERT INTO t_competitor_video (
        id,
        app_id,
        product_id,
        source_type,
        visibility,
        title,
        video_asset_id,
        cover_asset_id,
        video_object_key,
        cover_object_key,
        video_sha256,
        video_size_bytes,
        duration_seconds,
        source_url,
        platform,
        external_video_id,
        sort_order,
        brand_name,
        model_name,
        reason,
        published_on,
        heat_value,
        views,
        create_user_id,
        update_user_id
      ) VALUES (
        $1, $2, NULL, 'preset', 'public', $3, NULL, NULL,
        $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::date, $17, $18, $19, $19
      )
      RETURNING ${SELECT_COLUMNS}
    `;

    const values = [
      input.id,
      PLATFORM_APP_ID,
      input.title,
      input.videoObjectKey,
      input.coverObjectKey,
      input.videoSha256,
      input.videoSizeBytes,
      input.durationSeconds,
      input.sourceUrl,
      input.platform,
      input.externalVideoId,
      input.sortOrder,
      input.brandName,
      input.modelName,
      input.reason,
      input.publishedOn,
      input.heatValue,
      input.views,
      PLATFORM_ACTOR,
    ];

    try {
      const { rows } = await this.db.query<CompetitorVideoRow>(sql, values);
      return mapRow(rows[0]);
    } catch (err) {
      if (isUniqueExternalIdViolation(err)) {
        throw new RepositoryConflictError(
          `同一平台（${input.platform}）下已存在相同的 external_video_id（${input.externalVideoId}），请更换或留空自动生成`,
        );
      }
      throw err;
    }
  }

  async updatePreset(id: string, patch: UpdateCompetitorInput): Promise<CompetitorVideoRecord> {
    const sets: string[] = [];
    const values: unknown[] = [id, PLATFORM_APP_ID];

    const pushSet = (column: string, value: unknown, cast = '') => {
      values.push(value);
      sets.push(`${column} = $${values.length}${cast}`);
    };

    if (patch.title !== undefined) pushSet('title', patch.title);
    if (patch.platform !== undefined) pushSet('platform', patch.platform);
    if (patch.externalVideoId !== undefined) {
      pushSet('external_video_id', patch.externalVideoId ?? id);
    }
    if (patch.sourceUrl !== undefined) pushSet('source_url', patch.sourceUrl);
    if (patch.brandName !== undefined) pushSet('brand_name', patch.brandName);
    if (patch.modelName !== undefined) pushSet('model_name', patch.modelName);
    if (patch.reason !== undefined) pushSet('reason', patch.reason);
    if (patch.publishedOn !== undefined) pushSet('published_on', patch.publishedOn, '::date');
    if (patch.heatValue !== undefined) pushSet('heat_value', patch.heatValue);
    if (patch.views !== undefined) pushSet('views', patch.views);
    if (patch.sortOrder !== undefined) pushSet('sort_order', patch.sortOrder);

    values.push(PLATFORM_ACTOR);
    const actorParam = `$${values.length}`;
    sets.push(`update_user_id = ${actorParam}`, `updated_at = now()`);

    const sql = `
      UPDATE t_competitor_video
      SET ${sets.join(', ')}
      WHERE id = $1
        AND app_id = $2
        AND source_type = 'preset'
        AND visibility = 'public'
        AND deleted_at IS NULL
      RETURNING ${SELECT_COLUMNS}
    `;

    try {
      const { rows } = await this.db.query<CompetitorVideoRow>(sql, values);
      if (rows.length === 0) {
        throw new RepositoryNotFoundError();
      }
      return mapRow(rows[0]);
    } catch (err) {
      if (isUniqueExternalIdViolation(err)) {
        throw new RepositoryConflictError('同一平台下已存在相同的 external_video_id，请检查后重试');
      }
      throw err;
    }
  }

  async softDeletePreset(id: string): Promise<{ id: string }> {
    const sql = `
      UPDATE t_competitor_video
      SET
        deleted_at = now(),
        delete_user_id = $3,
        updated_at = now(),
        update_user_id = $3
      WHERE id = $1
        AND app_id = $2
        AND source_type = 'preset'
        AND visibility = 'public'
        AND deleted_at IS NULL
      RETURNING id
    `;

    const { rows } = await this.db.query<{ id: string }>(sql, [id, PLATFORM_APP_ID, PLATFORM_ACTOR]);
    if (rows.length === 0) {
      throw new RepositoryNotFoundError();
    }
    return { id: rows[0].id.trim() };
  }

  async resetAnalysisId(
    id: string,
    newId: string,
  ): Promise<{ item: CompetitorVideoRecord; previousId: string }> {
    const sql = `
      UPDATE t_competitor_video
      SET
        id = $2::text,
        external_video_id = CASE WHEN external_video_id = $1::text THEN $2::text ELSE external_video_id END,
        updated_at = now(),
        update_user_id = $4
      WHERE id = $1::text
        AND app_id = $3
        AND source_type = 'preset'
        AND visibility = 'public'
        AND deleted_at IS NULL
      RETURNING ${SELECT_COLUMNS}
    `;

    try {
      const { rows } = await this.db.query<CompetitorVideoRow>(sql, [
        id,
        newId,
        PLATFORM_APP_ID,
        PLATFORM_ACTOR,
      ]);
      if (rows.length === 0) {
        throw new RepositoryNotFoundError('未找到对应上架中的竞品视频记录');
      }
      return {
        item: mapRow(rows[0]),
        previousId: id,
      };
    } catch (err) {
      if (isUniqueExternalIdViolation(err)) {
        throw new RepositoryConflictError('重置 ID 触发唯一索引冲突，请重试');
      }
      throw err;
    }
  }

  async restorePreset(id: string): Promise<CompetitorVideoRecord> {
    const sql = `
      UPDATE t_competitor_video
      SET
        deleted_at = NULL,
        delete_user_id = NULL,
        updated_at = now(),
        update_user_id = $3
      WHERE id = $1
        AND app_id = $2
        AND source_type = 'preset'
        AND visibility = 'public'
        AND deleted_at IS NOT NULL
      RETURNING ${SELECT_COLUMNS}
    `;

    try {
      const { rows } = await this.db.query<CompetitorVideoRow>(sql, [id, PLATFORM_APP_ID, PLATFORM_ACTOR]);
      if (rows.length === 0) {
        throw new RepositoryNotFoundError('未找到对应的已下架竞品视频记录');
      }
      return mapRow(rows[0]);
    } catch (err) {
      if (isUniqueExternalIdViolation(err)) {
        throw new RepositoryConflictError('同一平台下已存在相同的 external_video_id，无法恢复上架');
      }
      throw err;
    }
  }

  async hardDeletePreset(id: string): Promise<{ id: string }> {
    const sql = `
      DELETE FROM t_competitor_video
      WHERE id = $1
        AND app_id = $2
        AND source_type = 'preset'
        AND visibility = 'public'
      RETURNING id
    `;

    const { rows } = await this.db.query<{ id: string }>(sql, [id, PLATFORM_APP_ID]);
    if (rows.length === 0) {
      throw new RepositoryNotFoundError();
    }
    return { id: rows[0].id.trim() };
  }
}
