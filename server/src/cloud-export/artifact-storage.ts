/**
 * 产物存储适配层（C1）。
 *
 * 边界声明（务必如实表述）：
 * - 现在只有 `LocalDevArtifactStorage`：把 ZIP 写进**进程本机磁盘目录**，kind = `local-dev-disk`。
 *   它是本地/测试存储，**不是 OBS**，也不是任何对象存储。
 * - 未来 C2 接华为云 OBS 时，新增一个实现同一 `ArtifactStorage` 接口的适配器并把
 *   `storageKind` 改成 `obs`；任务/产物表里的 `storage_kind` 与 `storage_key` 已经为此预留，
 *   不需要改业务逻辑。
 */

import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export const LOCAL_DEV_STORAGE_KIND = 'local-dev-disk';

/** 存储键只允许服务端生成的形状：`<jobId>/<artifactId>.zip`。 */
const STORAGE_KEY_PATTERN = /^[a-z0-9_]{4,40}\/[a-z0-9_]{4,40}\.zip$/;

export class ArtifactStorageError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ArtifactStorageError';
    this.code = code;
  }
}

export interface ArtifactStorage {
  readonly kind: string;
  /** 保存产物，返回规范化后的存储键。 */
  save(key: string, buffer: Buffer): Promise<{ key: string; bytes: number }>;
  read(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  remove(key: string): Promise<void>;
}

export function assertStorageKey(key: string): string {
  if (typeof key !== 'string' || !STORAGE_KEY_PATTERN.test(key)) {
    throw new ArtifactStorageError('EXPORT_STORAGE_KEY_INVALID', '产物存储键格式不合法');
  }
  return key;
}

export class LocalDevArtifactStorage implements ArtifactStorage {
  readonly kind = LOCAL_DEV_STORAGE_KIND;
  private readonly root: string;

  constructor(root: string) {
    if (typeof root !== 'string' || !root.trim()) {
      throw new ArtifactStorageError('EXPORT_STORAGE_UNAVAILABLE', '本地产物存储目录未配置');
    }
    this.root = resolve(root.trim());
  }

  /** 绝对路径并把结果限制在根目录内（防 `../` 或盘符逃逸）。 */
  private pathOf(key: string): string {
    const safeKey = assertStorageKey(key);
    const target = resolve(this.root, safeKey);
    if (!target.startsWith(this.root + sep)) {
      throw new ArtifactStorageError('EXPORT_STORAGE_KEY_INVALID', '产物存储键逃出了存储根目录');
    }
    return target;
  }

  async save(key: string, buffer: Buffer): Promise<{ key: string; bytes: number }> {
    const target = this.pathOf(key);
    await mkdir(dirname(target), { recursive: true });
    const temporary = target + '.tmp-' + process.pid + '-' + Date.now();
    await writeFile(temporary, buffer);
    // 先写临时文件再原子改名，避免半截产物冒充完整产物。
    await rename(temporary, target);
    return { key, bytes: buffer.length };
  }

  async read(key: string): Promise<Buffer> {
    const target = this.pathOf(key);
    try {
      return await readFile(target);
    } catch {
      throw new ArtifactStorageError('EXPORT_STORAGE_FAILED', '读取产物失败：文件不存在或不可读');
    }
  }

  async exists(key: string): Promise<boolean> {
    return existsSync(this.pathOf(key));
  }

  async remove(key: string): Promise<void> {
    await rm(this.pathOf(key), { force: true });
  }

  /** 便于测试确认目录里真的只有产物文件。 */
  absolutePathOf(key: string): string {
    return this.pathOf(key);
  }

  createReadStream(key: string): ReturnType<typeof createReadStream> {
    return createReadStream(this.pathOf(key));
  }
}

export function resolveArtifactStorageRoot(env: NodeJS.ProcessEnv = process.env, fallbackDir?: string): string {
  const configured = typeof env.CLOUD_EXPORT_ARTIFACT_ROOT === 'string' ? env.CLOUD_EXPORT_ARTIFACT_ROOT.trim() : '';
  if (configured) return resolve(configured);
  if (fallbackDir) return resolve(join(fallbackDir, '.dev-artifacts'));
  return resolve(join(process.cwd(), '.dev-artifacts'));
}

export function createArtifactStorage(env: NodeJS.ProcessEnv = process.env, fallbackDir?: string): ArtifactStorage {
  return new LocalDevArtifactStorage(resolveArtifactStorageRoot(env, fallbackDir));
}
