/**
 * 反向代理来源识别（C0-A）。
 *
 * 回环 socket 只能是「最低门槛」，不能当成身份：同机 Nginx / 网关把
 * 公网请求转发到 127.0.0.1:3000 时，`socket.remoteAddress` 同样是回环。
 * 这里只做一件事：识别「这条请求其实是被代理进来的」信号，交给调用方 fail closed。
 *
 * 注意：这不是完整的信任边界。攻击者若能完全控制本机反向代理并删掉所有转发头，
 * 仍可能伪装成本机直连；真正的修复是云 profile 直接关掉桌面申领
 * （见 server-profile.ts 与 desktop-session.controller.ts）。
 */

import type { IncomingHttpHeaders } from 'node:http';
import { isLoopbackHost } from './loopback';

/** 常见代理/网关转发头。出现任意一个就说明请求不是本机进程直连。 */
export const PROXY_SIGNAL_HEADERS = Object.freeze([
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-forwarded-server',
  'x-real-ip',
  'x-client-ip',
  'x-cluster-client-ip',
  'cf-connecting-ip',
  'cf-ray',
  'true-client-ip',
  'fastly-client-ip',
  'x-azure-clientip',
  'via',
  'x-proxy-id',
  'proxy-connection',
  'x-original-forwarded-for',
  'ali-real-ip',
  'x-hermes-forwarded',
]);

export function detectProxyHeaders(headers: IncomingHttpHeaders | Record<string, unknown> | undefined): string[] {
  if (!headers) return [];
  const found: string[] = [];
  for (const name of PROXY_SIGNAL_HEADERS) {
    const value = (headers as Record<string, unknown>)[name];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) ? value.length > 0 : String(value).trim() !== '') found.push(name);
  }
  return found;
}

/** 取 Host 头里的主机部分（兼容 `[::1]:3000`、`127.0.0.1:3000`）。 */
export function hostHeaderName(hostHeader: unknown): string {
  if (typeof hostHeader !== 'string') return '';
  const raw = hostHeader.trim();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(0, end + 1) : raw;
  }
  const colon = raw.lastIndexOf(':');
  if (colon > 0 && raw.indexOf(':') === colon) return raw.slice(0, colon);
  return raw;
}

/** Host 头是否指向本机（伪域名一律不算）。 */
export function isLoopbackHostHeader(hostHeader: unknown): boolean {
  const name = hostHeaderName(hostHeader).replace(/^\[|\]$/g, '');
  if (!name) return false;
  return isLoopbackHost(name);
}

export interface ProxyVerdict {
  proxied: boolean;
  /** 触发判定的信号，只放头名与类别，不含值（避免把外部 IP 写进日志/响应）。 */
  signals: string[];
}

/**
 * 判定一条请求是否应被视为「经代理进来」。
 *
 * @param headers 请求头
 * @param hostHeader 原始 Host 头（代理通常保留原始公网 Host）
 */
export function inspectProxyOrigin(
  headers: IncomingHttpHeaders | Record<string, unknown> | undefined,
  hostHeader?: unknown,
): ProxyVerdict {
  const signals = detectProxyHeaders(headers);
  if (!signals.length && hostHeader !== undefined && String(hostHeader ?? '').trim() !== '') {
    if (!isLoopbackHostHeader(hostHeader)) signals.push('host-not-loopback');
  }
  return { proxied: signals.length > 0, signals };
}
