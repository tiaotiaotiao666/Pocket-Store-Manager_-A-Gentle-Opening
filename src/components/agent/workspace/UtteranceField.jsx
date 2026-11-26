/**
 * E1-C（T3）：设想输入（一次只说一句“想怎么改”）。
 *
 * 只吃 props；字符上限来自 `workspaceModel.WS_LIMITS`（2000，与 runTurn 契约一致）。
 */

import { WS_LIMITS } from './workspaceModel.mjs';

export default function UtteranceField({ value = '', disabled = false, onChange }) {
  const length = typeof value === 'string' ? value.length : 0;
  const over = length > WS_LIMITS.maxUtteranceChars;

  return (
    <section className="ws-field" id="ws-utterance-field" role="group" aria-label="设想输入">
      <div className="ws-field-header">
        <label className="ws-field-label" htmlFor="ws-utterance-input">想怎么改（一句话设想）</label>
        <span
          className={`ws-field-meta${over ? ' ws-field-meta-error' : ''}`}
          role="note"
          aria-label="设想字数"
        >
          {length} / {WS_LIMITS.maxUtteranceChars}
        </span>
      </div>
      <textarea
        id="ws-utterance-input"
        className="ws-textarea"
        aria-label="设想内容"
        rows={4}
        value={value}
        disabled={disabled}
        placeholder="例如：把菜单页顶部换成大图，菜品卡片圆角改小一点，底部加“立即点单”按钮"
        onChange={(event) => {
          if (typeof onChange === 'function') onChange(event.target.value);
        }}
      />
      {over ? (
        <p className="ws-field-error" role="alert" aria-label="设想超长提示">
          设想超过 {WS_LIMITS.maxUtteranceChars} 字：平台会拒绝（AGENT_PAYLOAD_INVALID），请先删减
        </p>
      ) : null}
    </section>
  );
}
