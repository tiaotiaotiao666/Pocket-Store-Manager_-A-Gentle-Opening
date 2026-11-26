/**
 * E1-C（T3）+ T20：参考图选择 / 预览 / 移除 + 明确 consent 勾选。
 *
 * 边界：
 * - **T20：选图必须走既有资产链**（`pickImages` → `attachImages` → `assetId`），
 *   由 App 注入 `onPick`（面板不直接碰 `window.smartStore`）；没有资产链时只留浏览器兜底，
 *   兜底选出来的图只有本地预览、**永远不是 READY**（BLOCKED + 原因）；
 * - 本地预览用 `FileReader`（不上送、不落盘）；UI 只显示资产**短引用**，绝不显示 data URL 或绝对路径；
 * - 未勾选同意时**不能运行**（`RunControlBar` 会如实展示禁用原因，`workspaceAgentRun.mjs` 再拦一次）；
 * - 缺图必须同时露出 `MISSING` 与 `BLOCKED`，不许悄悄退化成纯文本生成；
 *   选了图但没拿到 assetId 时**没有绕过勾选**（E-F1）：要跑纯文本必须先「移除已选参考图」；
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

export default function ReferenceImageField({
  image,
  consent,
  disabled = false,
  busy = false,
  onSelect,
  onPick,
  onRemove,
  onConsentChange,
}) {
  const inputRef = useRef(null);
  const described = describeReferenceImage(image);
  const granted = Boolean(consent && consent.granted);
  const hasHostPicker = typeof onPick === 'function';
  // 只有拿到项目资产 id 才算“图真的能进模型”；只有本地预览的一律 BLOCKED
  const assetBound = described.assetBound;

  async function handleFileChange(event) {
    const input = event && event.target ? event.target : null;
    const file = input && input.files && input.files[0] ? input.files[0] : null;
    if (!file) return;
    const previewUrl = await readPreview(file);
    if (typeof onSelect === 'function') {
      // 浏览器兜底：只有本地预览，没有 assetId → 状态会落成 BLOCKED（不静默降级）
      onSelect({ name: file.name, bytes: file.size, mime: file.type, previewUrl });
    }
    if (input) input.value = '';
  }

  function requestPick() {
    if (disabled || busy) return;
    if (hasHostPicker) {
      // 桌面模式：走既有资产链（pickImages → attachImages → assetId）
      onPick();
      return;
    }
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
          id="ws-reference-image-state"
          data-image-state={described.state}
          data-asset-bound={assetBound ? 'true' : 'false'}
          role="status"
          aria-label={`参考图状态：${described.state}${assetBound ? `（${described.assetShortId}，已绑定项目资产）` : (image ? '（未绑定项目资产，见下方原因）' : '（还没有选图）')}`}
        >
          {described.state}{assetBound ? `（${described.assetShortId}）` : ''}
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
            {assetBound ? `项目资产 ${described.assetShortId}` : '未绑定项目资产（BLOCKED）'}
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

      {image && !assetBound ? (
        <p className="ws-field-hint ws-field-hint-warn" role="note" aria-label="未绑定资产的说明" id="ws-image-asset-required-note">
          这张参考图没有绑定项目资产：运行按钮会被禁用（UI_IMAGE_ASSET_REQUIRED），不发送任何图片。
          要么重新「选择一张参考图」走项目资产链，要么「移除」后以纯文本运行（那时视觉分析如实标 NOT_RUN，不得声称为按图修改）。
        </p>
      ) : null}

      <div className="ws-field-actions">
        <button
          type="button"
          id="ws-reference-image-pick"
          className="ws-button"
          aria-label="选择一张参考图"
          disabled={disabled || busy}
          onClick={requestPick}
        >
          {busy ? '正在登记资产…' : (image ? '换一张参考图' : '选择参考图')}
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
          disabled={disabled || !assetBound}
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
        {assetBound ? '' : '；当前没有绑定项目资产的参考图，视觉分析 BLOCKED'}
      </p>
    </section>
  );
}
