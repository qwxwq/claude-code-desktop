import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  HardDrive,
  Keyboard,
  Plus,
  RefreshCw,
  Sliders,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  ClaudeBinaryInfo,
  CustomSlashCommand,
  EffortLevel,
  PermissionMode,
  RestoreStorage,
  StorageStats,
} from '../types';

interface SettingsModalProps {
  settings: AppSettings;
  binary: ClaudeBinaryInfo;
  extraReferencedPaths?: string[];
  onSave: (settings: AppSettings) => Promise<void>;
  onRedetect: (customPath?: string) => Promise<ClaudeBinaryInfo>;
  onClose: () => void;
}

const PERMISSION_OPTIONS: { value: PermissionMode; label: string; desc: string }[] = [
  {
    value: 'bypassPermissions',
    label: '全自动执行 (bypassPermissions)',
    desc: '直接执行所有工具调用、脚本与文档导出（受 PreToolUse 安全护栏保护）',
  },
  {
    value: 'acceptEdits',
    label: '自动允许编辑 (acceptEdits)',
    desc: '自动允许文件读写修改，适合日常项目代码开发',
  },
  {
    value: 'plan',
    label: '只读规划模式 (plan)',
    desc: '仅阅读分析代码和制定方案，不修改任何磁盘文件',
  },
  {
    value: '',
    label: '跟随本机 CLI 默认配置',
    desc: '不额外传递权限参数，完全遵循 ~/.claude/settings.json 默认设置',
  },
];

const MODEL_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: 'Flash（默认 · DeepSeek-V4.1-Flash 原生识图）' },
  { value: 'deepseek-v4-pro[1m]', label: 'Pro（DeepSeek-V4-Pro · 旗舰深度推理）' },
];

const EFFORT_OPTIONS: { value: EffortLevel; label: string }[] = [
  { value: '', label: '默认（跟随本机 CLI 配置）' },
  { value: 'low', label: '轻量快速 (low)' },
  { value: 'medium', label: '均衡思考 (medium)' },
  { value: 'high', label: '深度推理 (high)' },
  { value: 'xhigh', label: '超深推演 (xhigh)' },
  { value: 'max', label: '极限推演 (max)' },
];

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function RestoreStoragePanel() {
  const [stats, setStats] = useState<RestoreStorage>();
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [cleaning, setCleaning] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const confirm = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    setNotice('');
    window.desktopAPI.getRestoreStorage().then(
      value => { if (current) setStats(value); },
      () => {
        if (!current) return;
        setStats(undefined);
        setError('无法读取备份占用，请刷新重试。');
      }
    ).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [refresh]);

  async function clean() {
    if (!confirm.current?.open || !stats?.managedCount || loading || cleaning) return;
    setCleaning(true);
    setNotice('');
    setError('');
    try {
      const result = await window.desktopAPI.cleanupRestoreBackups(stats.cleanupToken);
      setStats(result.stats);
      setNotice(`已清理 ${result.removed} 个备份，释放 ${formatSize(result.freedBytes)}，跳过 ${result.skipped} 个。`);
    } catch (error) {
      setStats(undefined);
      setError(String(error).includes('备份列表已变化') ? '备份列表已变化，已取消清理。请刷新后重新确认。'
        : '无法确认清理结果，请刷新核对剩余备份。');
    } finally {
      confirm.current?.close();
      setCleaning(false);
    }
  }

  const busy = loading || cleaning;
  return (
    <section className="restore-storage" aria-label="文件恢复与备份">
      <header>
        <h3>文件恢复与备份</h3>
        <button type="button" className="icon-btn" aria-label="刷新备份占用" title="刷新备份占用"
          disabled={busy} onClick={() => setRefresh(n => n + 1)}>
          <RefreshCw size={14} className={loading ? 'spin' : ''} />
        </button>
      </header>
      {loading && !stats && <p className="field-hint" role="status">正在统计快照和恢复备份…</p>}
      {stats && (
        <>
          <div className="storage-grid">
            <div className="storage-card">
              <div className="storage-card-label">恢复备份总量 · {stats.backupCount} 个</div>
              <div className="storage-card-val">{formatSize(stats.backupBytes)}</div>
              <div className="storage-card-sub">已登记 {stats.managedCount} 个 · {formatSize(stats.managedBytes)}</div>
            </div>
            <div className="storage-card">
              <div className="storage-card-label">其中受保护 · {stats.protectedCount} 个</div>
              <div className="storage-card-val">{formatSize(stats.protectedBytes)}</div>
              <div className="storage-card-sub">旧版、已改写或无法核实，需手动检查</div>
            </div>
            <div className="storage-card">
              <div className="storage-card-label">磁盘快照 · {stats.snapshotCount} 份</div>
              <div className="storage-card-val">{formatSize(stats.snapshotBytes)}</div>
              <div className="storage-card-sub">用于审阅差异，单独保留</div>
            </div>
          </div>
          <p className="field-hint">
            已登记的普通备份在 {stats.retentionDays} 天后自动清理，仅处理未改动且未占用的文件。
            达到 {formatSize(stats.maxBytes)} 或 {stats.maxFiles} 个文件上限时暂停新增普通备份。私密会话的新备份仅保存在内存中。
          </p>
          {stats.incomplete && (
            <p className="restore-storage-warning" role="alert">部分目录无法读取，实际占用可能高于统计值。请检查磁盘连接和目录权限。</p>
          )}
          <details>
            <summary>查看备份目录（{stats.directories.length}）</summary>
            <p className="field-hint">无法自动发现旧版未登记的跨盘备份。请在原项目目录中检查 <code>.claude-restore-*</code>。</p>
            <div className="restore-storage-folders">
              {stats.directories.map(dir => (
                <button key={dir} type="button" title={dir} onClick={() => {
                  setError('');
                  void window.desktopAPI.openFolderInExplorer(dir).catch(() => setError('无法打开备份目录，请检查路径。'));
                }}>
                  <FolderOpen size={14} /><bdi dir="ltr">{dir}</bdi>
                </button>
              ))}
            </div>
          </details>
          <div className="storage-actions-row">
            <button type="button" className="btn-secondary restore-cleanup" disabled={busy || !stats.managedCount}
              onClick={() => confirm.current?.showModal()}>
              <Trash2 size={13} />清理已登记的普通备份
            </button>
            {notice && <span className="storage-clean-notice" role="status">{notice}</span>}
          </div>
          <dialog ref={confirm} aria-labelledby="restore-clean-title" className="restore-clean-confirm"
            onKeyDown={event => event.stopPropagation()} onCancel={event => { if (cleaning) event.preventDefault(); }}>
            <h3 id="restore-clean-title">永久删除已登记的普通备份？</h3>
            <p>当前已登记 {stats.managedCount} 个，共 {formatSize(stats.managedBytes)}。清理包括未到期的原件，删除后无法从这些备份找回。</p>
            <p>会跳过已改动、占用或无法核实的文件。工作区文件、受保护备份、审阅快照和截图不受影响。</p>
            <div className="modal-footer">
              <button type="button" className="btn-secondary" disabled={cleaning} onClick={() => confirm.current?.close()}>取消</button>
              <button type="button" className="btn-secondary restore-clean-commit" disabled={busy} onClick={() => void clean()}>
                {cleaning ? '清理中…' : '确认永久删除'}
              </button>
            </div>
          </dialog>
        </>
      )}
      {error && <p className="restore-storage-warning" role="alert">{error}</p>}
    </section>
  );
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  binary,
  extraReferencedPaths,
  onSave,
  onRedetect,
  onClose,
}) => {
  const [tab, setTab] = useState<'general' | 'commands' | 'storage'>('general');
  const [draft, setDraft] = useState<AppSettings>({
    ...settings,
    customSystemPrompt: settings.customSystemPrompt || '',
    notifyOnComplete: settings.notifyOnComplete !== false,
    minimizeToTray: settings.minimizeToTray !== false,
    enableGlobalShortcuts: settings.enableGlobalShortcuts !== false,
    customSlashCommands: settings.customSlashCommands ? [...settings.customSlashCommands] : [],
  });
  const [binaryState, setBinaryState] = useState<ClaudeBinaryInfo>(binary);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

  // Custom Slash Command form state
  const [newCmd, setNewCmd] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [newAutoSend, setNewAutoSend] = useState(false);

  // Storage stats state
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [cleanNotice, setCleanNotice] = useState('');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (tab === 'storage') {
      void window.desktopAPI.getStorageStats().then(setStats);
    }
  }, [tab]);

  const handleCheck = async () => {
    setChecking(true);
    try {
      const info = await onRedetect(draft.claudePath);
      setBinaryState(info);
    } finally {
      setChecking(false);
    }
  };

  const buildMergedCommandsWithPendingForm = (
    currentList: CustomSlashCommand[] | undefined
  ): CustomSlashCommand[] => {
    const rawCmd = newCmd.trim().replace(/^\/+/, '').replace(/\s+/g, '-');
    const title = newTitle.trim();
    const prompt = newPrompt.trim();
    const base = currentList || [];
    if (!rawCmd || !prompt) return base;
    const cmdStr = `/${rawCmd}`;
    const item: CustomSlashCommand = {
      id: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      cmd: cmdStr,
      title: title || rawCmd,
      desc: prompt.replace(/\s+/g, ' ').slice(0, 36) + (prompt.length > 36 ? '…' : ''),
      prompt,
      autoSend: newAutoSend,
    };
    return [...base.filter((c) => c.cmd.toLowerCase() !== cmdStr.toLowerCase()), item];
  };

  const handleAddCustomCmd = () => {
    const rawCmd = newCmd.trim().replace(/^\/+/, '').replace(/\s+/g, '-');
    const prompt = newPrompt.trim();
    if (!rawCmd || !prompt) return;
    const nextList = buildMergedCommandsWithPendingForm(draft.customSlashCommands);
    setDraft({ ...draft, customSlashCommands: nextList });
    setNewCmd('');
    setNewTitle('');
    setNewPrompt('');
    setNewAutoSend(false);
  };

  const handleDeleteCustomCmd = (id: string) => {
    setDraft({
      ...draft,
      customSlashCommands: (draft.customSlashCommands || []).filter((c) => c.id !== id),
    });
  };

  const handleCleanupCache = async () => {
    setCleaning(true);
    setCleanNotice('');
    try {
      const res = await window.desktopAPI.cleanupMediaCache(extraReferencedPaths);
      setStats(res.stats);
      if (res.blockedReason) {
        setCleanNotice(`⚠️ ${res.blockedReason}`);
      } else {
        setCleanNotice(
          res.removedFiles > 0
            ? `已将 ${res.removedFiles} 个冗余文件移入内部回收区（共 ${formatSize(res.freedBytes)}，保留 7 天后自动彻底释放）`
            : '当前没有可回收的孤立截图或临时缓存，非常干净。'
        );
      }
    } finally {
      setCleaning(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveError('');
    setSaving(true);
    try {
      const finalSettings: AppSettings =
        newCmd.trim() && newPrompt.trim()
          ? {
              ...draft,
              customSlashCommands: buildMergedCommandsWithPendingForm(draft.customSlashCommands),
            }
          : draft;
      await onSave(finalSettings);
      onClose();
    } catch (err) {
      setSaveError(`设置未保存，请重试。${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Agent 设置">
      <div className="modal-card modal-card-wide">
        <div className="modal-header">
          <h2>Agent 设置</h2>
          <div className="modal-tabs">
            <button
              type="button"
              className={`modal-tab ${tab === 'general' ? 'active' : ''}`}
              onClick={() => setTab('general')}
            >
              <Sliders size={13} />
              <span>常规与引擎</span>
            </button>
            <button
              type="button"
              className={`modal-tab ${tab === 'commands' ? 'active' : ''}`}
              onClick={() => setTab('commands')}
            >
              <Terminal size={13} />
              <span>快捷指令 ({draft.customSlashCommands?.length || 0})</span>
            </button>
            <button
              type="button"
              className={`modal-tab ${tab === 'storage' ? 'active' : ''}`}
              onClick={() => setTab('storage')}
            >
              <HardDrive size={13} />
              <span>存储与清理</span>
            </button>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="modal-body">
          {tab === 'general' && (
            <>
              <div className="field-group">
                <label>Claude Code 可执行文件路径（留空则自动检测）</label>
                <div className="input-row">
                  <input
                    type="text"
                    placeholder="自动检测，例如 C:\Users\...\claude.exe"
                    value={draft.claudePath}
                    onChange={(e) => setDraft({ ...draft, claudePath: e.target.value })}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={handleCheck}
                    disabled={checking}
                  >
                    <RefreshCw size={13} className={checking ? 'spin' : ''} />
                    <span>检测</span>
                  </button>
                </div>
                <div className={`binary-badge ${binaryState.found ? 'ok' : 'err'}`}>
                  {binaryState.found ? (
                    <>
                      <CheckCircle2 size={14} />
                      <span>
                        已就绪：{binaryState.version} · {binaryState.path}
                      </span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle size={14} />
                      <span>未检测到 Claude Code，请手动指定 claude.exe 或 claude.cmd 路径</span>
                    </>
                  )}
                </div>
                <p className="field-hint">
                  显示绿色「已就绪」时留空即可，仅在自动检测失败或切换多版本 CLI 时手动填写。
                </p>
              </div>

              <div className="field-row-3col">
                <div className="field-group">
                  <label>默认权限模式</label>
                  <select
                    value={draft.defaultPermissionMode}
                    onChange={(e) =>
                      setDraft({ ...draft, defaultPermissionMode: e.target.value as PermissionMode })
                    }
                  >
                    {PERMISSION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-group">
                  <label>默认模型档位</label>
                  <select
                    value={draft.defaultModel}
                    onChange={(e) => setDraft({ ...draft, defaultModel: e.target.value })}
                  >
                    {MODEL_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-group">
                  <label>默认思考强度 (Effort)</label>
                  <select
                    value={draft.defaultEffort}
                    onChange={(e) =>
                      setDraft({ ...draft, defaultEffort: e.target.value as EffortLevel })
                    }
                  >
                    {EFFORT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <p className="field-hint -mt-6">
                {PERMISSION_OPTIONS.find((o) => o.value === draft.defaultPermissionMode)?.desc}
              </p>

              <div className="field-group">
                <label>自定义全局指令 / Agent 偏好（可选）</label>
                <textarea
                  rows={3}
                  className="modal-textarea"
                  placeholder="例如：代码默认使用 TypeScript + 函数式风格；导出报告默认带目录摘要；回答尽量精炼…"
                  value={draft.customSystemPrompt || ''}
                  onChange={(e) => setDraft({ ...draft, customSystemPrompt: e.target.value })}
                />
              </div>

              <div className="field-row-3col">
                <div className="field-group">
                  <label>外观主题</label>
                  <div className="segmented">
                    <button
                      type="button"
                      className={draft.theme === 'dark' ? 'active' : ''}
                      onClick={() => setDraft({ ...draft, theme: 'dark' })}
                    >
                      深色
                    </button>
                    <button
                      type="button"
                      className={draft.theme === 'light' ? 'active' : ''}
                      onClick={() => setDraft({ ...draft, theme: 'light' })}
                    >
                      浅色
                    </button>
                  </div>
                </div>

                <div className="field-group">
                  <label>关闭主窗口行为</label>
                  <div className="segmented">
                    <button
                      type="button"
                      className={draft.minimizeToTray !== false ? 'active' : ''}
                      onClick={() => setDraft({ ...draft, minimizeToTray: true })}
                    >
                      托盘常驻
                    </button>
                    <button
                      type="button"
                      className={draft.minimizeToTray === false ? 'active' : ''}
                      onClick={() => setDraft({ ...draft, minimizeToTray: false })}
                    >
                      直接退出
                    </button>
                  </div>
                </div>

                <div className="field-group">
                  <label>后台任务完成提醒</label>
                  <div className="segmented">
                    <button
                      type="button"
                      className={draft.notifyOnComplete !== false ? 'active' : ''}
                      onClick={() => setDraft({ ...draft, notifyOnComplete: true })}
                    >
                      开启
                    </button>
                    <button
                      type="button"
                      className={draft.notifyOnComplete === false ? 'active' : ''}
                      onClick={() => setDraft({ ...draft, notifyOnComplete: false })}
                    >
                      静默
                    </button>
                  </div>
                </div>
              </div>

              <div className="shortcut-hint-bar">
                <Keyboard size={14} />
                <span style={{ flex: 1 }}>
                  <code>Ctrl+Shift+Space</code> 全局呼出 · <code>Ctrl+Shift+A</code> 全局区域截屏 ·{' '}
                  <code>Ctrl+F</code> 会话内搜索 · <code>Ctrl+N</code> 新建会话
                </span>
                <label className="checkbox-label" title="关闭后不再注册系统级全局热键，避免与 JetBrains / VS Code 等快捷键冲突">
                  <input
                    type="checkbox"
                    checked={draft.enableGlobalShortcuts !== false}
                    onChange={(e) =>
                      setDraft({ ...draft, enableGlobalShortcuts: e.target.checked })
                    }
                  />
                  <span>启用全局热键</span>
                </label>
              </div>
            </>
          )}

          {tab === 'commands' && (
            <div className="settings-subpanel">
              <p className="field-hint">
                在这里添加你的高频自定义 <code>/</code> 快捷指令（如 <code>/翻译</code>、
                <code>/周报</code>、<code>/重构</code>），保存后在输入框输入 <code>/</code>{' '}
                即可一键调用。
              </p>

              <div className="custom-cmd-form">
                <div className="field-row-2col">
                  <div className="field-group">
                    <label>指令名</label>
                    <input
                      type="text"
                      placeholder="例如 /翻译 或 /周报"
                      value={newCmd}
                      onChange={(e) => setNewCmd(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label>显示标题</label>
                    <input
                      type="text"
                      placeholder="例如 中英地道互译"
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                    />
                  </div>
                </div>
                <div className="field-group">
                  <label>Prompt 模板内容</label>
                  <textarea
                    rows={2}
                    className="modal-textarea"
                    placeholder="例如：请将以下内容翻译为地道流畅的中文/英文，保留专业术语与排版格式："
                    value={newPrompt}
                    onChange={(e) => setNewPrompt(e.target.value)}
                  />
                </div>
                <div className="custom-cmd-form-bar">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={newAutoSend}
                      onChange={(e) => setNewAutoSend(e.target.checked)}
                    />
                    <span>选中指令后直接发送（不勾选则填充到输入框等待补充）</span>
                  </label>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={handleAddCustomCmd}
                    disabled={!newCmd.trim() || !newPrompt.trim()}
                  >
                    <Plus size={13} />
                    <span>添加指令</span>
                  </button>
                </div>
              </div>

              <div className="custom-cmd-list">
                {(draft.customSlashCommands || []).length === 0 ? (
                  <div className="custom-cmd-empty">暂无自定义快捷指令，上方添加后点击「保存设置」即可生效。</div>
                ) : (
                  (draft.customSlashCommands || []).map((c) => (
                    <div key={c.id} className="custom-cmd-row">
                      <span className="slash-cmd">{c.cmd}</span>
                      <div className="custom-cmd-meta">
                        <div className="custom-cmd-title">
                          {c.title}
                          {c.autoSend && <span className="cmd-autosend-tag">直发</span>}
                        </div>
                        <div className="custom-cmd-prompt">{c.prompt}</div>
                      </div>
                      <button
                        type="button"
                        className="icon-btn"
                        title="删除此指令"
                        onClick={() => handleDeleteCustomCmd(c.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {tab === 'storage' && (
            <div className="settings-subpanel">
              <RestoreStoragePanel />
              <h3 className="storage-media-heading">会话与截图</h3>

              {stats ? (
                <div className="storage-grid">
                  <div className="storage-card">
                    <div className="storage-card-label">会话记录存储</div>
                    <div className="storage-card-val">{formatSize(stats.sessionsBytes)}</div>
                    <div className="storage-card-sub">共 {stats.sessionCount} 个会话（分文件紧凑格式）</div>
                  </div>
                  <div className="storage-card">
                    <div className="storage-card-label">对话截屏与附件图</div>
                    <div className="storage-card-val">{formatSize(stats.pastedBytes)}</div>
                    <div className="storage-card-sub">
                      共 {stats.pastedCount} 张 · 孤立可回收 {stats.orphanPastedCount} 张（
                      {formatSize(stats.orphanPastedBytes)}）
                    </div>
                  </div>
                  <div className="storage-card">
                    <div className="storage-card-label">临时截屏缓存</div>
                    <div className="storage-card-val">{formatSize(stats.tempCapturesBytes)}</div>
                    <div className="storage-card-sub">共 {stats.tempCapturesCount} 个临时文件</div>
                  </div>
                </div>
              ) : (
                <div className="custom-cmd-empty">正在统计存储占用…</div>
              )}

              <div className="storage-actions-row">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void handleCleanupCache()}
                  disabled={cleaning}
                >
                  <Trash2 size={13} />
                  <span>{cleaning ? '清理中…' : '一键清理孤立截图与临时缓存'}</span>
                </button>
                {cleanNotice && <span className="storage-clean-notice">{cleanNotice}</span>}
              </div>
            </div>
          )}

          <div className="modal-footer">
            {saveError && <span className="storage-clean-notice" role="alert">{saveError}</span>}
            <button type="button" className="btn-secondary" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn-primary" disabled={saving}>
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
