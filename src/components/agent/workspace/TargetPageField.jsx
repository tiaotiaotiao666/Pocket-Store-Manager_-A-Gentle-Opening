/**
 * E1-C（T3）：目标页面选择 —— 本轮**只开放菜单页**，其它 7 页禁用并给出原因。
 *
 * 约束：
 * - 只吃 props（`pages` 由 `workspaceModel.normalizeERoundTargetPages` 归一），不读全局、不调 IPC；
 * - 不可选页面必须**文字说明原因**，不能只靠灰色；
 * - 每个可交互控件都有可读名称（`aria-label`）与稳定 `id`（映射 UIA automation_id）。
 */

export default function TargetPageField({ pages, value = null, disabled = false, onSelect, idPrefix = 'ws-target-page' }) {
  const list = pages && Array.isArray(pages.pages) ? pages.pages : [];
  const note = (pages && pages.note) || '';
  const enabledCount = list.filter((page) => page.enabled).length;

  function select(page) {
    if (disabled || !page.enabled) return;
    if (typeof onSelect === 'function') onSelect(page.id);
  }

  return (
    <section className="ws-field" id="ws-target-page-field" role="group" aria-label="目标页面选择">
      <div className="ws-field-header">
        <span className="ws-field-label" id="ws-target-page-label">目标页面（一次只改一个页面）</span>
        <span className="ws-field-meta" role="note" aria-label="可选页面数量">
          {enabledCount > 0 ? `可选 ${enabledCount} / ${list.length} 页` : '当前没有可选页面'}
        </span>
      </div>
      <div className="ws-page-list" role="radiogroup" aria-label="目标页面（单选）" aria-labelledby="ws-target-page-label">
        {list.map((page) => (
          <div
            key={page.id}
            id={`${idPrefix}-${page.id}`}
            className={`ws-page-option${page.enabled ? '' : ' ws-page-option-disabled'}${value === page.id ? ' ws-page-option-active' : ''}`}
            role="radio"
            aria-checked={value === page.id}
            aria-disabled={!page.enabled || Boolean(disabled)}
            // 可读名称里带原因：无障碍树只暴露 aria-label，内层「原因」节点读不到，
            // 所以不可选页面必须把原因写进名字里（UIA 断言也校验这一点）。
            aria-label={`${page.label}（${page.id}）${page.enabled ? '' : `，本轮不可选：${page.reason || '平台未给出可改事实'}`}`}
            tabIndex={page.enabled && !disabled ? 0 : -1}
            data-page-id={page.id}
            data-enabled={page.enabled ? 'true' : 'false'}
            onClick={() => select(page)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                select(page);
              }
            }}
          >
            <span className="ws-page-option-title">{page.label}</span>
            <code className="ws-page-option-id">{page.id}</code>
            {page.enabled ? null : (
              <span className="ws-page-option-reason" role="note" aria-label={`${page.label}不可选原因`}>
                {page.reason}
              </span>
            )}
          </div>
        ))}
      </div>
      {note ? (
        <p className="ws-field-hint" role="note" aria-label="页面事实来源说明">{note}</p>
      ) : null}
      {pages && pages.blockedNote ? (
        <p
          className="ws-field-hint ws-field-hint-warn"
          role="note"
          aria-label="目标页全部被平台禁用"
          id="ws-target-page-blocked"
          data-all-disabled="true"
        >
          {pages.blockedNote}
        </p>
      ) : null}
    </section>
  );
}
