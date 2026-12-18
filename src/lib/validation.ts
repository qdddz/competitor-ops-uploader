import { z } from 'zod';

export const ALLOWED_PLATFORMS = ['douyin', 'kuaishou', 'weibo', 'preset'] as const;
export type CompetitorPlatform = (typeof ALLOWED_PLATFORMS)[number];

export class InputValidationError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'InputValidationError';
  }
}

function emptyToNull(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return String(value);
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function isRealCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(dateStr)) {
    return false;
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseOptionalNonNegativeSafeInt(raw: unknown, fieldLabel: string): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!/^\d+$/u.test(trimmed)) {
      throw new InputValidationError(`${fieldLabel} 必须为非负整数`);
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num < 0 || num > Number.MAX_SAFE_INTEGER) {
      throw new InputValidationError(`${fieldLabel} 必须在 0 到 ${Number.MAX_SAFE_INTEGER} 之间`);
    }
    return num;
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0 || raw > Number.MAX_SAFE_INTEGER) {
      throw new InputValidationError(`${fieldLabel} 必须在 0 到 ${Number.MAX_SAFE_INTEGER} 之间`);
    }
    return raw;
  }
  throw new InputValidationError(`${fieldLabel} 格式无效`);
}

function parseOptionalPgInt(raw: unknown, fieldLabel: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (!/^-?\d+$/u.test(trimmed)) {
      throw new InputValidationError(`${fieldLabel} 必须为整数`);
    }
    const num = Number(trimmed);
    if (!Number.isInteger(num) || num < -2147483648 || num > 2147483647) {
      throw new InputValidationError(`${fieldLabel} 超出 32 位整数范围`);
    }
    return num;
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < -2147483648 || raw > 2147483647) {
      throw new InputValidationError(`${fieldLabel} 超出 32 位整数范围`);
    }
    return raw;
  }
  throw new InputValidationError(`${fieldLabel} 格式无效`);
}

function parseOptionalHttpUrl(raw: unknown, fieldLabel: string): string | null | undefined {
  const normalized = emptyToNull(raw);
  if (normalized === undefined || normalized === null) {
    return normalized;
  }
  if (normalized.length > 2048) {
    throw new InputValidationError(`${fieldLabel} 长度不能超过 2048 个字符`);
  }
  try {
    const url = new URL(normalized);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('invalid protocol or credentials');
    }
    return normalized;
  } catch {
    throw new InputValidationError(`${fieldLabel} 必须为合法的 http/https 链接`);
  }
}

const platformSchema = z.enum(ALLOWED_PLATFORMS, {
  errorMap: () => ({ message: '平台仅支持 douyin、kuaishou、weibo 或 preset' }),
});

export interface CreateCompetitorInput {
  title: string;
  platform: CompetitorPlatform;
  externalVideoId: string | null;
  sourceUrl: string | null;
  brandName: string | null;
  modelName: string | null;
  reason: string | null;
  publishedOn: string | null;
  heatValue: number | null;
  views: number | null;
  sortOrder: number;
}

export interface UpdateCompetitorInput {
  title?: string;
  platform?: CompetitorPlatform;
  externalVideoId?: string | null;
  sourceUrl?: string | null;
  brandName?: string | null;
  modelName?: string | null;
  reason?: string | null;
  publishedOn?: string | null;
  heatValue?: number | null;
  views?: number | null;
  sortOrder?: number;
}

function validateStringLimit(value: string | null | undefined, maxLen: number, label: string): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (value.length > maxLen) {
    throw new InputValidationError(`${label} 不能超过 ${maxLen} 个字符`);
  }
  return value;
}

export function parseCreateCompetitorInput(raw: Record<string, unknown>): CreateCompetitorInput {
  const title = emptyToNull(raw.title);
  if (!title) {
    throw new InputValidationError('标题为必填项');
  }
  validateStringLimit(title, 256, '标题');

  const rawPlatform = emptyToNull(raw.platform) ?? 'douyin';
  const platformRes = platformSchema.safeParse(rawPlatform);
  if (!platformRes.success) {
    throw new InputValidationError(platformRes.error.issues[0]?.message ?? '平台格式无效');
  }

  const externalVideoId = validateStringLimit(emptyToNull(raw.external_video_id ?? raw.externalVideoId) ?? null, 128, '外部视频 ID') ?? null;
  const sourceUrl = parseOptionalHttpUrl(raw.source_url ?? raw.sourceUrl, '来源链接') ?? null;
  const brandName = validateStringLimit(emptyToNull(raw.brand_name ?? raw.brandName) ?? null, 128, '品牌名称') ?? null;
  const modelName = validateStringLimit(emptyToNull(raw.model_name ?? raw.modelName) ?? null, 128, '型号名称') ?? null;
  const reason = validateStringLimit(emptyToNull(raw.reason) ?? null, 4000, '入选理由') ?? null;

  const publishedOn = emptyToNull(raw.published_on ?? raw.publishedOn) ?? null;
  if (publishedOn !== null && !isRealCalendarDate(publishedOn)) {
    throw new InputValidationError('发布日期必须为合法的 YYYY-MM-DD 日期');
  }

  const heatValue = parseOptionalNonNegativeSafeInt(raw.heat_value ?? raw.heatValue, '热度值') ?? null;
  const views = parseOptionalNonNegativeSafeInt(raw.views, '浏览量') ?? null;
  const sortOrder = parseOptionalPgInt(raw.sort_order ?? raw.sortOrder, '排序权重') ?? 100;

  return {
    title,
    platform: platformRes.data,
    externalVideoId,
    sourceUrl,
    brandName,
    modelName,
    reason,
    publishedOn,
    heatValue,
    views,
    sortOrder,
  };
}

export function parseUpdateCompetitorInput(raw: Record<string, unknown>): UpdateCompetitorInput {
  const result: UpdateCompetitorInput = {};

  if ('title' in raw) {
    const title = emptyToNull(raw.title);
    if (!title) {
      throw new InputValidationError('标题不能为空');
    }
    validateStringLimit(title, 256, '标题');
    result.title = title;
  }

  if ('platform' in raw) {
    const p = emptyToNull(raw.platform);
    const platformRes = platformSchema.safeParse(p);
    if (!platformRes.success) {
      throw new InputValidationError(platformRes.error.issues[0]?.message ?? '平台格式无效');
    }
    result.platform = platformRes.data;
  }

  if ('external_video_id' in raw || 'externalVideoId' in raw) {
    const val = emptyToNull(raw.external_video_id ?? raw.externalVideoId) ?? null;
    validateStringLimit(val, 128, '外部视频 ID');
    result.externalVideoId = val;
  }

  if ('source_url' in raw || 'sourceUrl' in raw) {
    result.sourceUrl = parseOptionalHttpUrl(raw.source_url ?? raw.sourceUrl, '来源链接') ?? null;
  }

  if ('brand_name' in raw || 'brandName' in raw) {
    const val = emptyToNull(raw.brand_name ?? raw.brandName) ?? null;
    validateStringLimit(val, 128, '品牌名称');
    result.brandName = val;
  }

  if ('model_name' in raw || 'modelName' in raw) {
    const val = emptyToNull(raw.model_name ?? raw.modelName) ?? null;
    validateStringLimit(val, 128, '型号名称');
    result.modelName = val;
  }

  if ('reason' in raw) {
    const val = emptyToNull(raw.reason) ?? null;
    validateStringLimit(val, 4000, '入选理由');
    result.reason = val;
  }

  if ('published_on' in raw || 'publishedOn' in raw) {
    const val = emptyToNull(raw.published_on ?? raw.publishedOn) ?? null;
    if (val !== null && !isRealCalendarDate(val)) {
      throw new InputValidationError('发布日期必须为合法的 YYYY-MM-DD 日期');
    }
    result.publishedOn = val;
  }

  if ('heat_value' in raw || 'heatValue' in raw) {
    result.heatValue = parseOptionalNonNegativeSafeInt(raw.heat_value ?? raw.heatValue, '热度值') ?? null;
  }

  if ('views' in raw) {
    result.views = parseOptionalNonNegativeSafeInt(raw.views, '浏览量') ?? null;
  }

  if ('sort_order' in raw || 'sortOrder' in raw) {
    const val = parseOptionalPgInt(raw.sort_order ?? raw.sortOrder, '排序权重');
    if (val === undefined) {
      throw new InputValidationError('排序权重必须为整数');
    }
    result.sortOrder = val;
  }

  if (Object.keys(result).length === 0) {
    throw new InputValidationError('未提供需要更新的字段');
  }

  return result;
}
