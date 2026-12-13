/**
 * 管理端查询参数解析（有界分页 + 参数白名单）。
 *
 * 规则：
 * - 只接受白名单里的键；出现任何未知键直接 400 `ADMIN_QUERY_INVALID`；
 * - 分页有硬上限（pageSize ≤ 100，page ≤ 1000）；
 * - 排序字段固定为 created_at DESC，客户端无法指定 SQL / Prisma where / 排序字段。
 */

import { AppError } from '../common/http/app-error';

export const ADMIN_PAGE_SIZE_DEFAULT = 20;
export const ADMIN_PAGE_SIZE_MAX = 100;
export const ADMIN_PAGE_MAX = 1000;
export const ADMIN_QUERY_INVALID_CODE = 'ADMIN_QUERY_INVALID';

export type AdminFilterKind = 'datetime' | 'token' | 'enum';

export interface AdminFilterSpec {
  kind: AdminFilterKind;
  /** kind=enum 时的取值白名单。 */
  values?: readonly string[];
}

export interface AdminQuerySpec {
  filters?: Readonly<Record<string, AdminFilterSpec>>;
}

export interface ParsedAdminQuery {
  page: number;
  pageSize: number;
  values: Record<string, string>;
}

const PAGINATION_KEYS = ['page', 'pageSize'] as const;

export function parseAdminQuery(
  query: Record<string, unknown> | undefined,
  spec: AdminQuerySpec = {},
): ParsedAdminQuery {
  const raw = query ?? {};
  const filterSpecs = spec.filters ?? {};
  const allowed = new Set<string>([...PAGINATION_KEYS, ...Object.keys(filterSpecs)]);

  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new AppError(400, ADMIN_QUERY_INVALID_CODE, `不支持的查询参数：${key}`);
    }
  }

  const page = readBoundedInt(raw.page, 1, 1, ADMIN_PAGE_MAX, 'page');
  const pageSize = readBoundedInt(
    raw.pageSize,
    ADMIN_PAGE_SIZE_DEFAULT,
    1,
    ADMIN_PAGE_SIZE_MAX,
    'pageSize',
  );

  const values: Record<string, string> = {};
  for (const [key, filterSpec] of Object.entries(filterSpecs)) {
    const value = raw[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') {
      throw new AppError(400, ADMIN_QUERY_INVALID_CODE, `查询参数 ${key} 只能是单个字符串。`);
    }
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (filterSpec.kind === 'datetime') {
      values[key] = readIsoDate(trimmed, key);
    } else if (filterSpec.kind === 'enum') {
      if (!filterSpec.values || !filterSpec.values.includes(trimmed)) {
        throw new AppError(400, ADMIN_QUERY_INVALID_CODE, `查询参数 ${key} 取值不在白名单内。`);
      }
      values[key] = trimmed;
    } else {
      if (!/^[A-Za-z0-9._:\-]{1,64}$/.test(trimmed)) {
        throw new AppError(400, ADMIN_QUERY_INVALID_CODE, `查询参数 ${key} 格式非法。`);
      }
      values[key] = trimmed;
    }
  }

  return { page, pageSize, values };
}

function readBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new AppError(400, ADMIN_QUERY_INVALID_CODE, `查询参数 ${name} 必须是整数。`);
  }
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw new AppError(400, ADMIN_QUERY_INVALID_CODE, `查询参数 ${name} 必须是正整数。`);
  }
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new AppError(400, ADMIN_QUERY_INVALID_CODE, `查询参数 ${name} 超出允许范围（${min}–${max}）。`);
  }
  return parsed;
}

function readIsoDate(value: string, name: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(400, ADMIN_QUERY_INVALID_CODE, `查询参数 ${name} 必须是合法时间。`);
  }
  return parsed.toISOString();
}
