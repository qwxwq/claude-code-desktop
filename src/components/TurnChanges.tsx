import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ChevronRight, FileDiff, Loader2, RefreshCw, Undo2, X } from 'lucide-react';
import type { TurnDiff, TurnFileChange, TurnRestoreReport, TurnReviewDetail, TurnReviewSummary } from '../types';
import '../styles/turnChanges.css';

const kinds = { added: '新增', modified: '修改', deleted: '删除' };
const actions = { added: '移除新增文件', modified: '还原修改', deleted: '重建删除的文件' };
const states = { ready: '可恢复', conflict: '有冲突', blocked: '无法恢复', restored: '已恢复' };
const hints = {
  ready: '',
  conflict: '文件在本轮结束后又发生变化，已阻止覆盖。',
  blocked: '当前无法安全恢复。请核对文件状态后刷新。',
  restored: '当前文件已恢复到本轮开始时的状态。',
};

function errorText(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

function size(bytes: number | null) {
  if (bytes === null) return '不存在';
  if (bytes < 1024) return bytes + ' B';
  return bytes < 1024 * 1024
    ? (bytes / 1024).toFixed(1) + ' KB'
    : (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function Dialog({ className, label, close, children }: {
  className: string;
  label: string;
  close: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      className={'turn-dialog ' + className}
      aria-label={label}
      onCancel={e => { e.preventDefault(); e.stopPropagation(); close(); }}
      onKeyDown={e => e.stopPropagation()}
      onMouseUp={e => e.stopPropagation()}
    >
      {children}
    </dialog>,
    document.body
  );
}

function DiffPreview({ reviewId, fileId }: { reviewId: string; fileId: string }) {
  const [diff, setDiff] = useState<TurnDiff>();
  const [error, setError] = useState('');
  useEffect(() => {
    let ignore = false;
    window.desktopAPI.getTurnDiff(reviewId, fileId).then(
      value => { if (!ignore) setDiff(value); },
      err => { if (!ignore) setError(errorText(err)); }
    );
    return () => { ignore = true; };
  }, [reviewId, fileId]);

  if (error) return <div className="tr-center" role="alert">读取差异失败。{error}</div>;
  if (!diff) return <div className="tr-center" role="status">正在读取差异…</div>;
  return (
    <div className="tr-diff" tabIndex={0} role="region" aria-label="本轮开始与结束时的文件差异">
      {diff.note && <p className="tr-note">{diff.note}</p>}
      {!diff.lines.length && !diff.note && <div className="tr-center">没有可展示的文本行</div>}
      <div className="tr-lines">
        {diff.lines.map((line, i) => (
          <div className={'tr-line tr-' + line.kind} key={i}>
            <span aria-hidden="true">{line.oldLine}</span>
            <span aria-hidden="true">{line.newLine}</span>
            <span>{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : line.kind === 'gap' ? '…' : ''}</span>
            <code>{line.text}</code>
          </div>
        ))}
      </div>
    </div>
  );
}

function ReviewDialog({ review, close }: { review: TurnReviewSummary; close: () => void }) {
  const [detail, setDetail] = useState<TurnReviewDetail>();
  const [revision, setRevision] = useState(0);
  const [activeId, setActiveId] = useState('');
  const [checked, setChecked] = useState(new Set<string>());
  const [confirm, setConfirm] = useState<TurnFileChange[]>([]);
  const [loading, setLoading] = useState(true);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<TurnRestoreReport>();

  useEffect(() => {
    let ignore = false;
    window.desktopAPI.getTurnReview(review.id).then(
      value => {
        if (ignore) return;
        setDetail(value);
        setActiveId(id => value.files.some(f => f.id === id) ? id : value.files[0]?.id || '');
        setLoading(false);
      },
      err => {
        if (ignore) return;
        setError(errorText(err));
        setDetail(undefined);
        setLoading(false);
      }
    );
    return () => { ignore = true; };
  }, [review.id, revision]);

  const files = detail?.files ?? [];
  const current = files.find(f => f.id === activeId);
  const ready = files.filter(f => f.state === 'ready');
  const batch = checked.size ? ready.filter(f => checked.has(f.id)) : ready;
  const busy = restoring || loading;

  function refresh() {
    setError('');
    setLoading(true);
    setChecked(new Set());
    setRevision(n => n + 1);
  }

  // Keep Tab navigation short even for a turn with hundreds of files.
  function moveFile(e: React.KeyboardEvent<HTMLLIElement>, index: number) {
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? files.length - 1 :
      e.key === 'ArrowDown' ? index + 1 : e.key === 'ArrowUp' ? index - 1 : null;
    if (next === null) return;
    e.preventDefault();
    if (!files[next]) return;
    setActiveId(files[next].id);
    e.currentTarget.parentElement?.children[next]?.querySelector('button')?.focus();
  }

  async function restore() {
    if (busy || !confirm.length) return;
    const ids = confirm.map(f => f.id);
    setRestoring(true);
    setConfirm([]);
    setReport(undefined);
    setError('');
    try {
      const result = await window.desktopAPI.restoreTurnFiles(review.id, ids);
      setReport(result);
      refresh();
    } catch (err) {
      // An interrupted IPC call could have completed some writes. Require a fresh check.
      setError('无法确认恢复结果，请刷新核对磁盘状态。' + errorText(err));
      setDetail(undefined);
    } finally {
      setRestoring(false);
    }
  }

  return (
    <Dialog className="turn-review-dialog" label="本轮文件变更" close={() => { if (!restoring) close(); }}>
      <header className="tr-bar">
        <FileDiff size={20} className="tr-accent" />
        <div className="tr-heading">
          <h2>本轮文件变更</h2>
          {detail && <div dir="ltr" title={detail.root}>{detail.root}</div>}
        </div>
        <button className="tr-icon" disabled={busy} onClick={() => { setReport(undefined); refresh(); }}
          title="重新检查磁盘状态" aria-label="刷新文件状态">
          <RefreshCw size={16} className={loading ? 'spin' : ''} />
        </button>
        <button className="tr-icon" disabled={restoring} onClick={close} title="关闭 (Esc)" aria-label="关闭">
          <X size={18} />
        </button>
      </header>
      {detail && (
        <div className="tr-scope">
          <span>仅比较工作目录内的文件内容，包含同期其他程序的改动。跳过依赖、构建目录、密钥和链接等。</span>
          {detail.warnings.map((warning, i) => <p key={i} className="tr-warn">{warning}</p>)}
        </div>
      )}
      {report && (
        <div className="tr-report" role="status">
          <span className={report.failures.length ? 'tr-warn' : 'tr-added'}>
            已恢复 {report.restored.length} 个文件{report.failures.length > 0 && '，' + report.failures.length + ' 个未恢复'}
          </span>
          {report.failures.map(item => <p key={item.path}><bdi>{item.path}</bdi> · {item.reason}</p>)}
        </div>
      )}
      {error ? (
        <p className="tr-center" role="alert">{error}</p>
      ) : !detail || !current ? (
        <p className="tr-center" role="status">{loading ? '正在检查工作区…' : '没有可供审阅的文件'}</p>
      ) : (
        <div className="tr-columns">
          <aside className="tr-sidebar" aria-label="变更文件">
            <div className="tr-list-title">
              <span>文件 {files.length}</span>
              {checked.size ? (
                <button onClick={() => setChecked(new Set())} disabled={busy}>清空勾选</button>
              ) : <span>{ready.length} 个可恢复</span>}
            </div>
            <ul aria-label="使用上下方向键逐个审阅文件">
              {files.map((file, index) => (
                <li key={file.id} className={activeId === file.id ? 'tr-current' : ''}
                  onKeyDown={e => moveFile(e, index)}>
                  <input
                    type="checkbox"
                    tabIndex={activeId === file.id ? 0 : -1}
                    checked={checked.has(file.id)}
                    aria-label={'选择 ' + file.path}
                    disabled={busy || file.state !== 'ready'}
                    onChange={e => {
                      const next = new Set(checked);
                      if (e.target.checked) next.add(file.id);
                      else next.delete(file.id);
                      setChecked(next);
                      setActiveId(file.id);
                    }}
                  />
                  <button className="turn-review-file" tabIndex={activeId === file.id ? 0 : -1}
                    aria-current={activeId === file.id} title={file.path}
                    onClick={() => setActiveId(file.id)}>
                    <bdi dir="ltr">{file.path}</bdi>
                    <span className="tr-file-status">
                      <span className={'tr-' + file.kind}>{kinds[file.kind]}</span>
                      {file.state !== 'ready' && (
                        <span className={file.state === 'restored' ? '' : 'tr-warn'}>{states[file.state]}</span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </aside>
          <section className="tr-preview" aria-label="文件预览">
            <div className="tr-file-head">
              <div className="tr-heading">
                <strong title={current.path} dir="ltr">{current.path}</strong>
                <div>本轮开始 {size(current.beforeBytes)} → 结束 {size(current.afterBytes)}</div>
              </div>
              <button className="btn-secondary turn-review-one" disabled={busy || current.state !== 'ready'}
                onClick={() => setConfirm([current])}>
                <Undo2 size={14} />恢复此文件
              </button>
            </div>
            {(current.reason || current.state !== 'ready') && (
              <p className={'tr-state ' + (current.state === 'restored' ? 'tr-added' : 'tr-warn')}>
                {current.reason || hints[current.state]}
              </p>
            )}
            <DiffPreview key={current.id + ':' + revision} reviewId={review.id} fileId={current.id} />
          </section>
        </div>
      )}
      {detail && (
        <footer className="tr-footer">
          <span>
            {busy ? (restoring ? '正在逐项恢复…' : '正在刷新…') :
              checked.size ? '已勾选 ' + checked.size + ' 个文件' :
              '只恢复可用项，跳过有冲突或已恢复的文件。'}
          </span>
          <button className="btn-primary turn-review-batch" disabled={busy || !batch.length}
            onClick={() => setConfirm(batch)}>
            {restoring ? <Loader2 className="spin" size={15} /> : <Undo2 size={15} />}
            {checked.size ? '恢复所选' : ready.length === files.length ? '全部恢复' : '恢复可用项'} ({batch.length})
          </button>
        </footer>
      )}
      {confirm.length > 0 && (
        <Dialog className="turn-review-confirm" label="确认恢复" close={() => setConfirm([])}>
          <h2><AlertTriangle size={18} className="tr-warn" />确认恢复 {confirm.length} 个文件？</h2>
          <p>以下文件将恢复到本轮开始时的状态。请核对其中是否有你或其他程序的修改。</p>
          <ul>
            {confirm.map(file => (
              <li key={file.id}>
                <span className={file.kind === 'added' ? 'tr-deleted' : ''}>{actions[file.kind]}</span>
                <bdi dir="ltr">{file.path}</bdi>
              </li>
            ))}
          </ul>
          <p>写入前会重新检查文件，跳过本轮结束后又有变化的项目。</p>
          <footer>
            <button className="btn-secondary" onClick={() => setConfirm([])}>取消</button>
            <button className="btn-primary turn-review-commit" disabled={busy} onClick={restore}>确认恢复</button>
          </footer>
        </Dialog>
      )}
    </Dialog>
  );
}

export function TurnChanges({ review }: { review: TurnReviewSummary }) {
  const [open, setOpen] = useState(false);
  const count = review.added + review.modified + review.deleted;
  if (!count) {
    return review.warning ? (
      <details className="turn-review-note">
        <summary>文件跟踪受限</summary>
        <p>{review.warning}</p>
      </details>
    ) : null;
  }
  return (
    <>
      <button className="turn-review-open" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <FileDiff size={16} className="tr-accent" />
        <strong>本轮变更 · {count} 个文件</strong>
        {(['added', 'modified', 'deleted'] as const).map(kind => (
          review[kind] > 0 && <span key={kind} className={'tr-' + kind}>{kinds[kind]} {review[kind]}</span>
        ))}
        {review.warning && <span className="tr-warn" title={review.warning}>跟踪受限</span>}
        <span className="tr-link">审阅<ChevronRight size={14} /></span>
      </button>
      {open && <ReviewDialog key={review.id} review={review} close={() => setOpen(false)} />}
    </>
  );
}
