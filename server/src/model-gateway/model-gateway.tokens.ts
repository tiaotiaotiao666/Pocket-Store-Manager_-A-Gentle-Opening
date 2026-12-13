/**
 * ModelGateway 注入令牌。
 *
 * - `MODEL_GATEWAY_RAW_FETCH`：Gateway 真正发上游请求用的 fetch（测试可注入 stub，
 *   但**不允许**用它在生产绕过 Gateway —— 生产默认就是 `globalThis.fetch`）。
 * - `MODEL_GATEWAY_FETCH`：给各业务 Provider 用的「已绑定 Gateway 的 fetch」。
 *   业务侧只拿这个，不再直接碰全局 fetch。
 */

/** Gateway 内部真正发 HTTP 的 fetch（默认 globalThis.fetch；测试注入 stub）。 */
export const MODEL_GATEWAY_RAW_FETCH = 'SMART_STORE_MODEL_GATEWAY_RAW_FETCH';

/**
 * 业务 Provider 使用的 Gateway fetch 令牌。
 * 值为 `ModelGateway.createFetch(baseContext)` 的结果。
 */
export const MODEL_GATEWAY_FETCH = 'SMART_STORE_MODEL_GATEWAY_FETCH';

/**
 * 请求 init 上的上下文键（Symbol.for 保证跨模块同一引用）。
 *
 * Provider 在调用 `fetchImpl(url, init)` 时用 `withModelGatewayContext(init, ctx)`
 * 附加本次调用的 operation/route；Gateway 读取后**在真正发请求前剥离**，
 * 因此上游与 stub 都看不到它，也不会被写进任何日志。
 */
export const MODEL_GATEWAY_CONTEXT_KEY = Symbol.for('pocket-store.model-gateway.context');

export type GatewayFetch = (input: string, init?: RequestInit) => Promise<Response>;
