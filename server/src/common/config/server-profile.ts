/**
 * 运行 profile：`local`（默认）与 `cloud`。
 *
 * 背景（C0-A）：桌面的「本机申领桌面会话」和「回环地址即可匿名联调」两条信任，
 * 只对本地单机开发成立。一旦同一份代码以云 profile 对外提供 HTTPS 服务，
 * 回环就不再等于可信：同机反向代理会把公网请求变成回环请求。
 *
 * 因此 profile 只做一件事：把「本机身份」这类桌面能力按部署形态显式隔离，
 * 不新增登录通道，也不改变真实用户合同的实现位置（见 contracts/cloud-export.v1.json）。
 */

export const SERVER_PROFILES = Object.freeze(['local', 'cloud'] as const);
export type ServerProfile = (typeof SERVER_PROFILES)[number];

export const SERVER_PROFILE_ENV_KEY = 'SERVER_PROFILE';
export const PLATFORM_PROFILE_ENV_KEY = 'PLATFORM_PROFILE';

export function isServerProfile(value: unknown): value is ServerProfile {
  return typeof value === 'string' && (SERVER_PROFILES as readonly string[]).includes(value.trim().toLowerCase());
}

/**
 * 兼容 `PLATFORM_PROFILE`：部分部署模板用这个名字表达同一件事。
 * 非法值由 env.validation.ts 在启动时拒绝；这里只做读取与兜底，不吞错。
 */
export function normalizeServerProfile(...candidates: unknown[]): ServerProfile {
  for (const candidate of candidates) {
    if (!isServerProfile(candidate)) continue;
    return String(candidate).trim().toLowerCase() as ServerProfile;
  }
  return 'local';
}

type ConfigLike =
  | { get?: (key: string) => unknown }
  | Record<string, unknown>
  | undefined
  | null;

function readFrom(source: ConfigLike, key: string): unknown {
  if (!source) return undefined;
  const holder = source as { get?: (key: string) => unknown };
  if (typeof holder.get === 'function') {
    const value = holder.get(key);
    if (value !== undefined && value !== null && String(value).trim()) return value;
  }
  const record = source as Record<string, unknown>;
  return record[key];
}

/** 从 ConfigService 或裸 env 读取 profile（默认 local）。 */
export function resolveServerProfile(source: ConfigLike): ServerProfile {
  return normalizeServerProfile(
    readFrom(source, SERVER_PROFILE_ENV_KEY),
    readFrom(source, PLATFORM_PROFILE_ENV_KEY),
    process.env[SERVER_PROFILE_ENV_KEY],
    process.env[PLATFORM_PROFILE_ENV_KEY],
  );
}

/** 云 profile：桌面本机身份能力（桌面会话申领、回环匿名）一律关闭。 */
export function isCloudProfile(source: ConfigLike): boolean {
  return resolveServerProfile(source) === 'cloud';
}

/** 桌面本机申领能力是否开放：只有本地 profile 才开放。 */
export function allowsLocalDesktopClaim(source: ConfigLike): boolean {
  return !isCloudProfile(source);
}
