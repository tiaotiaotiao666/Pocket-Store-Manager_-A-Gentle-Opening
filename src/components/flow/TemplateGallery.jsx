import { useState } from 'react';
import { Check, Image as ImageIcon } from 'lucide-react';
import SatisfactionPrompt from './SatisfactionPrompt.jsx';
import TemplateRevisePanel from './TemplateRevisePanel.jsx';
import MiniProgramPreview from '../preview/MiniProgramPreview.jsx';
import PreviewLaunchButton from '../preview/PreviewLaunchButton.jsx';
import { describeTemplateReviseTransport } from '../../services/agentTurn/templateReviseService.js';
import { describeStructureCoverage, describeTemplateStructure } from '../../domain/templateGroups.mjs';
import { SATISFACTION } from '../../domain/onboardingScript.mjs';

/**
 * 模板页（`C-TEMPLATE-GALLERY@1`，plan.md 2.2.5）。
 *
 * 现有 props 与行为全部保留：
 * - 3 张候选卡始终展示、可切换；
 * - 「实时预览」只消费 `viewModelsByTemplateId[selectedId]`；
 * - B3：「修改当前页面」与「重新匹配候选」合并成**一个**输入框 + 模式开关（见 TemplateRevisePanel），
 *   不再各摆一个输入框；`onRefine` 仍由父组件负责派发。
 *
 * 新增 props 全部可选，未传时行为与之前一致：
 * - `presentation` / `onRevise` / `onClearReviseError`：「对话修改当前模板」面板；

 */
export default function TemplateGallery({
  candidates = [],
  selectedId = null,
  onSelect,
  onConfirm,
  viewModelsByTemplateId = {},
  onRefine,
  refining = false,
  refineError = null,
  // —— 以下为新增可选 props ——
  presentation = null,
  onRevise,
  onClearReviseError,
  canUndo = false,
  onUndo,

  mockRevise = null,
  previewProjectPath = null,
  onPrepareProject = null,
  // P2：每张卡的状态（当前使用 / 候选模板 / 已采用 / 已放弃），由 App 用领域函数算好传进来。
  statusById = {},
  statusHint = null,
  onOpenReferenceReconstruct = null,
  // F2（BUG-1）：候选为空时的「默认模板」入口。
  // 只派发「用现有注册模板生成候选」，不在这里伪造候选、不跳过采用门禁。
  onUseDefaultTemplate = null,
  useDefaultBusy = false,
  useDefaultError = null,
}) {
  const list = Array.isArray(candidates) ? candidates : [];
  // B5 规则 3：点卡片只「预览」，只有点「就用这套」才改变当前使用，
  // 避免手滑点一下就把已经打磨好的模板覆盖掉。
  const [previewId, setPreviewId] = useState(null);
  const previewedId = previewId && list.some((item) => item.id === previewId) ? previewId : selectedId;
  const selected = list.find((item) => item.id === previewedId) ?? list[0];
  const isPreviewing = Boolean(selected && selected.id !== selectedId);
  const selectedRecipe = selected && viewModelsByTemplateId[selected.id] && viewModelsByTemplateId[selected.id].recipe
    ? viewModelsByTemplateId[selected.id].recipe.displayName
    : null;

  const ids = list.map((item) => item.id);

  const reviseEnabled = typeof onRevise === 'function' || presentation != null;
  // B4 规则 1：模板页先说明「真实独立结构有几套」，同一结构的候选只算配色方案。
  const coverage = describeStructureCoverage(ids);
  // 显式传布尔值时尊重父组件；未传时按当前 transport 模式自动标注，
  // 避免 T14 忘记传 prop 时把本地 Mock 结果说成真实模型成功。
  const mockBadge = typeof mockRevise === 'boolean'
    ? mockRevise
    : (reviseEnabled ? describeTemplateReviseTransport().mock : false);



  return (
    <section className="template-gallery">
      <div className="template-intro">
        <div>
          <h3>选择小程序模板</h3>
          <p>点卡片只是选中候选，点「就用这套」才会把它换成当前版本。</p>
          {/* B4 规则 1：先讲清真实结构有几套，避免把同一结构的两种配色当成两套骨架。 */}
          <p className="template-structure-hint">{coverage.text}</p>
          {statusHint ? <p className="template-intro-hint">{statusHint}</p> : null}
        </div>
        {typeof onOpenReferenceReconstruct === 'function' ? (
          <div className="template-intro-actions">
            <button
              type="button"
              id="template-open-reconstruct"
              className="template-reconstruct-entry"
              onClick={onOpenReferenceReconstruct}
            >
              <ImageIcon size={15} aria-hidden="true" />
              按参考图重构
            </button>
          </div>
        ) : null}
      </div>

      <div className="template-grid">
        {list.map((item) => {
          const isSelected = item.id === selectedId;
          const isPreviewed = item.id === previewedId && !isSelected;
          const status = statusById[item.id] ?? null;
          const cardClass = `template-card${isSelected ? ' is-selected' : ''}${isPreviewed ? ' is-preview' : ''}${status ? ` is-${status.tone}` : ''}`;
          const recipeName = viewModelsByTemplateId[item.id] && viewModelsByTemplateId[item.id].recipe
            ? viewModelsByTemplateId[item.id].recipe.displayName
            : null;
          const structure = describeTemplateStructure(item.id);
          return (
            <button
              type="button"
              key={item.id}
              className={cardClass}
              onClick={() => setPreviewId(item.id)}
              aria-current={status && status.isCurrent ? 'true' : undefined}
              aria-label={`预览模板：${item.name}`}
            >
              <div className="template-visual">
                {item.badge ? <span className="template-badge">{item.badge}</span> : null}
                {isPreviewed ? (
                  <span className="template-status is-candidate">预览中</span>
                ) : status ? (
                  <span className={`template-status is-${status.tone}`}>{status.label}</span>
                ) : null}
                <MiniProgramPreview
                  viewModel={viewModelsByTemplateId[item.id]}
                  size="compact"
                />
              </div>
              <div className="template-body">
                <div className="template-head">
                  <h3>{item.name}</h3>
                  {isSelected ? (
                    <span className="template-check">
                      <Check size={14} />
                    </span>
                  ) : null}
                </div>
                {item.summary ? <p className="template-summary">{item.summary}</p> : null}
                <div className="template-meta">
                  {status && status.referenceTag ? (
                    <span className="template-source is-reference">{status.referenceTag}</span>
                  ) : null}
                  {item.source ? <span className="template-source">{item.source}</span> : null}
                  {recipeName ? (
                    <span className="template-recipe" title={structure.note}>
                      {structure.badge || recipeName}
                    </span>
                  ) : null}
                  {/* B3：不再展示裸百分比（分数是本地覆盖率估算，不是概率）。 */}
                  {item.customized ? <span className="template-customized">已定制</span> : null}
                  {item.briefHits > 0 ? (
                    <span className="template-brief">描述命中 {item.briefHits}</span>
                  ) : null}
                </div>
                {item.note ? <p className="template-note">{item.note}</p> : null}
              </div>
            </button>
          );
        })}
      </div>

      {/* F2（BUG-1）：没有候选时不再只剩「按参考图重构」一条路。
          默认模板走既有注册表 + 既有候选服务，生成后仍要点「就用这套」才采用。 */}
      {list.length === 0 ? (
        <section
          className="template-empty"
          role="region"
          aria-label="默认模板入口"
          id="template-empty-state"
        >
          <h4>还没有候选页面骨架</h4>
          <p>
            不需要上传参考图：可以直接用仓库里已登记的默认模板生成候选，再逐张检查、点「就用这套」采用。
            想按截图重构布局，也可以继续走参考图入口。
          </p>
          <div className="template-empty-actions">
            {typeof onUseDefaultTemplate === 'function' ? (
              <button
                type="button"
                id="template-use-default"
                className="primary-button"
                aria-label="使用默认模板生成候选"
                disabled={useDefaultBusy}
                onClick={onUseDefaultTemplate}
              >
                {useDefaultBusy ? '正在准备默认模板…' : '使用默认模板'}
              </button>
            ) : null}
            {typeof onOpenReferenceReconstruct === 'function' ? (
              <button
                type="button"
                id="template-empty-reconstruct"
                className="ghost-button"
                aria-label="按参考图重构页面骨架"
                onClick={onOpenReferenceReconstruct}
              >
                按参考图重构
              </button>
            ) : null}
          </div>
          {useDefaultError ? <p className="screen-ref-error" role="alert">{useDefaultError}</p> : null}
        </section>
      ) : null}

      {selected ? (
        <div className="template-detail">
          <div className="template-detail-info">
            <div className="template-detail-head">
              <div className="template-detail-title">
                <span className="template-detail-kicker">
                  {isPreviewing
                    ? '已选中（还没换掉当前版本）'
                    : (statusById[selected.id] ? statusById[selected.id].label : '当前选中')}
                </span>
                <h3>{selected.name}</h3>
              </div>
              <PreviewLaunchButton
                projectPath={previewProjectPath}
                viewModel={viewModelsByTemplateId[selected.id]}
                templateName={selected.name}
                onPrepareProject={onPrepareProject}
                className="template-detail-launch"
              />
            </div>
            {isPreviewing ? (
              <p className="template-detail-status">
                这只是候选，当前使用仍是「{list.find((item) => item.id === selectedId)?.name || '原来的模板'}」。
              </p>
            ) : statusById[selected.id] ? (
              <p className="template-detail-status">{statusById[selected.id].note}</p>
            ) : (selected.summary ? <p>{selected.summary}</p> : null)}
            <div className="template-detail-meta">
              {selected.source ? <span>{selected.source}</span> : null}
              {selectedRecipe ? <span>{selectedRecipe}</span> : null}
              {/* 详情区同样不展示裸百分比，改用上面的推荐理由与描述。 */}
            </div>


            {/* B5 规则 3：预览与采用分开，采用要一次明确动作。 */}
            {isPreviewing ? (
              <div className="template-apply-row">
                <button
                  type="button"
                  className="primary-button template-apply-button" data-jump-id="template-apply"
                  onClick={() => {
                    onSelect?.(selected.id);
                    setPreviewId(null);
                  }}
                  aria-label={`就用这套：${selected.name}`}
                >
                  就用这套
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => setPreviewId(null)}
                >
                  继续看当前的
                </button>
              </div>
            ) : null}

            {/* 唯一主输入框：模式开关区分「修改当前页面」与「重新匹配候选」，不再各摆一个输入框。 */}
            {reviseEnabled ? (
              <TemplateRevisePanel
                presentation={presentation}
                templateName={selected.name}
                canRevise={!refining && Boolean(selected)}
                disabled={refining}
                refining={refining}
                refineError={refineError}
                canUndo={canUndo}
                onRevise={onRevise}
                onRefine={onRefine}
                onUndo={onUndo}
                onClearError={onClearReviseError}
                mock={mockBadge}
              />
            ) : null}

            <p className="template-detail-hint template-relaunch-hint">
              修改或切换模板后，预览不会自动更新，请再次点击「预览新模块」查看重新渲染后的页面
            </p>

            <SatisfactionPrompt
              question={SATISFACTION.question}
              action={SATISFACTION.action}
              onConfirm={onConfirm}
              disabled={!selectedId || refining || isPreviewing}
            />
          </div>
        </div>
      ) : null}
    </section>
  );
}