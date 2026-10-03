import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@appica/ui-react/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogBody, DialogFooter } from '@appica/ui-react/dialog';
import { Textarea } from '@appica/ui-react/textarea';
import { ArrowRight, ChevronDown, Copy, ExternalLink, GitPullRequest, RefreshCw } from 'lucide-react';
import { copyNoteText } from './copy-note-text.mjs';
import { buildPullRequestReviewPrompt, hasCurrentPullRequestResult, PULL_REQUEST_CACHE_TTL_MS, pullRequestLoading, pullRequestNotice, pullRequestPreviewItems, requirePullRequestSnapshot } from './pull-request-review.mjs';

export function ProjectPullRequestLoading({ snapshot }) {
  if (!pullRequestLoading(snapshot)) return null;
  return <span className="project-pr-loading" role="status" aria-label="正在检查 PR" title="正在检查 PR"><RefreshCw size={16} strokeWidth={1.8} aria-hidden="true" /></span>;
}

export function ProjectPullRequestNotice({ project, onReview }) {
  const notice = pullRequestNotice(project.pullRequests);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { if (!notice) setExpanded(false); }, [Boolean(notice)]);
  if (!notice) return null;
  const preview = pullRequestPreviewItems(project.pullRequests);
  const previewId = `project-pr-preview-${project.id}`;
  const repository = project.pullRequests.repository;
  const allPullRequestsUrl = typeof repository === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
    ? `https://github.com/${repository}/pulls` : null;
  return (
    <section className="project-pr-notice is-attention" aria-label={`${project.name} 的未处理 PR`}>
      <div className="project-pr-header">
        <button type="button" className="project-pr-summary" aria-expanded={expanded} aria-controls={previewId} onClick={() => setExpanded((value) => !value)}>
          <GitPullRequest size={18} strokeWidth={1.8} aria-hidden="true" />
          <div className="project-pr-copy"><strong>{notice.title}</strong><p>{notice.detail}</p></div>
          <ChevronDown size={16} className="project-pr-chevron" aria-hidden="true" />
        </button>
        <button type="button" className="project-pr-action" aria-haspopup="dialog" onClick={() => onReview(project)}>
          <Copy size={15} aria-hidden="true" />复制审核推进指令
        </button>
      </div>
      <div id={previewId} className="project-pr-preview" hidden={!expanded}>
          {preview.length ? <ul className="project-pr-list">{preview.slice(0, 5).map((pr) => (
            <li key={pr.number}>
              {pr.url ? <a className="project-pr-item-link" href={pr.url} target="_blank" rel="noopener noreferrer"><span className="project-pr-number">#{pr.number}</span><span>{pr.title}</span><ExternalLink size={13} aria-hidden="true" /></a> : <div className="project-pr-item-text"><span className="project-pr-number">#{pr.number}</span><span>{pr.title}</span></div>}
              {(pr.sourceBranch || pr.targetBranch) && <p className="project-pr-branches"><span>{pr.sourceBranch || '来源分支未提供'}</span><ArrowRight size={12} aria-hidden="true" /><span>{pr.targetBranch || '目标分支未提供'}</span></p>}
            </li>
          ))}</ul> : <p className="project-pr-preview-empty">清单正在更新，复制指令时会重新核对。</p>}
          {(preview.length > 5 || project.pullRequests.truncated) && <p className="project-pr-preview-more">这里展示前 {Math.min(5, preview.length)} 条 PR。{allPullRequestsUrl && <a href={allPullRequestsUrl} target="_blank" rel="noopener noreferrer">在 GitHub 查看全部</a>}</p>}
      </div>
    </section>
  );
}

export function PullRequestReviewDialog({ project, api, onSnapshot, onClose }) {
  const [snapshot, setSnapshot] = useState(project.pullRequests ?? null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [prompt, setPrompt] = useState('');
  const [copyState, setCopyState] = useState('idle');
  const requestRef = useRef(0);
  const fieldRef = useRef(null);
  const returnFocusRef = useRef(globalThis.document?.activeElement);

  async function copyPrompt(text, requestId = requestRef.current) {
    setCopyState('copying');
    let copied = false;
    try { copied = await copyNoteText(text, { timeoutMs: 3000 }); } catch { /* Keep the full text visible. */ }
    if (requestRef.current !== requestId) return;
    setCopyState(copied ? 'copied' : 'manual');
  }

  async function refreshSnapshot(autoCopy = false) {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    setPrompt('');
    setCopyState('idle');
    try {
      const result = await api(`/api/v1/projects/${encodeURIComponent(project.id)}/pull-requests?refresh=1`);
      if (requestRef.current !== requestId) return;
      const next = requirePullRequestSnapshot(result, project.id);
      setSnapshot(next);
      onSnapshot(project.id, next);
      if (next.state === 'open' && hasCurrentPullRequestResult(next)) {
        const text = buildPullRequestReviewPrompt(project, next);
        setPrompt(text);
        setLoading(false);
        if (autoCopy) await copyPrompt(text, requestId);
      } else if (!hasCurrentPullRequestResult(next)) {
        setError({
          message: next.message || '暂时无法确认最新 PR 状态。',
          requiredAction: next.requiredAction || '请确认 GitHub 已连接，然后重新检查。',
        });
      }
    } catch (cause) {
      if (requestRef.current !== requestId) return;
      setError({
        message: cause.message || '暂时无法读取 PR 状态。',
        requiredAction: cause.required_action || '请确认 Cockpit 与 GitHub 可以连接，然后重新检查。',
      });
    } finally {
      if (requestRef.current === requestId) setLoading(false);
    }
  }

  useEffect(() => {
    const wantsCopy = pullRequestNotice(project.pullRequests)?.action === 'review';
    refreshSnapshot(wantsCopy);
    return () => { requestRef.current += 1; };
  }, [project.id]);

  useEffect(() => {
    if (!prompt) return;
    const expiresIn = Date.parse(snapshot?.checkedAt ?? '') + PULL_REQUEST_CACHE_TTL_MS - Date.now();
    const timer = setTimeout(() => {
      requestRef.current += 1;
      setPrompt('');
      setCopyState('idle');
      setError({ message: '这份 PR 清单已到更新时间。', requiredAction: '请重新检查后再复制最新的审核指令。' });
    }, Math.max(0, Number.isFinite(expiresIn) ? expiresIn : 0));
    return () => clearTimeout(timer);
  }, [prompt, snapshot?.checkedAt]);

  const currentNotice = pullRequestNotice(snapshot, { showClear: true });
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="ugk-dialog pr-review-dialog" closeButton closeLabel="关闭" finalFocus={returnFocusRef}>
        <DialogHeader>
          <DialogTitle>审核推进指令 · {project.name}</DialogTitle>
          <DialogDescription>复制后贴到这个项目的 AI 会话中，逐项审核并给出下一步。</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {loading ? <p className="pr-review-state" role="status">正在核对 GitHub 上最新的开放 PR…</p> : error ? (
            <div className="pr-review-error" role="alert">
              <strong>{error.message}</strong>
              <p>项目代码和已有改动不受影响。</p>
              <p>{error.requiredAction}</p>
            </div>
          ) : !prompt ? (
            <p className="pr-review-state" role="status">{currentNotice?.title || 'PR 状态尚未确认'}；无需复制审核指令。</p>
          ) : (
            <>
              <div className="pr-review-count"><GitPullRequest size={18} aria-hidden="true" /><strong>{currentNotice?.title}</strong><span>包含草稿 · 所有目标分支</span></div>
              <label className="pr-review-label" htmlFor="pull-request-review-prompt">完整指令</label>
              <Textarea id="pull-request-review-prompt" ref={fieldRef} className="pr-review-prompt" value={prompt} readOnly spellCheck={false} rows={14} />
              <p className={`pr-review-copy-status${copyState === 'manual' ? ' needs-manual' : ''}`} role="status" aria-live="polite">
                {copyState === 'copied' ? '已复制，可贴到此项目的会话中。' : copyState === 'copying' ? '正在复制完整指令…' : copyState === 'manual' ? '自动复制未成功，请选择上方完整指令后手动复制。' : '可复制或选择上方完整指令手动复制。'}
              </p>
            </>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="soft" size="sm" onClick={() => refreshSnapshot(false)} disabled={loading || copyState === 'copying'}><RefreshCw size={15} aria-hidden="true" />重新检查</Button>
          {prompt && <Button variant="soft" size="sm" onClick={() => { fieldRef.current?.focus(); fieldRef.current?.select(); }}>选择完整指令</Button>}
          {prompt && <Button variant="primary" size="sm" onClick={() => refreshSnapshot(true)} disabled={loading || copyState === 'copying'}><Copy size={15} aria-hidden="true" />{copyState === 'copied' ? '再次复制' : '复制完整指令'}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
