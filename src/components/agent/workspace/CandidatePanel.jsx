/**
 * E1-C（T3）：候选视图 —— 文件差异行数 / 截断提示 / revision+treeDigest / 四检查四态 / issues / 阻断原因。
 *
 * 口径（只读展示，不伪造点击）：
 * - 文件截断必须显式说明（`filesTruncated` + `filesTruncatedCount`），不静默丢文件；
 * - 四检查只有 PASS/FAIL/BLOCKED/NOT_RUN 四态，陈旧（stale）单独标记，未知原值降级 NOT_RUN 并保留原值；
 * - `partial` 不是第五态，只是一条显式标记（partial ≠ 通过）；
 * - issues 为 0 不等于通过（没有证据就写没有）；
 * - **E-F2：四项检查由 Agent / Runtime 在运行与修复回合里触发，本面板只读**——
 *   没有「重跑检查」入口；空 checks 一律读作 NOT_RUN，不得当成 PASS。
 */

import { WS_CANDIDATE_EMPTY_TEXT, WS_CHECKS_NOT_RUN_TEXT, WS_CHECKS_OWNERSHIP_TEXT } from './workspaceModel.mjs';

export default function CandidatePanel({ candidate, candidateStatus, candidateGuards }) {
  if (!candidate) {
    return (
      <section className="ws-field" id="ws-candidate-panel" role="region" aria-label="候选视图">
        <div className="ws-field-header">
          <span className="ws-field-label">候选视图（diff / 四检查 / issues）</span>
          <span className="ws-field-meta" role="status" aria-label="候选视图状态">
            {candidateStatus || 'NOT_RUN'}
          </span>
        </div>
        <p className="ws-field-hint" role="note" aria-label="候选视图为空提示">{WS_CANDIDATE_EMPTY_TEXT}</p>
        <p className="ws-field-hint" role="note" aria-label="四项检查触发归属" id="ws-checks-ownership">
          {WS_CHECKS_OWNERSHIP_TEXT}
        </p>
        <p className="ws-field-hint" role="note" aria-label="四项检查状态" id="ws-checks-not-run" data-checks-state="NOT_RUN">
          {WS_CHECKS_NOT_RUN_TEXT}
        </p>
      </section>
    );
  }

  const guards = candidateGuards || {};

  return (
    <section className="ws-field" id="ws-candidate-panel" role="region" aria-label="候选视图">
      <div className="ws-field-header">
        <span className="ws-field-label">候选视图（diff / 四检查 / issues）</span>
        <span
          className="ws-field-meta"
          role="status"
          aria-label="候选状态与 revision"
          id="ws-candidate-status"
        >
          {candidate.statusLabel} · revision {candidate.revision}
        </span>
      </div>

      <dl className="ws-facts" id="ws-candidate-facts" aria-label="候选身份与摘要">
        <div className="ws-fact">
          <dt>attemptId</dt>
          <dd>{candidate.attemptId || '未知'}</dd>
        </div>
        <div className="ws-fact">
          <dt>runId</dt>
          <dd>{candidate.runId || '未知'}</dd>
        </div>
        <div className="ws-fact">
          <dt>treeDigest</dt>
          <dd title={candidate.treeDigest}>{candidate.treeDigestShort}</dd>
        </div>
        <div className="ws-fact">
          <dt>基线版本</dt>
          <dd>{candidate.baseVersionId || '未知'}</dd>
        </div>
        <div className="ws-fact">
          <dt>目标页</dt>
          <dd>{candidate.targetPage || '未知'}</dd>
        </div>
        <div className="ws-fact">
          <dt>更新时间</dt>
          <dd>{candidate.updatedAt || '未知'}</dd>
        </div>
      </dl>

      <h4 className="ws-subheading" id="ws-file-heading">变更文件（{candidate.fileCount} 个）</h4>
      {candidate.files.length === 0 ? (
        <p className="ws-field-hint" role="note" aria-label="变更文件为空提示">
          候选树与基线一致：没有新增/修改/删除的文件（这不算“改好了”）
        </p>
      ) : (
        <ul className="ws-file-list" id="ws-file-list" aria-labelledby="ws-file-heading">
          {candidate.files.map((file) => (
            <li
              key={file.path}
              className={`ws-file-row ws-file-row-${file.status}`}
              data-file-status={file.status}
              aria-label={`文件 ${file.path}：${file.statusLabel}，新增 ${file.addedLines === null ? '未知' : file.addedLines} 行，删除 ${file.removedLines === null ? '未知' : file.removedLines} 行`}
            >
              <code className="ws-file-path">{file.path}</code>
              <span className="ws-badge">{file.statusLabel}</span>
              <span className="ws-file-delta">{file.deltaText}</span>
            </li>
          ))}
        </ul>
      )}
      <p
        className={`ws-field-hint${candidate.filesTruncated ? ' ws-field-hint-warn' : ''}`}
        role="note"
        aria-label="文件截断提示"
        id="ws-files-truncated"
        data-files-truncated={candidate.filesTruncated ? 'true' : 'false'}
      >
        {candidate.filesTruncatedText}
      </p>

      <h4 className="ws-subheading" id="ws-checks-heading">四项冻结检查（PASS / FAIL / BLOCKED / NOT_RUN）</h4>
      <p className="ws-field-hint" role="note" aria-label="四项检查触发归属" id="ws-checks-ownership">
        {WS_CHECKS_OWNERSHIP_TEXT}
      </p>
      {candidate.checks.length === 0 ? (
        <p
          className="ws-field-hint ws-field-hint-warn"
          role="note"
          aria-label="四项检查状态"
          id="ws-checks-not-run"
          data-checks-state="NOT_RUN"
        >
          {WS_CHECKS_NOT_RUN_TEXT}
        </p>
      ) : null}
      {candidate.checks.length === 0 ? null : (
        <ul className="ws-checks" id="ws-checks-list" aria-labelledby="ws-checks-heading">
          {candidate.checks.map((check) => (
            <li
              key={check.checkId}
              className="ws-check-row"
              data-check-id={check.checkId}
              data-check-status={check.status}
              data-check-stale={check.stale ? 'true' : 'false'}
              aria-label={`检查 ${check.checkId}：${check.statusLabel}${check.stale ? '，证据陈旧' : ''}`}
            >
              <span className="ws-check-name">{check.label}</span>
              <span className={`ws-badge ws-badge-${check.status.toLowerCase()}`}>{check.statusLabel}</span>
              {check.stale ? (
                <span className="ws-badge ws-badge-warn" role="note" aria-label={`${check.checkId} 证据陈旧`}>
                  证据陈旧（stale）
                </span>
              ) : null}
              <span className="ws-check-time">{check.at || '尚无时间戳'}</span>
            </li>
          ))}
        </ul>
      )}

      <h4 className="ws-subheading" id="ws-issues-heading">issues（{candidate.issues.length} 条）</h4>
      {candidate.issues.length === 0 ? (
        <p className="ws-field-hint" role="note" aria-label="issues 为空提示">
          没有 issues（0 条不代表通过：以四项检查状态为准）
        </p>
      ) : (
        <ul className="ws-issues" id="ws-issue-list" aria-labelledby="ws-issues-heading">
          {candidate.issues.map((issue, index) => (
            <li
              key={`${issue.checkId}-${issue.code}-${index}`}
              className="ws-issue-row"
              data-severity={issue.severity}
              aria-label={`问题 ${issue.checkId} ${issue.code}，严重度 ${issue.severity}`}
            >
              <span className="ws-issue-code">{issue.code}</span>
              <span className="ws-badge ws-badge-sev">{issue.severity}</span>
              <span className="ws-issue-location">{issue.locationText}</span>
              <span className="ws-issue-message">{issue.message}</span>
            </li>
          ))}
        </ul>
      )}

      <h4 className="ws-subheading" id="ws-block-heading">可采用结论</h4>
      <p className="ws-field-hint" role="note" aria-label="可采用结论" id="ws-can-adopt">
        {candidate.canAdoptText}
      </p>
      {candidate.blockReasons.length > 0 ? (
        <ul className="ws-blocks" id="ws-block-reasons" aria-labelledby="ws-block-heading">
          {candidate.blockReasons.map((reason) => (
            <li key={`${reason.code}-${reason.message}`} className="ws-block-row" aria-label={`阻断原因 ${reason.code}`}>
              <code className="ws-block-code">{reason.code}</code>
              <span className="ws-block-message">{reason.message}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {candidate.partial ? (
        <p className="ws-field-hint ws-field-hint-warn" role="note" aria-label="partial 标记" id="ws-candidate-partial">
          partial=true：微信验证 / 产物一致性未完成 —— 这不是通过，采用前必须二次确认
        </p>
      ) : null}
      {candidate.submission ? (
        <p className="ws-field-hint" role="note" aria-label="候选提交证据" id="ws-candidate-submission">
          提交证据：{candidate.submission.candidateId || '未知候选'} · revision {candidate.submission.revision || '?'} ·{' '}
          {candidate.submission.partial ? 'partial=true' : 'partial=false'} · {candidate.submission.at || '无时间戳'}
        </p>
      ) : (
        <p className="ws-field-hint" role="note" aria-label="候选未提交提示">
          还没有提交证据（NOT_RUN）：提交成功后才会有 submission 事实
        </p>
      )}
      {candidate.adopted ? (
        <p className="ws-field-hint" role="note" aria-label="已采用事实">
          已采用：版本 {candidate.adopted.versionId || '未知'}（{candidate.adopted.at || '无时间戳'}）
        </p>
      ) : null}
      {guards.rejectedCount ? (
        <p className="ws-field-hint ws-field-hint-warn" role="note" aria-label="过期响应丢弃记录" id="ws-candidate-guards">
          已丢弃 {guards.rejectedCount} 次过期响应（最近原因：{guards.lastRejectedReason || '未知'}）：旧响应不覆盖新候选
        </p>
      ) : null}
    </section>
  );
}
