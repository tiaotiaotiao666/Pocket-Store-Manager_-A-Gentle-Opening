/**
 * AdminAuditLog 持久化（真实 MySQL，原生 SQL）。
 *
 * 只记录**可安全落库**的审计元数据：
 * actorUserId / requestId / action / targetType / targetId / outcome / route / createdAt。
 * 不记录 Bearer Token、演示访问码、API Key、AppSecret、完整请求体。
 */

import { Injectable, Logger } from '@nestjs/common';
import { createId } from '../common/ids';
import { PrismaService } from '../database/prisma.service';

export type AdminAuditOutcome = 'allowed' | 'denied' | 'error';

export interface AdminAuditEntry {
  actorUserId: string | null;
  requestId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  outcome: AdminAuditOutcome;
  route: string;
}

export interface AdminAuditRow extends AdminAuditEntry {
  id: string;
  createdAt: Date;
}

export interface AdminAuditPage {
  items: AdminAuditRow[];
  page: number;
  pageSize: number;
  total: number;
}

const INSERT_SQL =
  'INSERT INTO `admin_audit_logs` ' +
  '(`id`,`actor_user_id`,`request_id`,`action`,`target_type`,`target_id`,`outcome`,`route`,`created_at`) ' +
  'VALUES (?,?,?,?,?,?,?,?,?)';

@Injectable()
export class AdminAuditService {
  private readonly logger = new Logger('AdminAudit');

  constructor(private readonly prisma: PrismaService) {}

  /** 写入一条审计；失败只告警，绝不把鉴权结论改成 500。 */
  async record(entry: AdminAuditEntry): Promise<void> {
    try {
      await this.prisma.$executeRawUnsafe(
        INSERT_SQL,
        createId('aal'),
        entry.actorUserId,
        entry.requestId,
        entry.action.slice(0, 64),
        entry.targetType === null ? null : entry.targetType.slice(0, 48),
        entry.targetId === null ? null : entry.targetId.slice(0, 64),
        entry.outcome.slice(0, 24),
        entry.route.slice(0, 128),
        new Date(),
      );
    } catch (error) {
      const name = (error as { name?: string } | null)?.name ?? 'Error';
      const message = String((error as { message?: string } | null)?.message ?? '').split('\n')[0] ?? '';
      this.logger.warn(`audit append failed: ${name}: ${message.slice(0, 120)} action=${entry.action}`);
    }
  }

  async list(page: number, pageSize: number, action: string | null): Promise<AdminAuditPage> {
    const offset = (page - 1) * pageSize;
    const where = action ? ' WHERE `action` = ?' : '';
    const params: unknown[] = action ? [action] : [];
    const rows = (await this.prisma.$queryRawUnsafe(
      'SELECT `id`,`actor_user_id`,`request_id`,`action`,`target_type`,`target_id`,`outcome`,`route`,`created_at`' +
        ' FROM `admin_audit_logs`' +
        where +
        ' ORDER BY `created_at` DESC, `id` DESC LIMIT ? OFFSET ?',
      ...params,
      pageSize,
      offset,
    )) as Array<Record<string, unknown>>;
    const countRows = (await this.prisma.$queryRawUnsafe(
      'SELECT COUNT(*) AS total FROM `admin_audit_logs`' + where,
      ...params,
    )) as Array<Record<string, unknown>>;
    return {
      items: rows.map(toRow),
      page,
      pageSize,
      total: toNumber(countRows[0]?.total) ?? 0,
    };
  }
}

function toRow(row: Record<string, unknown>): AdminAuditRow {
  return {
    id: String(row.id),
    actorUserId: nullableText(row.actor_user_id),
    requestId: nullableText(row.request_id),
    action: String(row.action),
    targetType: nullableText(row.target_type),
    targetId: nullableText(row.target_id),
    outcome: String(row.outcome) as AdminAuditOutcome,
    route: String(row.route),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
  };
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
