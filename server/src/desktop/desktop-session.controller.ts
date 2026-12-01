import { Controller, HttpException, HttpStatus, Inject, Optional, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { isCloudProfile } from '../common/config/server-profile';
import { DESKTOP_SESSION_CONTRACT } from './desktop-session.store';
import { DesktopSessionService } from './desktop-session.service';
import { isLoopbackAddress } from './loopback';
import { inspectProxyOrigin } from './proxy-detection';

const LOOPBACK_ONLY = '桌面会话只允许本机进程申领。';
const ISSUE_LIMITED = '申领会话太频繁了，请稍后再试。';
const CLOUD_DISABLED = '云端部署不提供本机桌面会话申领，请使用真实用户登录后再调用。';
const PROXY_FORBIDDEN = '该请求来自反向代理，不能获得本机桌面身份。';

interface IssueResponse {
  contract: typeof DESKTOP_SESSION_CONTRACT;
  token: string;
  expiresAt: string;
  ttlSeconds: number;
}

/**
 * B2：桌面端凭据申领入口。
 *
 * - 只对回环来源开放（`req.socket.remoteAddress` 必须是 127.0.0.0/8 或 ::1）；
 * - 不需要也不接受任何用户输入（不读 body），不接受自定义有效期；
 * - 返回的是短期 bearer token，桌面主进程自己持有，不进渲染进程/日志/证据。
 *
 * 说明：这不是「匿名通道」。模型接口仍然一律要求 Bearer × 有效会话，
 * 这里只解决「桌面没有微信登录态」这一件事。
 *
 * C0-A 起追加两条硬约束（对外公开访问前必须满足）：
 * 1. **云 profile 直接关闭申领**：`SERVER_PROFILE=cloud` 时该路由固定 403。
 *    回环不再等于可信，云上真实用户身份在 C0-C 合同里定义，不在本轮伪造通用登录。
 * 2. **反向代理来源一律拒绝**：出现 `Forwarded` / `X-Forwarded-*` / `X-Real-IP` 等
 *    转发头，或 Host 不是本机名时，视为「代理进来的外部请求」，不给桌面身份。
 *    即便代理把转发头删干净，第 1 条在云端仍然生效；剩余的本地可伪造缺口在
 *    docs/handoff/云端生成与本地微信运行交接.md 的阻断清单里如实登记。
 */
@Controller('desktop')
export class DesktopSessionController {
  constructor(
    @Inject(DesktopSessionService) private readonly sessions: DesktopSessionService,
    @Optional() @Inject(ConfigService) private readonly config?: ConfigService,
  ) {}

  @Post('session')
  issue(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): IssueResponse {
    if (isCloudProfile(this.config)) {
      throw new HttpException(
        { code: 'DESKTOP_SESSION_DISABLED', message: CLOUD_DISABLED },
        HttpStatus.FORBIDDEN,
      );
    }

    const remote = request.socket && request.socket.remoteAddress ? request.socket.remoteAddress : '';
    if (!isLoopbackAddress(remote)) {
      throw new HttpException(
        { code: 'DESKTOP_SESSION_LOOPBACK_ONLY', message: LOOPBACK_ONLY },
        HttpStatus.FORBIDDEN,
      );
    }

    const proxy = inspectProxyOrigin(request.headers, request.headers && request.headers.host);
    if (proxy.proxied) {
      throw new HttpException(
        {
          code: 'DESKTOP_SESSION_PROXY_FORBIDDEN',
          message: PROXY_FORBIDDEN,
          // 只回信号类别，不回 header 值（避免把外部 IP/域名写进响应或日志）。
          details: { signals: proxy.signals },
        },
        HttpStatus.FORBIDDEN,
      );
    }

    const slot = this.sessions.takeIssueSlot(remote);
    if (!slot.ok) {
      if (response && typeof response.setHeader === 'function') {
        response.setHeader('Retry-After', String(slot.retryAfterSeconds));
      }
      throw new HttpException(
        { code: 'DESKTOP_SESSION_RATE_LIMITED', message: ISSUE_LIMITED },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const issued = this.sessions.issue();
    if (response && typeof response.setHeader === 'function') {
      // 会话响应不缓存：避免中间层缓存 token。
      response.setHeader('Cache-Control', 'no-store');
    }
    return {
      contract: DESKTOP_SESSION_CONTRACT,
      token: issued.token,
      expiresAt: issued.expiresAt,
      ttlSeconds: issued.ttlSeconds,
    };
  }
}
