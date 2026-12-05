const ZONES = [
  {
    id: 'operations',
    title: '门店经营资料',
    description: '填写门店与菜品资料，也可以上传菜单图片自动整理菜品。',
    parts: [
      { id: 'store-basic', prop: 'basic' },
      { id: 'store-dishes', prop: 'dishes' },
    ],
  },
  {
    id: 'appearance',
    title: '风格与图片素材',
    description: '选择整体配色并补充门店环境图片；参考图重构已移到「页面骨架」阶段。',
    parts: [
      { id: 'store-style', prop: 'style' },
      { id: 'store-environment', prop: 'environment' },
    ],
  },
];

export default function StoreInfoSections({ basic, dishes, style, environment, onOpenReferenceReconstruct }) {
  const content = { basic, dishes, style, environment };
  return (
    <div className="store-info-sections" aria-label="门店资料两分区">
      {ZONES.map((zone, index) => (
        <section
          className="store-info-zone"
          id={zone.id}
          aria-label={zone.title}
          key={zone.id}
        >
          <header className="store-info-zone-head">
            <span className="store-info-zone-index" aria-hidden="true">{index + 1}</span>
            <div>
              <h3>{zone.title}</h3>
              <p>{zone.description}</p>
            </div>
          </header>
          <div className="store-info-zone-body">
            {zone.parts.map((part) => (
              <div className="store-info-zone-part" id={part.id} key={part.id}>
                {content[part.prop]}
              </div>
            ))}
          </div>
        </section>
      ))}
      {typeof onOpenReferenceReconstruct === 'function' ? (
        <section className="store-info-zone store-info-reference-entry" aria-label="参考图重构入口">
          <div className="store-info-zone-head">
            <div>
              <h3>已有页面参考截图？</h3>
              <p>这里只提供跳转；上传、识别和候选构建统一在「页面骨架 → 参考图重构」完成。</p>
            </div>
            <button
              type="button"
              id="store-reference-reconstruct-entry"
              className="btn btn-ghost"
              onClick={onOpenReferenceReconstruct}
            >
              按参考图重构
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}