/**
 * E1-C（T3）：状态横幅 —— 桥缺失 / 错误态 / 通知。
 *
 * 错误态必须**显式**（BLOCKED、NOT_RUN、MISSING、证据陈旧 stale、已取消、桥缺失、失败），
 * 并且失败时用户输入不丢（输入在各自字段里保留，横幅只追加说明）。
 */

export default function StatusBanner({ state, onDismissError }) {
  const bridge = (state && state.bridge) || { available: true, code: null, message: '' };
  const error = state ? state.error : null;
  const notices = (state && Array.isArray(state.notices)) ? state.notices : [];

  return (
    <div className="ws-banners" id="ws-status-banners" role="region" aria-label="工作区状态与错误">
      {bridge.available === false ? (
        <p className="ws-banner ws-banner-error" id="ws-bridge-banner" role="alert" aria-label="桥缺失错误">
          <strong>{bridge.code || 'AGENT_RUNTIME_TOOL_MISSING'}</strong>：{bridge.message}
          {' '}本轮不能运行、不能提交、不能采用：桥不在就不存在“已完成”。
        </p>
      ) : null}

      {error ? (
        <div className="ws-banner ws-banner-error" id="ws-error-banner" role="alert" aria-label="错误详情">
          <div className="ws-banner-head">
            <strong data-error-kind={error.kind}>{error.label}</strong>
            <code className="ws-banner-code">{error.code}</code>
            <span className="ws-badge ws-badge-kind">{error.kind}</span>
            {typeof onDismissError === 'function' ? (
              <button
                type="button"
                id="ws-error-dismiss"
                className="ws-button ws-button-ghost ws-button-small"
                aria-label="关闭错误提示"
                onClick={onDismissError}
              >
                关闭
              </button>
            ) : null}
          </div>
          <p className="ws-banner-message">{error.message}</p>
          <p className="ws-banner-hint">{error.hint}</p>
          <p className="ws-banner-hint">时间：{error.at}</p>
        </div>
      ) : null}

      {notices.length > 0 ? (
        <ul className="ws-notices" id="ws-notice-list" aria-label="运行通知">
          {notices.map((notice, index) => (
            <li
              key={`${notice.kind}-${index}`}
              className={`ws-notice ws-notice-${notice.kind}`}
              data-notice-kind={notice.kind}
              aria-label={`通知 ${notice.kind}`}
            >
              {notice.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
