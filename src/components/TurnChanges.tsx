import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ChevronRight, FileDiff, FolderOpen, Loader2, RefreshCw, Save, Undo2, X } from 'lucide-react';
import type { TurnDiff, TurnFileChange, TurnRestoreReport, TurnReviewDetail, TurnReviewSummary } from '../types';
import '../styles/turnChanges.css';

const kinds = { added: '新增', modified: '修改', deleted: '删除' };
const actions = { added: '移除新增文件', modified: '替换当前文件', deleted: '重建已删文件' };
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

function canSelect(file: TurnFileChange) {
  return file.state === 'ready' && file.verified === true;
}

const privateRetention = '私密快照仅保存在内存中。关闭会话、退出应用或因容量限制被清理后，快照即失效。';
const backupRetention = '系统会在 14 天后自动清理经核实未变动的备份，也可在「设置 → 存储与清理」中提前清理。旧版或修改过的备份需自行整理。';

function RestoreConfirm({ files, root, privateMode, backupTarget, busy, close, commit }: {
  files: TurnFileChange[];
  root: string;
  privateMode?: boolean;
  backupTarget: string;
  busy: boolean;
  close: () => void;
  commit: (manualPath?: string) => void;
}) {
  // Local to this dialog: cancelling and opening it again always requires new input.
  const [value, setValue] = useState('');
  const manual = files.length === 1 && files[0].verified !== true;
  const remove = files.filter(f => f.kind === 'added').length;
  const replace = files.filter(f => f.kind === 'modified').length;
  const recreate = files.length - remove - replace;
  const allowed = manual ? value !== '' && value === files[0].path : files.every(canSelect);
  return (
    <Dialog className="turn-review-confirm" label="确认恢复" close={close}>
      <h2><AlertTriangle size={18} className="tr-warn" />确认恢复 {files.length} 个文件？</h2>
      <div>本轮工作目录<bdi className="tr-root" dir="ltr">{root}</bdi></div>
      <div className="tr-counts">
        <span className={remove ? 'tr-deleted' : ''}>移除 {remove}</span>
        <span>替换 {replace}</span>
        <span>重建 {recreate}</span>
      </div>
      <ul>
        {files.map(file => (
          <li key={file.id}>
            <span className={file.kind === 'added' ? 'tr-deleted' : ''}>{actions[file.kind]}</span>
            <bdi dir="ltr">{file.path}</bdi>
          </li>
        ))}
      </ul>
      {manual && (
        <div className="tr-manual">
          <strong className="tr-warn">来源未核实。恢复可能撤销你或其他程序的改动。</strong>
          <label>
            请输入上方完整相对路径，大小写和斜杠需完全一致
            <input className="tr-manual-path" type="text" dir="ltr" autoComplete="off" spellCheck={false}
              autoCapitalize="off" value={value} onChange={e => setValue(e.currentTarget.value)} />
          </label>
        </div>
      )}
      <p>文件将恢复到本轮开始时的状态。写入前会重新检查，跳过有冲突的文件。</p>
      {privateMode ? (
        <p className="tr-backup-warning">
          私密恢复不会在磁盘留存原件备份。{privateRetention}
          {(remove > 0 || replace > 0) && '如需保留本轮结束时的内容，请先取消并逐个选择「另存本轮结束版」。'}
          文件被占用或系统不支持安全恢复时，将跳过该文件。
        </p>
      ) : (remove > 0 || replace > 0) && (
        <p className="tr-backup-warning">移除或替换的原件将以明文保存在下方目录。{backupRetention}
          <bdi dir="ltr" className="tr-root">{backupTarget}</bdi>
        </p>
      )}
      <footer>
        <button className="btn-secondary" onClick={close}>取消</button>
        <button className="btn-primary turn-review-commit" disabled={busy || !allowed}
          onClick={() => { if (allowed && !busy) commit(manual ? value : undefined); }}>确认恢复</button>
      </footer>
    </Dialog>
  );
}

function BackupFolders({ dirs }: { dirs: string[] }) {
  const [error, setError] = useState('');
  async function open(dir: string) {
    setError('');
    try {
      await window.desktopAPI.openFolderInExplorer(dir);
    } catch (err) {
      setError('无法打开备份目录。' + errorText(err));
    }
  }
  return (
    <div className="tr-backups">
      <strong>本机恢复备份</strong> · 原件以明文保存。{backupRetention}
      {error && <p role="alert" className="tr-warn">{error}</p>}
      {dirs.map(dir => (
        <div className="tr-backup-dir" key={dir}>
          <bdi dir="ltr">{dir}</bdi>
          <button type="button" onClick={() => void open(dir)} title={dir}>
            <FolderOpen size={14} />打开目录
          </button>
        </div>
      ))}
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
  const [savingCopy, setSavingCopy] = useState(false);
  const [copyResult, setCopyResult] = useState<{ fileId: string; error?: string }>();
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
  const verified = files.filter(canSelect);
  const batch = verified.filter(f => checked.has(f.id));
  const dirs = detail && !detail.privateMode
    ? [...new Set([...(report?.backupDirs ?? []), ...(detail.backupDirs ?? [])])]
    : [];
  const busy = restoring || loading || savingCopy;

  function refresh() {
    setError('');
    setCopyResult(undefined);
    setLoading(true);
    setChecked(new Set());
    setRevision(n => n + 1);
  }

  async function saveCopy() {
    if (busy || !current || !detail?.privateMode || current.afterBytes === null) return;
    const fileId = current.id;
    setCopyResult(undefined);
    setSavingCopy(true);
    try {
      const saved = await window.desktopAPI.savePrivateTurnCopy(review.id, fileId);
      if (saved) setCopyResult({ fileId });
    } catch (err) {
      setCopyResult({ fileId, error: '另存失败。' + errorText(err) });
    } finally {
      setSavingCopy(false);
    }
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

  async function restore(manualPath?: string) {
    if (busy || !confirm.length || confirm.some(f => f.state !== 'ready')) return;
    const manual = confirm.length === 1 && confirm[0].verified !== true;
    if (manual ? !manualPath || manualPath !== confirm[0].path : !confirm.every(canSelect)) return;
    const ids = confirm.map(f => f.id);
    setRestoring(true);
    setConfirm([]);
    setReport(undefined);
    setError('');
    try {
      const result = manual
        ? await window.desktopAPI.restoreTurnFiles(review.id, ids, manualPath)
        : await window.desktopAPI.restoreTurnFiles(review.id, ids);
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
    <Dialog className="turn-review-dialog" label="本轮文件变更" close={() => { if (!restoring && !savingCopy) close(); }}>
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
        <button className="tr-icon" disabled={restoring || savingCopy} onClick={close} title="关闭 (Esc)" aria-label="关闭">
          <X size={18} />
        </button>
      </header>
      {detail && (
        <div className="tr-scope">
          {detail.privateMode && (
            <p className="tr-private-note">
              <strong>私密恢复不留原件备份。</strong>{privateRetention}如需保留，请另存副本。文件被占用或系统不支持安全恢复时会跳过该文件。
            </p>
          )}
          <span>仅比较工作目录内的文件。已核实表示内容与工具回执吻合，仍请核对是否包含你或其他程序的改动。</span>
          {detail.warnings.map((warning, i) => <p key={i} className="tr-warn">{warning}</p>)}
        </div>
      )}
      {report && (
        <div className="tr-report" role="status">
          <span className={report.failures.length ? 'tr-warn' : 'tr-added'}>
            已恢复 {report.restored.length} 个文件{report.failures.length > 0 && '，' + report.failures.length + ' 个未恢复'}
          </span>
          {report.failures.map(item => <p key={item.path}><bdi>{item.path}</bdi> · {item.reason}</p>)}
          {report.warnings?.map(warning => <p key={warning} className="tr-warn">{warning}</p>)}
        </div>
      )}
      {dirs.length > 0 && <BackupFolders dirs={dirs} />}
      {error ? (
        <p className="tr-center" role="alert">{error}</p>
      ) : !detail || !current ? (
        <p className="tr-center" role="status">{loading ? '正在检查工作区…' : '没有可供审阅的文件'}</p>
      ) : (
        <div className="tr-columns">
          <aside className="tr-sidebar" aria-label="变更文件">
            <div className="tr-list-title">
              <span>文件 {files.length}</span>
              <span>{ready.length} 个可恢复</span>
            </div>
            <div className="tr-list-actions">
              <button className="tr-select-verified" disabled={busy || batch.length === verified.length}
                onClick={() => setChecked(new Set(verified.map(f => f.id)))}>
                全选已核实 ({verified.length})
              </button>
              <button onClick={() => setChecked(new Set())} disabled={busy || !checked.size}>清空勾选</button>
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
                    disabled={busy || !canSelect(file)}
                    onChange={e => {
                      if (busy || !canSelect(file)) return;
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
                      {file.state === 'ready' && (
                        file.verified === true ? <span>已核实</span> : <span className="tr-warn">来源未核实</span>
                      )}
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
              <div className="tr-file-actions">
                {detail.privateMode && current.afterBytes !== null && (
                  <button className="btn-secondary turn-review-save-copy" type="button" disabled={busy}
                    title="将本轮结束时的快照另存到你选择的位置，不覆盖已有文件。副本会在私密会话关闭后保留。"
                    onClick={saveCopy}>
                    {savingCopy ? <Loader2 className="spin" size={14} /> : <Save size={14} />}另存本轮结束版
                  </button>
                )}
                <button className="btn-secondary turn-review-one" disabled={busy || current.state !== 'ready'}
                  onClick={() => setConfirm([current])}>
                  <Undo2 size={14} />恢复此文件
                </button>
              </div>
            </div>
            {detail.privateMode && copyResult?.fileId === current.id && (
              <p className={'tr-state tr-copy-result ' + (copyResult.error ? 'tr-warn' : 'tr-added')}
                role={copyResult.error ? 'alert' : 'status'}>
                {copyResult.error || '已另存本轮结束版。副本会在关闭私密会话后保留。'}
              </p>
            )}
            {current.state === 'ready' && current.verified !== true && (
              <p className="tr-state tr-warn">
                来源未核实。这可能是你或其他程序的改动。请核对差异，仅可逐个恢复。
              </p>
            )}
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
            {busy ? (savingCopy ? '正在另存副本…' : restoring ? '正在逐项恢复…' : '正在刷新…') :
              checked.size ? '已勾选 ' + checked.size + ' 个文件' :
              '批量恢复仅处理你勾选的已核实文件。'}
          </span>
          <button className="btn-primary turn-review-batch" disabled={busy || !batch.length}
            onClick={() => setConfirm(batch)}>
            {restoring ? <Loader2 className="spin" size={15} /> : <Undo2 size={15} />}
            恢复所选 ({batch.length})
          </button>
        </footer>
      )}
      {detail && confirm.length > 0 && (
        <RestoreConfirm files={confirm} root={detail.root} privateMode={detail.privateMode} backupTarget={detail.backupTarget}
          busy={busy} close={() => setConfirm([])} commit={restore} />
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
