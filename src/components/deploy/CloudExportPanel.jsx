import { useEffect, useRef, useState } from 'react';
import { Cloud } from 'lucide-react';
import contract from '../../../contracts/cloud-export.v1.json';

const messages = {
  CLOUD_ORIGIN_INVALID: '请将 POCKET_CLOUD_EXPORT_ORIGIN 配置为受信任的 HTTPS 源后重启应用。',
  CLOUD_AUTH_EXPIRED: '会话已过期，请重新登录。',
  CLOUD_NETWORK_ERROR: '桌面请求未完成。可重新查询云端任务，任务状态以云端记录为准。',
  CLOUD_PLAN_UNSUPPORTED: '云端演示仅支持已登记的正式模板，暂不支持本地私有前端或回退配方。',
  CLOUD_PLAN_INVALID: '当前计划未通过 Composer 检查，请先检查导出配置和模板。',
  CLOUD_TASK_NOT_LOCAL: '此任务缺少当前本地项目、云端项目和账号的提交记录。请切回原项目，或用原快照重试提交。',
  CLOUD_ARTIFACT_BYTES_MISMATCH: 'ZIP 的下载字节数与云端记录不符，请重新下载。',
  CLOUD_ARTIFACT_METADATA_MISMATCH: '下载响应的产物身份或摘要与任务记录不符。',
  ARTIFACT_ZIP_DIGEST_MISMATCH: 'ZIP 的本地摘要与任务记录不符，请重新下载。',
  ARTIFACT_TREE_DIGEST_MISMATCH: '本地目录树摘要与产物记录不符。',
  ARTIFACT_CONFIG_MISMATCH: '工程的运行时、门店或业务版本与提交快照不一致。',
  CLOUD_ARTIFACT_NOT_IMPORTED: '请先下载并完成本地复验。',
  APPID_VERIFY_FAILED: '微信运行副本未通过 AppID 或工程一致性检查。',
  ARTIFACT_IDENTITY_MISMATCH: '产物与已提交快照、门店或业务版本不一致。',
  CLOUD_LOCAL_TREE_CHANGED: '已导入的工程发生变化，请核对来源记录和目录。',
  APPID_NOT_APPLIED: '请先在当前本地项目里填写并保存正式微信 AppID，再打开开发者工具。',
  DEVTOOLS_NOT_FOUND: '请安装微信开发者工具或将本机 WX_CLI_PATH 配置为 cli.bat。',
  SERVICE_PORT_DISABLED: '请在微信开发者工具设置中开启服务端口，再重试。',
  NOT_LOGGED_IN: '请在微信开发者工具中登录后重试。',
  DEVTOOLS_LAUNCH_FAILED: '微信 CLI 打开请求失败。请检查本机 CLI、登录和服务端口后重试。',
};
const stateText = { queued: '排队中', running: '运行中', reconciling: '复验中', succeeded: '云端任务成功', failed: '云端任务失败', cancelled: '已取消' };
const stages = { compose: '生成工程', package: '打包', store: '存储', verifying: '复验', verify: '复验' };

function explain(code) {
  return messages[code] || contract.errorCodes[code]?.meaning
    || (code?.startsWith('ZIP_') ? 'ZIP 未通过安全检查。' : '操作未完成，请核对当前选择后重试。');
}

function Hash({ label, value }) {
  const [copied, setCopied] = useState(false);
  if (!value) return null;
  return <span className="cloud-export-hash">{label} <code>{value.slice(0, 18)}…</code>{' '}
    <button type="button" onClick={() => navigator.clipboard.writeText(value).then(() => setCopied(true), () => setCopied(false))}>
      {copied ? '已复制' : '复制完整值'}
    </button>
  </span>;
}

export default function CloudExportPanel({ api, localId, localName, revision, exportPlan }) {
  const [status, setStatus] = useState(null);
  const [projects, setProjects] = useState([]);
  const [storeId, setStoreId] = useState('');
  const [configVersion, setConfigVersion] = useState('');
  const [catalogVersion, setCatalogVersion] = useState('');
  const [jobId, setJobId] = useState('');
  const [job, setJob] = useState(null);
  const [importedPath, setImportedPath] = useState('');
  const [wechatPath, setWechatPath] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(null);
  const [queryError, setQueryError] = useState(null);
  const guard = useRef(0);
  const busyRef = useRef(false);
  const access = useRef(null);
  const projectId = status?.project?.projectId;
  const context = { localId, projectId };

  async function refreshProjects(epoch) {
    const result = await api.projects({ localId });
    if (epoch !== guard.current) return;
    if (result.ok) setProjects(result.data);
    else setError(result.code);
  }

  useEffect(() => {
    const epoch = ++guard.current;
    api.status().then((result) => {
      if (epoch !== guard.current || !result.ok) return;
      setStatus(result.data);
      if (result.data.signedIn) void refreshProjects(epoch);
    });
    return () => { guard.current += 1; };
  }, [api, localId]);

  function clearTask() {
    setJob(null);
    setJobId('');
    setImportedPath('');
    setWechatPath('');
    setQueryError(null);
  }

  async function perform(label, call, completed, replace = false) {
    if (busyRef.current && !replace) return;
    busyRef.current = true;
    const epoch = ++guard.current;
    setBusy(label);
    setError(null);
    try {
      const result = await call();
      if (epoch !== guard.current) return;
      if (result.ok) await completed(result.data, epoch);
      else {
        setError(result.code);
        if (result.code === 'CLOUD_AUTH_EXPIRED') {
          clearTask();
          setProjects([]);
          setStatus((previous) => ({ ...previous, signedIn: false, project: null }));
        }
      }
    } catch {
      if (epoch === guard.current) setError('CLOUD_LOCAL_OPERATION_FAILED');
    } finally {
      if (epoch === guard.current) {
        busyRef.current = false;
        setBusy('');
      }
    }
  }

  function showJob(data) {
    setJob(data);
    setJobId(data.jobId);
    setQueryError(null);
  }

  useEffect(() => {
    if (!job?.jobId || !projectId || busy || queryError || contract.response.terminalStates.includes(job.state)) return;
    const epoch = guard.current;
    let cancelled = false;
    const poll = setTimeout(async () => {
      const response = await api.job({ localId, projectId, jobId: job.jobId }).catch(() => ({ code: 'CLOUD_NETWORK_ERROR' }));
      if (cancelled || epoch !== guard.current) return;
      if (response.ok) showJob(response.data);
      else if (response.code === 'CLOUD_AUTH_EXPIRED') {
        clearTask();
        setProjects([]);
        setError(response.code);
        setStatus((previous) => ({ ...previous, signedIn: false, project: null }));
      } else setQueryError(response.code);
    }, 2000);
    return () => { cancelled = true; clearTimeout(poll); };
  }, [api, busy, job, localId, projectId, queryError]);

  if (!localId) return null;
  const confirmedStore = storeId.trim();
  const binding = { storeId: confirmedStore, storeConfigVersion: Number(configVersion), catalogVersion: Number(catalogVersion) };
  const canSubmit = Boolean(exportPlan?.ok && !exportPlan.plan.frontendPack && !exportPlan.plan.recipeFallback
    && confirmedStore && confirmedStore === status?.project?.storeId && /^\d+$/.test(configVersion) && /^\d+$/.test(catalogVersion)
    && Number.isSafeInteger(binding.storeConfigVersion) && Number.isSafeInteger(binding.catalogVersion));
  return (
    <details className="export-review cloud-export">
      <summary><Cloud aria-hidden="true" size={17} /> 云端生成 · 模板演示</summary>
      <div className="cloud-export-content">
        <p>当前本地项目 <strong>{localName || localId}</strong></p>
        <p>云端环境 <code>{status ? status.environment || '配置无效' : '正在读取'}</code></p>
        {status && !status.environment && <p role="alert">{messages.CLOUD_ORIGIN_INVALID}</p>}
        {!status?.signedIn ? (
          <form className="cloud-export-row" onSubmit={(event) => {
            event.preventDefault();
            const accessCode = access.current.value;
            access.current.value = '';
            void perform('正在登录', () => api.login({ localId, accessCode }), async (data, epoch) => {
              clearTask(); setStatus(data);
              await refreshProjects(epoch);
            });
          }}>
            <label>演示访问码 <input ref={access} type="password" autoComplete="off" maxLength={512} required /></label>
            <button type="submit" disabled={!status?.environment || !!busy}>登录</button>
          </form>
        ) : (
          <>
            <div className="cloud-export-row">
              <label>云端项目 <select value={projectId || ''} onChange={(event) => {
                const nextId = event.target.value || null;
                clearTask(); setStoreId(''); setConfigVersion(''); setCatalogVersion('');
                setStatus((previous) => ({ ...previous, project: null }));
                void perform('正在核对云端项目', () => api.select({ localId, projectId: nextId }), setStatus, true);
              }}>
                <option value="">选择云端项目</option>
                {projects.map((project) => <option key={project.projectId} value={project.projectId}>{project.name} · {project.storeId}</option>)}
              </select></label>
              <button type="button" disabled={!!busy} onClick={() => void perform('正在查询项目', () => api.projects({ localId }), setProjects)}>刷新项目</button>
              <button type="button" onClick={() => {
                const epoch = ++guard.current;
                busyRef.current = false;
                setBusy(''); setError(null); setProjects([]); clearTask();
                setStatus((previous) => ({ ...previous, signedIn: false, project: null }));
                void api.logout({ localId }).then((result) => {
                  if (epoch === guard.current && result.ok) setStatus(result.data);
                });
              }}>退出云端</button>
            </div>
            <details><summary>新建云端项目</summary>
              <form className="cloud-export-row" onSubmit={(event) => {
                event.preventDefault();
                const fields = new FormData(event.currentTarget);
                void perform('正在创建项目', () => api.create({ localId, name: fields.get('name'), storeId: fields.get('storeId') }),
                  async (data, epoch) => {
                    clearTask(); setStoreId(''); setConfigVersion(''); setCatalogVersion('');
                    const selected = await api.select({ localId, projectId: data.projectId });
                    if (epoch !== guard.current) return;
                    if (selected.ok) setStatus(selected.data);
                    else setError(selected.code);
                    await refreshProjects(epoch);
                  });
              }}>
                <label>项目名 <input name="name" defaultValue={localName || ''} required maxLength={64} /></label>
                <label>云端门店 ID <input name="storeId" required maxLength={128} /></label>
                <button type="submit" disabled={!!busy}>创建项目</button>
              </form>
            </details>
            {projectId && <>
              <p>云端项目绑定门店 <code>{status.project.storeId}</code>。请核对目标环境的业务数据版本。</p>
              <form className="cloud-export-row" onSubmit={(event) => {
                event.preventDefault();
                if (!canSubmit) return;
                setImportedPath(''); setWechatPath('');
                void perform('正在提交快照', () => api.submit({ ...context, revision, plan: exportPlan.plan, binding }), showJob);
              }}>
                <label>确认门店 ID <input value={storeId} onChange={(e) => setStoreId(e.target.value)} required maxLength={128} /></label>
                <label>门店配置版本 <input inputMode="numeric" value={configVersion} onChange={(e) => setConfigVersion(e.target.value)} required maxLength={16} /></label>
                <label>商品目录版本 <input inputMode="numeric" value={catalogVersion} onChange={(e) => setCatalogVersion(e.target.value)} required maxLength={16} /></label>
                <button type="submit" disabled={!!busy || !canSubmit}>确认并提交当前快照</button>
              </form>
              {(!exportPlan?.ok || exportPlan.plan.frontendPack || exportPlan.plan.recipeFallback) && <p>{messages.CLOUD_PLAN_UNSUPPORTED}</p>}
              <p>云端任务使用模板和当前计划，省略本地海报。微信 AppID 在打开工具时从本机项目读取。</p>
              <form className="cloud-export-row" onSubmit={(event) => {
                event.preventDefault();
                if (jobId !== job?.jobId) { setImportedPath(''); setWechatPath(''); }
                void perform('正在查询任务', () => api.job({ ...context, jobId: jobId.trim() }), showJob);
              }}>
                <label>任务 ID <input value={jobId} onChange={(event) => setJobId(event.target.value)} maxLength={36} required /></label>
                <button type="submit" disabled={!!busy}>查询 / 恢复</button>
              </form>
            </>}
          </>
        )}
        {busy && <p role="status">{busy}…</p>}
        {error && <p role="alert">{explain(error)} <code>{error}</code></p>}
        {queryError && <p role="alert">自动查询暂停。{explain(queryError)} <code>{queryError}</code></p>}
        {job && <div className="cloud-export-result">
          <p role="status"><strong>{stateText[job.state]}</strong>{stages[job.stage] && ` · ${stages[job.stage]}`} · {job.jobId}</p>
          <p>绑定 {job.storeId} · 配置 v{job.storeConfigVersion} · 目录 v{job.catalogVersion}</p>
          {job.errorCode && <p>{explain(job.errorCode)} <code>{job.errorCode}</code></p>}
          {job.artifactId && <p>产物 <code>{job.artifactId}</code></p>}
          <Hash key={job.specDigest} label="快照摘要" value={job.specDigest} />
          <Hash key={job.zipSha256 || 'zip'} label="ZIP 摘要" value={job.zipSha256} />
          <Hash key={job.treeSha256 || 'tree'} label="目录树摘要" value={job.treeSha256} />
          <div className="cloud-export-row">
            {contract.response.retryableStates.includes(job.state) && <button type="button" disabled={!!busy} onClick={() =>
              void perform('正在取消任务', () => api.action({ ...context, jobId: job.jobId, action: 'cancel' }), showJob)}>取消任务</button>}
            {['failed', 'cancelled'].includes(job.state) && <button type="button" disabled={!!busy} onClick={() =>
              void perform('正在请求重试', () => api.action({ ...context, jobId: job.jobId, action: 'retry' }), showJob)}>重试云端任务</button>}
            {job.state === 'succeeded' && !importedPath && <button type="button" disabled={!!busy} onClick={() =>
              void perform('正在下载 ZIP 并独立复验', () => api.download({ ...context, jobId: job.jobId }), (data) => {
                showJob(data); setImportedPath(data.importedPath);
              })}>下载、复验并导入</button>}
            {importedPath && <button type="button" disabled={!!busy} onClick={() =>
              void perform('正在预检并调用微信 CLI', () => api.open({ ...context, jobId: job.jobId }), (data) => setWechatPath(data.projectPath))}>
              打开微信开发者工具</button>}
          </div>
          {importedPath && <><ul className="cloud-export-checks"><li>ZIP 已下载</li><li>本地 ZIP 摘要通过</li><li>本地目录树复验通过</li><li>本地工程已导入</li></ul>
            <p className="cloud-export-path"><code>{importedPath}</code></p></>}
          {wechatPath && <p className="cloud-export-path">微信 CLI 已接受打开请求。<br /><code>{wechatPath}</code></p>}
          {importedPath && <p>微信运行验收待完成。请检查编译结果、登录和门店数据，再验收点单、购物车和真机运行。</p>}
        </div>}
      </div>
    </details>
  );
}
