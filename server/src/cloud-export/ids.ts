/**
 * 云端导出 id 生成。
 *
 * 合同对 id 的形状是硬约束（`contracts/cloud-export.v1.json` → ids）：
 * - projectId `^p_[a-z0-9]{8,24}$`
 * - jobId     `^job_[a-z0-9]{8,32}$`
 * - artifactId`^art_[a-z0-9]{8,32}$`
 *
 * 因此不能复用 `common/ids.ts` 的 Crockford 大写 id（含大写字母会违反合同正则）。
 */

import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const MAX_BYTE = Math.floor(256 / ALPHABET.length) * ALPHABET.length;

/** 无模偏的 base36 随机串（拒绝采样）。 */
function randomBase36(length: number): string {
  let out = '';
  while (out.length < length) {
    const bytes = randomBytes(length * 2);
    for (const byte of bytes) {
      if (byte >= MAX_BYTE) continue;
      out += ALPHABET[byte % ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

export const CLOUD_ID_LENGTHS = Object.freeze({
  p: 16,
  job: 20,
  art: 20,
  snap: 20,
  asset: 20,
} as const);

export type CloudIdPrefix = keyof typeof CLOUD_ID_LENGTHS;

export function createCloudId(prefix: CloudIdPrefix): string {
  const length = CLOUD_ID_LENGTHS[prefix];
  if (!length) throw new Error(`未知的云导出 id 前缀：${String(prefix)}`);
  return `${prefix}_${randomBase36(length)}`;
}

export function isCloudId(prefix: CloudIdPrefix, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return new RegExp(`^${prefix}_[a-z0-9]{${CLOUD_ID_LENGTHS[prefix]}}$`).test(value);
}
