/**
 * E1-C（T3）：参考图选择 / 预览 / 移除 + 明确 consent 勾选。
 *
 * 边界：
 * - 只在渲染进程读**用户自己选的 File**（做本地预览与大小/类型校验），不上送、不落盘、不调 IPC；
 * - 未勾选同意时**不能运行**（运行按钮的禁用原因由 `RunControlBar` 如实展示，`workspaceAgentRun.mjs` 也会拦一次）；
 * - 缺图必须同时露出 `MISSING` 与 `BLOCKED`，不许悄悄退化成纯文本生成；
 * - 复选框用原生 `<input type="checkbox">`（UIA 可见），带 `aria-label` 与稳定 `id`。
 */

import { useRef } from 'react';
import { WS_LIMITS, describeReferenceImage, formatBytes } from './workspaceModel.mjs';

function readPreview(file) {
  if (typeof FileReader === 'undefined' || !file) return Promise.resolve('');
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
}

export default function ReferenceImageField({ image, consent, disabled = false, onSelect, onRemove, onConsentChange }) {
  const inputRef = useRef(null);
  const described = describeReferenceImage(image);
  const granted = Boolean(consent && consent.granted);

  async function handleFileChange(event) {
    const input = event && event.target ? event.target : null;
    const file = input && input.files && input.files[0] ? input.files[0] : null;
    if (!file) return;
    const previewUrl = await readPreview(file);
    if (typeof onSelect === 'function') {
      onSelect({ name: file.name, bytes: file.size, mime: file.type, previewUrl });
    }
    if (input) input.value = '';
  }

  function requestPick() {
    if (disabled) return;
    if (inputRef.current && typeof inputRef.current.click === 'function') inputRef.current.click();
  }

  return (
    <section className="ws-field" id="ws-reference-image-field" role="group" aria-label="参考图与同意提示">
      <div className="ws-field-header">
        <span className="ws-field-label">
          参考图（1 张，≤{formatBytes(WS_LIMITS.maxReferenceImageBytes)}，PNG/JPEG/WebP）
        </span>
        <span
          className="ws-field-meta ws-image-state"
          data-image-state={described.state}
          role="status"
          aria-label={`参考图状态：${described.state}`}
        >
          {described.state}
        </span>
      </div>

      <input
        ref={inputRef}
        id="ws-reference-image-input"
        className="ws-visually-hidden"
        type="file"
        accept={WS_LIMITS.imageMimeTypes.join(',')}
        aria-label="选择参考图文件"
        disabled={disabled}
        onChange={handleFileChange}
      />

      {image ? (
        <div className="ws-image-chip" role="note" aria-label="已选参考图">
          {image.previewUrl ? (
            <img className="ws-image-preview" src={image.previewUrl} alt={`参考图预览：${image.name}`} />
          ) : null}
          <span className="ws-image-name">{image.name}</span>
          <span className="ws-image-meta">
            {formatBytes(image.bytes)} · {image.mime || 'MIME 未知'} ·{' '}
            {image.assetId ? `受控资产 ${image.assetId}` : '未登记为受控资产（BLOCKED）'}
          </span>
        </div>
      ) : (
        <p className="ws-field-hint ws-image-missing" role="note" aria-label="参考图缺失提示">
          {described.text}
        </p>
      )}

      <p className="ws-field-hint" role="note" aria-label="参考图与视觉分析状态">
        {described.text}
      </p>

      <div className="ws-field-actions">
        <button
          type="button"
          id="ws-reference-image-pick"
          className="ws-button"
          aria-label="选择一张参考图"
          disabled={disabled}
          onClick={requestPick}
        >
          {image ? '换一张参考图' : '选择参考图'}
        </button>
        {image ? (
          <button
            type="button"
            id="ws-reference-image-remove"
            className="ws-button ws-button-ghost"
            aria-label="移除已选参考图"
            disabled={disabled}
            onClick={() => { if (typeof onRemove === 'function') onRemove(); }}
          >
            移除
          </button>
        ) : null}
      </div>

      <label className="ws-consent" htmlFor="ws-consent-checkbox">
        <input
          id="ws-consent-checkbox"
          type="checkbox"
          aria-label="同意把参考图发给模型"
          checked={granted}
          disabled={disabled || !image}
          onChange={(event) => {
            if (typeof onConsentChange === 'function') onConsentChange(Boolean(event.target.checked));
          }}
        />
        <span className="ws-consent-text">我同意把这张参考图发给模型，仅用于识别页面结构与视觉风格</span>
      </label>
      <p className="ws-field-hint" role="note" aria-label="同意状态说明">
        {granted
          ? '已记录用户同意（只表示同意发图给模型）'
          : '未同意（BLOCKED）：没有 consent 不允许把图发给模型'}
        {image ? '' : '；当前没有参考图，视觉分析 NOT_RUN'}
      </p>
    </section>
  );
}
