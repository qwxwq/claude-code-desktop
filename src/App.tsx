import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  CornerDownRight,
  CornerUpRight,
  Cpu,
  Download,
  ExternalLink,
  EyeOff,
  File,
  FileDown,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  GitBranch,
  Image as ImageIcon,
  Layers,
  Loader2,
  PanelLeftOpen,
  Paperclip,
  Pencil,
  Pin,
  Play,
  Quote,
  RotateCcw,
  Scissors,
  Search,
  ShieldAlert,
  ShieldCheck,
  Square,
  Star,
  TerminalSquare,
  Upload,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  AttachmentItem,
  ChatMessage,
  ClaudeBinaryInfo,
  ClaudeStreamEvent,
  PermissionMode,
  QueuedMessageItem,
  Session,
} from './types';
import { applyClaudeEvent } from './utils/streamReducer';
import { MarkdownView } from './components/MarkdownView';
import { ThinkingCard } from './components/ThinkingCard';
import { ToolCallCard } from './components/ToolCallCard';
import { TurnChanges } from './components/TurnChanges';
import { Sidebar } from './components/Sidebar';
import { BrandLogo } from './components/BrandLogo';
import { SettingsModal } from './components/SettingsModal';

function uid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function createSession(cwd: string, settings: AppSettings, ephemeral = false): Session {
  const now = Date.now();
  return {
    id: uid(),
    title: ephemeral ? '私密临时会话' : '新会话',
    cwd,
    createdAt: now,
    updatedAt: now,
    permissionMode: settings.defaultPermissionMode,
    model: settings.defaultModel,
    effort: settings.defaultEffort,
    messages: [],
    totalCostUsd: 0,
    ephemeral: ephemeral || undefined,
  };
}

function hasSessionContent(
  session: Session,
  liveInput?: string,
  liveAttachments?: AttachmentItem[],
  liveQuote?: string
): boolean {
  if ((session.messages || []).length > 0) return true;
  if (session.pinned) return true;
  if (session.title && session.title !== '新会话' && session.title !== '私密临时会话') {
    return true;
  }
  const text = liveInput !== undefined ? liveInput : session.draftText || '';
  const quote = liveQuote !== undefined ? liveQuote : session.draftQuote || '';
  const atts = liveAttachments !== undefined ? liveAttachments : session.draftAttachments || [];
  return text.trim().length > 0 || quote.trim().length > 0 || atts.length > 0;
}

function getFolderBaseName(folderPath: string): string {
  const cleaned = (folderPath || '').replace(/[\\/]+$/, '');
  if (!cleaned) return '工作目录';
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCost(cost?: number): string {
  if (cost === undefined || cost === null || cost <= 0) return '';
  if (cost < 0.001) return `<$0.001`;
  return `$${cost.toFixed(4)}`;
}

function formatTokens(inputTokens?: number, outputTokens?: number): string {
  const total = (inputTokens || 0) + (outputTokens || 0);
  if (total <= 0) return '';
  if (total >= 1000) return `${(total / 1000).toFixed(1)}k tokens`;
  return `${total} tokens`;
}

const AUTO_COMPACT_WINDOW = 384_000;

function formatContextUsage(tokens: number): string {
  if (tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M / 384k`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k / 384k`;
  return `${tokens} / 384k`;
}

// Older saves store only the most recent workspace boundary. Resolve it before another switch.
function messageWorkspace(session: Session, msg: ChatMessage, index: number): string {
  if (msg.executionCwd !== undefined) return msg.executionCwd;
  // An empty binding marks a known boundary with no surviving directory information.
  if (index < (session.recapStartIndex || 0)) return session.prevWorkspaceCwd || '';
  return session.cwd;
}

function normalizePathKey(rawPath: string, realMap?: Record<string, string>): string {
  const resolved = (realMap && realMap[rawPath]) || rawPath || '';
  return resolved.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

// A successful IPC call alone does not prove that the CLI started. Defer truncation
// until it identifies the new session or starts processing the replacement turn.
function applyEventWithBranch(
  sessions: Session[], event: ClaudeStreamEvent, runEpoch: number | undefined, realPaths: Record<string, string>
): Session[] {
  if (event.kind !== 'init' && event.kind !== 'step_start' && event.kind !== 'result' &&
      !(event.kind === 'exit' && event.turnSucceeded)) return applyClaudeEvent(sessions, event);

  const session = sessions.find(s => s.id === event.sessionId);
  if (!session) return sessions;
  const userIndex = session.messages.findIndex(m => m.id === event.messageId) - 1;
  const user = session.messages[userIndex];
  if (user?.role !== 'user' || !user.restartFromUserId || !user.executionCwd) return applyClaudeEvent(sessions, event);
  if (event.kind === 'result' && event.isError) {
    // A failed launch still needs its original branch anchor for the next retry.
    return applyClaudeEvent(sessions, { ...event, claudeSessionId: undefined });
  }
  const start = session.messages.findIndex(m => m.id === user.restartFromUserId && m.role === 'user');
  if (start < 0 || start >= userIndex) return applyClaudeEvent(sessions, event);

  const key = normalizePathKey(user.executionCwd, realPaths);
  const messages: ChatMessage[] = [];
  session.messages.forEach((m, i) => {
    const cwd = messageWorkspace(session, m, i);
    if (i >= start && i < userIndex && normalizePathKey(cwd, realPaths) === key) return;
    if (i === userIndex) messages.push({ ...m, restartFromUserId: undefined });
    else messages.push(m.executionCwd !== undefined ? m : { ...m, executionCwd: cwd });
  });
  const clearBinding = key === normalizePathKey(session.cwd, realPaths) && runEpoch === (session.workspaceEpoch || 0);
  const base = sessions.map(s => s === session ? {
    ...s, messages,
    ...(clearBinding ? { claudeSessionId: undefined, claudeSessionCwd: undefined } : {}),
  } : s);
  return applyClaudeEvent(base, event);
}

function pathsOverlap(rawA: string, rawB: string, realMap?: Record<string, string>): boolean {
  const a = normalizePathKey(rawA, realMap);
  const b = normalizePathKey(rawB, realMap);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}\\`) || b.startsWith(`${a}\\`);
}

function buildHistoryRecapForBranch(messages: ChatMessage[]): string {
  // Allocate 12k char budget from NEWEST turns backward so latest instructions are never dropped by old turns
  const picked: string[] = [];
  let budget = 12000;
  let count = 0;

  for (let i = messages.length - 1; i >= 0 && count < 10 && budget > 0; i--) {
    const m = messages[i];
    if (m.role === 'user') {
      const attNote =
        m.attachments && m.attachments.length > 0
          ? `[附件: ${m.attachments.map((a) => `${a.name} (${a.path})`).join(', ')}]\n`
          : '';
      const raw = `${attNote}${(m.text || '').trim()}`.trim();
      if (!raw) continue;
      const piece = raw.length > 1400 ? `${raw.slice(0, 1400)}…` : raw;
      if (piece.length > budget && picked.length > 0) break;
      picked.push(`用户：${piece}`);
      budget -= piece.length;
      count += 1;
    } else {
      const textBody = (m.blocks || [])
        .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text' && Boolean(b.text.trim()))
        .map((b) => b.text.trim())
        .join('\n')
        .trim();
      if (!textBody) continue;
      const piece = textBody.length > 1600 ? `${textBody.slice(0, 1600)}…` : textBody;
      if (piece.length > budget && picked.length > 0) break;
      picked.push(`助手：${piece}`);
      budget -= piece.length;
      count += 1;
    }
  }

  if (picked.length === 0) return '';
  picked.reverse();
  return `[以下为本会话此前已保留的历史对话上下文，请基于此自然衔接并直接回答用户的最新消息]\n${picked.join('\n\n')}\n[历史对话结束，以下是用户的最新消息]`;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

const DOC_EXTS = new Set(['.pdf', '.docx', '.xlsx', '.xls', '.xlsm', '.pptx', '.csv', '.tsv']);

function buildPromptWithContext(
  text: string,
  attachments: AttachmentItem[],
  quote?: string
): string {
  const sections: string[] = [];

  if (quote && quote.trim()) {
    const quotedLines = quote
      .trim()
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    sections.push(`[引用前文内容，请重点针对以下片段回答或修改]\n${quotedLines}`);
  }

  if (attachments.length > 0) {
    const lines = attachments.map((att) => {
      if (att.kind === 'image') {
        return `- 图片: ${att.path}`;
      }
      if (att.kind === 'folder') {
        return `- 文件夹: ${att.path}`;
      }
      const dot = att.name.lastIndexOf('.');
      const ext = dot >= 0 ? att.name.slice(dot).toLowerCase() : '';
      if (DOC_EXTS.has(ext)) {
        return `- 文档: ${att.path}`;
      }
      return `- 文件: ${att.path}`;
    });
    const header = text
      ? '[用户附加了以下本地文件/图片，请读取并结合内容回答]'
      : '[用户附加了以下本地文件/图片，请读取并总结分析内容]';
    sections.push(`${header}\n${lines.join('\n')}`);
  }

  if (text) {
    sections.push(text);
  }

  return sections.join('\n\n');
}

function buildSessionMarkdown(session: Session): string {
  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- **工作目录**: \`${session.cwd}\``,
    `- **导出时间**: ${new Date().toLocaleString('zh-CN')}`,
    '',
    '---',
    '',
  ];

  for (const msg of session.messages) {
    if (msg.role === 'user') {
      lines.push('## 👤 用户');
      if (msg.quote) {
        lines.push(
          msg.quote
            .split(/\r?\n/)
            .map((l) => `> ${l}`)
            .join('\n')
        );
        lines.push('');
      }
      if (msg.attachments && msg.attachments.length > 0) {
        lines.push(
          '**附件**: ' + msg.attachments.map((a) => `\`${a.name}\` (${a.path})`).join('、')
        );
        lines.push('');
      }
      if (msg.text) {
        lines.push(msg.text);
      }
      lines.push('');
    } else {
      lines.push('## 🤖 Claude Code');
      for (const b of msg.blocks || []) {
        if (b.type === 'tool_use') {
          lines.push(`- *调用工具*: \`${b.name}\` (${b.status})`);
        } else if (b.type === 'text' && b.text.trim()) {
          lines.push('');
          lines.push(b.text.trim());
          lines.push('');
        }
      }
      lines.push('---');
      lines.push('');
    }
  }

  return lines.join('\n');
}

const MODE_CYCLE: { value: PermissionMode; label: string; badgeClass: string; tip: string }[] = [
  {
    value: 'bypassPermissions',
    label: '全自动',
    badgeClass: 'mode-bypass',
    tip: '全自动执行：直接运行命令、编辑代码与导出桌面文件（受 PreToolUse 安全护栏保护，点击切换模式）',
  },
  {
    value: 'acceptEdits',
    label: '自动编辑',
    badgeClass: 'mode-edits',
    tip: '自动允许编辑：自动放行文件读写修改（点击切换模式）',
  },
  {
    value: 'plan',
    label: '只读规划',
    badgeClass: 'mode-plan',
    tip: '只读规划模式：仅分析与制定方案，不修改任何磁盘文件（点击切换模式）',
  },
];

const MODEL_CYCLE: { value: string; label: string; tip: string }[] = [
  {
    value: 'deepseek-flash[1m]',
    label: '模型: Flash',
    tip: 'DeepSeek-V4.1-Flash（极速响应 + 原生识图 + 1M 上下文，点击切到 Pro）',
  },
  {
    value: 'deepseek-v4-pro[1m]',
    label: '模型: Pro',
    tip: 'DeepSeek-V4-Pro（旗舰深度推理与复杂编程 + 1M 上下文，纯文本，点击切回 Flash）',
  },
];

interface SlashCommandDef {
  cmd: string;
  title: string;
  desc: string;
  kind: 'fill' | 'send' | 'screenshot' | 'mode_plan' | 'mode_bypass' | 'new' | 'new_private';
  text?: string;
  isCustom?: boolean;
}

const BUILTIN_SLASH_COMMANDS: SlashCommandDef[] = [
  {
    cmd: '/screenshot',
    title: '框选区域截屏分析',
    desc: '隐藏窗口后拖拽长方形框选截屏区域并附加到对话',
    kind: 'screenshot',
  },
  {
    cmd: '/plan',
    title: '切换只读规划模式',
    desc: '先阅读分析并制定分步方案，不改动文件',
    kind: 'mode_plan',
  },
  {
    cmd: '/compact',
    title: '压缩当前会话上下文',
    desc: '精炼历史上下文，节省 Token 并保持对话流畅',
    kind: 'send',
    text: '/compact',
  },
  {
    cmd: '/docx',
    title: '导出桌面 Word 文档',
    desc: '排版生成标准 .docx 报告到桌面',
    kind: 'fill',
    text: '请将内容系统整理并排版，调用 export_docx 导出为桌面 Word (.docx) 文档：',
  },
  {
    cmd: '/xlsx',
    title: '导出桌面 Excel 表格',
    desc: '生成多工作表自适应列宽 .xlsx 文件到桌面',
    kind: 'fill',
    text: '请将数据整理为清晰的表头与数据行，调用 export_excel 导出为桌面 Excel (.xlsx) 表格：',
  },
  {
    cmd: '/pptx',
    title: '导出桌面 PPT 演示文稿',
    desc: '生成 16:9 宽屏 .pptx 幻灯片到桌面',
    kind: 'fill',
    text: '请将内容提炼为清晰的封面与分点幻灯片大纲，调用 export_pptx 导出为桌面 PPT (.pptx) 演示文稿：',
  },
  {
    cmd: '/pdf',
    title: '导出桌面精美 PDF',
    desc: '排版生成中文 A4 PDF 文档到桌面',
    kind: 'fill',
    text: '请将内容排版并调用 export_pdf 导出为桌面 A4 PDF 文档：',
  },
  {
    cmd: '/review',
    title: '深度代码与 Git 审查',
    desc: '检查当前工作目录未提交改动与潜在隐患',
    kind: 'send',
    text: '请检查当前工作目录的 git status / diff 与核心代码，指出潜在 Bug、边界隐患与优化建议。',
  },
  {
    cmd: '/sysinfo',
    title: '本机硬件与进程体检',
    desc: '检查 CPU、内存、磁盘空间与高占用进程',
    kind: 'send',
    text: '请用本机命令检查我电脑当前的 CPU 负载、内存使用率、各磁盘剩余空间以及内存占用最高的前 10 个进程，并给出简明健康评估。',
  },
  {
    cmd: '/auto',
    title: '切回全自动执行模式',
    desc: '允许 Agent 直接执行工具与生成文件',
    kind: 'mode_bypass',
  },
  {
    cmd: '/new',
    title: '新建空白会话',
    desc: '开启一个全新的独立上下文对话',
    kind: 'new',
  },
  {
    cmd: '/private',
    title: '新建私密临时会话',
    desc: '不保存本地历史与 CLI 记录，关闭即清（仍发往 DeepSeek）',
    kind: 'new_private',
  },
];

const QUICK_PROMPTS = [
  {
    icon: FolderTree,
    label: '分析项目结构',
    desc: '梳理当前目录技术栈与入口文件',
    prompt: '请先浏览当前工作目录，简要总结这个项目的技术栈、目录结构和核心入口文件。',
  },
  {
    icon: GitBranch,
    label: '代码与 Git 审查',
    desc: '查看最近变更并排查潜在隐患',
    prompt: '请查看当前目录的 git status 和最近变更，检查是否存在构建错误、类型问题或潜在 Bug。',
  },
  {
    icon: Scissors,
    label: '区域截屏识图',
    desc: '隐藏窗口并拖拽框选屏幕区域分析',
    prompt: '__ACTION_REGION_SNIP__',
  },
  {
    icon: FileSpreadsheet,
    label: '解析办公文档',
    desc: '支持 PDF / Word / Excel / PPT / CSV',
    prompt: '请读取我剪贴板或附加的本地文档/表格（可先调用 read_clipboard 查看是否复制了文件），提炼核心数据与要点。',
  },
  {
    icon: FileText,
    label: '导出专业报告',
    desc: '原生生成 Word / Excel / PDF 到桌面',
    prompt: '帮我撰写并排版一份结构清晰的桌面报告（支持直接导出为 Word .docx、Excel .xlsx 或 PDF），先问我报告主题与格式偏好。',
  },
  {
    icon: Activity,
    label: '本机状态体检',
    desc: '检查磁盘剩余空间、内存与进程负载',
    prompt: '请用本机命令检查我电脑当前的 CPU、内存、各磁盘分区剩余空间与高内存占用进程，给出简明汇总体检。',
  },
];

interface MessageItemProps {
  msg: ChatMessage;
  sessionCwd: string;
  isCurrentRunning: boolean;
  isFindMatch: boolean;
  isFindCurrent: boolean;
  isEditingThis: boolean;
  editingText: string;
  isCopied: boolean;
  isDocxExported: boolean;
  isPdfExported: boolean;
  onStartEdit: (msgId: string, currentText: string) => void;
  onChangeEditText: (text: string) => void;
  onCancelEdit: () => void;
  onCommitEdit: (msg: ChatMessage) => void;
  onOpenLightbox: (att: AttachmentItem) => void;
  onCopyReply: (msgId: string, fullText: string) => void;
  onExportReply: (msgId: string, format: 'docx' | 'pdf', fullText: string) => void;
  onRetryAssistant: (msgId: string) => void;
}

const MessageItem = React.memo<MessageItemProps>(
  ({
    msg,
    sessionCwd,
    isCurrentRunning,
    isFindMatch,
    isFindCurrent,
    isEditingThis,
    editingText,
    isCopied,
    isDocxExported,
    isPdfExported,
    onStartEdit,
    onChangeEditText,
    onCancelEdit,
    onCommitEdit,
    onOpenLightbox,
    onCopyReply,
    onExportReply,
    onRetryAssistant,
  }) => {
    const matchCls = isFindCurrent ? 'is-find-current' : isFindMatch ? 'is-find-match' : '';
    const effectiveBaseCwd = msg.executionCwd ?? sessionCwd;

    if (msg.role === 'user') {
      const msgAtts = msg.attachments || [];
      return (
        <div data-msg-id={msg.id} className={`msg-row user-row ${matchCls}`}>
          {!isCurrentRunning && !isEditingThis && (
            <button
              type="button"
              className="user-edit-btn"
              title="编辑此条提问并重新发送"
              onClick={() => onStartEdit(msg.id, msg.text || '')}
            >
              <Pencil size={12} />
            </button>
          )}
          <div className={`user-bubble ${isEditingThis ? 'is-editing' : ''}`}>
            {msg.quote && (
              <div className="msg-quote-block" title={msg.quote}>
                <CornerDownRight size={12} className="msg-quote-icon" />
                <span className="msg-quote-text">{msg.quote}</span>
              </div>
            )}
            {msgAtts.length > 0 && (
              <div className="msg-attachments">
                {msgAtts.map((att) =>
                  att.kind === 'image' && att.thumbnailDataUrl ? (
                    <button
                      key={att.id}
                      type="button"
                      className="msg-attach-thumb"
                      title={`点击放大预览：${att.name}`}
                      onClick={() => onOpenLightbox(att)}
                    >
                      <img src={att.thumbnailDataUrl} alt={att.name} />
                    </button>
                  ) : (
                    <button
                      key={att.id}
                      type="button"
                      className="msg-attach-chip"
                      title={`打开：${att.path}`}
                      onClick={() => void window.desktopAPI.openPath(att.path, effectiveBaseCwd)}
                    >
                      {att.kind === 'folder' ? (
                        <Folder size={13} />
                      ) : att.kind === 'image' ? (
                        <ImageIcon size={13} />
                      ) : (
                        <File size={13} />
                      )}
                      <span className="attach-chip-name">{att.name}</span>
                    </button>
                  )
                )}
              </div>
            )}
            {isEditingThis ? (
              <div className="user-edit-box">
                <textarea
                  className="user-edit-textarea"
                  rows={3}
                  autoFocus
                  value={editingText}
                  onChange={(e) => onChangeEditText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      onCancelEdit();
                    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                      e.preventDefault();
                      onCommitEdit(msg);
                    }
                  }}
                />
                <div className="user-edit-actions">
                  <button type="button" className="btn-secondary btn-xs" onClick={onCancelEdit}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    onClick={() => onCommitEdit(msg)}
                  >
                    保存并重发
                  </button>
                </div>
              </div>
            ) : (
              msg.text && <div className="user-bubble-text">{msg.text}</div>
            )}
          </div>
        </div>
      );
    }

    const blocks = msg.blocks || [];
    const isStreaming = msg.status === 'streaming';
    const fullReplyText = blocks
      .filter(
        (b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text' && Boolean(b.text.trim())
      )
      .map((b) => b.text.trim())
      .join('\n\n');
    const tokenSummary = formatTokens(msg.meta?.inputTokens, msg.meta?.outputTokens);
    const showFooter =
      !isStreaming &&
      Boolean(
        fullReplyText ||
          msg.status === 'error' ||
          msg.status === 'aborted' ||
          msg.meta?.durationMs ||
          msg.meta?.costUsd ||
          msg.meta?.model
      );

    return (
      <div data-msg-id={msg.id} className={`msg-row assistant-row ${matchCls}`}>
        <div className="assistant-avatar">
          <BrandLogo size={26} radius={7} />
        </div>
        <div className="assistant-content">
          {blocks.length === 0 && isStreaming && (
            <div className="streaming-placeholder">
              <Loader2 size={14} className="spin" />
              <span>Claude 正在启动并思考…</span>
            </div>
          )}

          {blocks.map((block) => {
            if (block.type === 'thinking') {
              return <ThinkingCard key={block.key} block={block} />;
            }
            if (block.type === 'tool_use') {
              return (
                <ToolCallCard key={block.key} block={block} baseCwd={effectiveBaseCwd} />
              );
            }
            if (block.type === 'text' && block.text) {
              return <MarkdownView key={block.key} content={block.text} />;
            }
            return null;
          })}

          {msg.status === 'aborted' && <div className="status-note">已手动停止生成</div>}

          {msg.status === 'error' && (
            <div className="error-box">
              <AlertCircle size={15} />
              <div className="error-body">
                <div className="error-title">
                  {msg.resumeFailed ? '历史上下文续接失败' : '执行出错'}
                </div>
                <pre className="error-text">{msg.error || msg.stderr}</pre>
                {msg.resumeFailed && !isCurrentRunning && (
                  <button
                    type="button"
                    className="error-retry-btn"
                    onClick={() => onRetryAssistant(msg.id)}
                  >
                    <RotateCcw size={12} />
                    <span>用保留历史重建会话并重试</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {msg.turnReview && <TurnChanges review={msg.turnReview} />}

          {showFooter && (
            <div className="msg-footer">
              {fullReplyText && (
                <>
                  <button
                    type="button"
                    className="msg-copy-btn"
                    onClick={() => onCopyReply(msg.id, fullReplyText)}
                    title="复制整条回复"
                  >
                    {isCopied ? <Check size={12} /> : <Copy size={12} />}
                    <span>{isCopied ? '已复制' : '复制'}</span>
                  </button>
                  <button
                    type="button"
                    className="msg-copy-btn"
                    onClick={() => onExportReply(msg.id, 'docx', fullReplyText)}
                    title="零 Token 本地直接导出本条回复为桌面 Word (.docx)"
                  >
                    {isDocxExported ? <Check size={12} /> : <FileText size={12} />}
                    <span>{isDocxExported ? '已导出' : 'Word'}</span>
                  </button>
                  <button
                    type="button"
                    className="msg-copy-btn"
                    onClick={() => onExportReply(msg.id, 'pdf', fullReplyText)}
                    title="零 Token 本地直接导出本条回复为桌面 A4 PDF"
                  >
                    {isPdfExported ? <Check size={12} /> : <FileDown size={12} />}
                    <span>{isPdfExported ? '已导出' : 'PDF'}</span>
                  </button>
                </>
              )}
              {!isCurrentRunning && (
                <button
                  type="button"
                  className="msg-copy-btn"
                  onClick={() => onRetryAssistant(msg.id)}
                  title="重新生成此轮回复"
                >
                  <RotateCcw size={12} />
                  <span>重试</span>
                </button>
              )}
              {msg.meta?.model && <span>{msg.meta.model}</span>}
              {msg.meta?.durationMs && <span>{formatDuration(msg.meta.durationMs)}</span>}
              {tokenSummary && <span>{tokenSummary}</span>}
              {msg.meta?.cacheHitRate !== undefined && (
                <span
                  className={`cache-hit-badge ${msg.meta.cacheHitRate >= 50 ? 'is-good' : ''}`}
                  title={`本轮提示词缓存命中率 ${msg.meta.cacheHitRate}%（命中 ${
                    msg.meta.cacheReadTokens?.toLocaleString() || 0
                  } tokens）`}
                >
                  缓存 {msg.meta.cacheHitRate}%
                </span>
              )}
              {msg.meta?.costUsd !== undefined && msg.meta.costUsd > 0 && (
                <span>{formatCost(msg.meta.costUsd)}</span>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }
);

MessageItem.displayName = 'MessageItem';

export function App() {
  const [ready, setReady] = useState(false);
  const [defaultCwd, setDefaultCwd] = useState('');
  const [binary, setBinary] = useState<ClaudeBinaryInfo>({
    found: false,
    path: '',
    version: '',
    source: 'missing',
  });
  const [settings, setSettings] = useState<AppSettings>({
    claudePath: '',
    defaultPermissionMode: 'bypassPermissions',
    defaultModel: '',
    defaultEffort: '',
    theme: 'dark',
    customSystemPrompt: '',
    notifyOnComplete: true,
  });
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [runningSessions, setRunningSessions] = useState<Set<string>>(new Set());
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedMessageItem[]>>({});
  const [queueStateBySession, setQueueStateBySession] = useState<
    Record<string, 'active' | 'paused' | 'failed' | 'emergency_stopped'>
  >({});

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [capturingScreen, setCapturingScreen] = useState(false);

  const [input, setInput] = useState('');
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [dismissedSlashInput, setDismissedSlashInput] = useState<string | null>(null);
  const slashListRef = useRef<HTMLDivElement | null>(null);

  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [quoteText, setQuoteText] = useState('');
  const [selectionPopover, setSelectionPopover] = useState<{
    text: string;
    x: number;
    y: number;
    placement: 'above' | 'below';
  } | null>(null);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [exportedTag, setExportedTag] = useState<string | null>(null);

  // Workspace dropdown, in-chat Ctrl+F search, inline edit, and image lightbox state
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findIndex, setFindIndex] = useState(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingMsgText, setEditingMsgText] = useState('');
  const [lightbox, setLightbox] = useState<{
    name: string;
    path: string;
    src: string;
  } | null>(null);
  const [realPathMap, setRealPathMap] = useState<Record<string, string>>({});
  const [saveErrorNotice, setSaveErrorNotice] = useState('');

  const isComposingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const chatContainerRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollUntilRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const lastSaveAtRef = useRef<number>(Date.now());
  const pendingBranchSessionsRef = useRef<Set<string>>(new Set());
  const pendingDeltaEventsRef = useRef<
    Array<{ event: ClaudeStreamEvent; capturedRunEpoch?: number }>
  >([]);
  const deltaRafIdRef = useRef<number | null>(null);

  // Fresh refs for race-free async queue dispatching across stream exit events
  const sessionsRef = useRef<Session[]>(sessions);
  sessionsRef.current = sessions;
  const updateSessions = useCallback((updater: (prev: Session[]) => Session[]) => {
    setSessions((prev) => {
      const next = updater(prev);
      sessionsRef.current = next;
      return next;
    });
  }, []);
  const composerRef = useRef({ ready, activeSessionId, input, attachments, quoteText });
  composerRef.current = { ready, activeSessionId, input, attachments, quoteText };
  const settingsRef = useRef<AppSettings>(settings);
  // Compute changes only after earlier saves finish, so a quick theme/favorite click
  // cannot restore a previously trusted directory from a stale copy of the settings.
  const settingsWrite = useRef(Promise.resolve());
  const changeSettings = useCallback((change: (current: AppSettings) => AppSettings) => {
    const task = settingsWrite.current.then(async () => {
      const saved = await window.desktopAPI.saveSettings(change(settingsRef.current));
      settingsRef.current = saved;
      setSettings(saved);
      return saved;
    });
    settingsWrite.current = task.then(() => {}, () => {});
    return task;
  }, []);
  const saveQuickSetting = useCallback(async (change: (current: AppSettings) => AppSettings) => {
    try {
      await changeSettings(change);
    } catch (err) {
      setSaveErrorNotice(`设置未保存，仍沿用原配置。${err instanceof Error ? err.message : String(err)}`);
    }
  }, [changeSettings]);
  const runningSessionsRef = useRef<Set<string>>(runningSessions);
  runningSessionsRef.current = runningSessions;
  const queuedBySessionRef = useRef<Record<string, QueuedMessageItem[]>>(queuedBySession);
  queuedBySessionRef.current = queuedBySession;
  const queueStateBySessionRef = useRef<
    Record<string, 'active' | 'paused' | 'failed' | 'emergency_stopped'>
  >(queueStateBySession);
  queueStateBySessionRef.current = queueStateBySession;
  const activeSessionIdRef = useRef<string>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const globalQueueEpochRef = useRef<number>(0);
  const sessionQueueEpochRef = useRef<Map<string, number>>(new Map());
  const bumpSessionQueueEpoch = useCallback((sid: string) => {
    const next = (sessionQueueEpochRef.current.get(sid) || 0) + 1;
    sessionQueueEpochRef.current.set(sid, next);
    return next;
  }, []);
  const activeRunIdBySessionRef = useRef<Map<string, string>>(new Map());
  const runCwdKeyByRunIdRef = useRef<Map<string, string>>(new Map());
  const runWorkspaceEpochByRunIdRef = useRef<Map<string, number>>(new Map());
  const pendingAttachmentsCountBySessionRef = useRef<Map<string, number>>(new Map());
  const realPathMapRef = useRef<Record<string, string>>(realPathMap);
  realPathMapRef.current = realPathMap;

  const hasPendingAsyncAttachment = useCallback((sid: string): boolean => {
    return (pendingAttachmentsCountBySessionRef.current.get(sid) || 0) > 0;
  }, []);

  const beginPendingAsyncAttachment = useCallback((sid: string) => {
    pendingAttachmentsCountBySessionRef.current.set(
      sid,
      (pendingAttachmentsCountBySessionRef.current.get(sid) || 0) + 1
    );
  }, []);

  const endPendingAsyncAttachment = useCallback((sid: string) => {
    const next = (pendingAttachmentsCountBySessionRef.current.get(sid) || 0) - 1;
    if (next <= 0) {
      pendingAttachmentsCountBySessionRef.current.delete(sid);
    } else {
      pendingAttachmentsCountBySessionRef.current.set(sid, next);
    }
  }, []);

  const filterMessagesForWorkspace = useCallback(
    (messages: ChatMessage[], targetCwd: string, session: Session): ChatMessage[] => {
      const targetKey = normalizePathKey(targetCwd, realPathMapRef.current);
      return messages.filter((m, idx) =>
        normalizePathKey(messageWorkspace(session, m, idx), realPathMapRef.current) === targetKey
      );
    },
    []
  );

  const clearSessionPreemptFlags = useCallback((sid: string) => {
    const cur = queuedBySessionRef.current[sid];
    if (!cur || !cur.some((q) => q.preempt || q.preemptForRunId)) return;
    const cleaned = cur.map((q) =>
      q.preempt || q.preemptForRunId ? { ...q, preempt: undefined, preemptForRunId: undefined } : q
    );
    const nextMap = { ...queuedBySessionRef.current, [sid]: cleaned };
    queuedBySessionRef.current = nextMap;
    setQueuedBySession(nextMap);
  }, []);

  // Initialize from Electron main process
  useEffect(() => {
    let mounted = true;
    window.desktopAPI.getAppInfo().then((info) => {
      if (!mounted) return;
      setDefaultCwd(info.defaultCwd);
      setBinary(info.binary);
      setSettings(info.settings);
      settingsRef.current = info.settings;
      setAlwaysOnTop(Boolean(info.alwaysOnTop));
      document.documentElement.setAttribute('data-theme', info.settings.theme);
      try {
        localStorage.setItem('ccd-theme', info.settings.theme);
      } catch {
        // ignore storage errors
      }

      if (info.sessions.length > 0) {
        const nonEmpty = info.sessions.filter((s) => hasSessionContent(s));
        const baseList = nonEmpty.length > 0 ? nonEmpty : [info.sessions[0]];
        const sorted = [...baseList].sort((a, b) => {
          const pa = a.pinned ? 1 : 0;
          const pb = b.pinned ? 1 : 0;
          if (pa !== pb) return pb - pa;
          return b.updatedAt - a.updatedAt;
        });
        sessionsRef.current = sorted;
        setSessions(sorted);
        setActiveSessionId(sorted[0].id);
        setInput(sorted[0].draftText || '');
        setAttachments(sorted[0].draftAttachments || []);
        setQuoteText(sorted[0].draftQuote || '');
      } else {
        const first = createSession(info.defaultCwd, info.settings);
        sessionsRef.current = [first];
        setSessions([first]);
        setActiveSessionId(first.id);
      }
      setReady(true);
    });

    return () => {
      mounted = false;
    };
  }, []);

  // Keep resolved Windows real paths (resolving symlinks/junctions) fresh for workspace trust & overlap detection
  useEffect(() => {
    if (!ready) return;
    const uniqueCwds = Array.from(
      new Set([
        ...sessions.map((s) => s.cwd).filter(Boolean),
        ...(settings.trustedWorkspaces || []).filter(Boolean),
      ])
    );
    const missing = uniqueCwds.filter((p) => !realPathMapRef.current[p]);
    if (missing.length === 0) return;
    let cancelled = false;
    void window.desktopAPI.resolveRealPaths(missing).then((resolved) => {
      if (cancelled || !resolved) return;
      setRealPathMap((prev) => {
        const next = { ...prev, ...resolved };
        realPathMapRef.current = next;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [ready, sessions, settings.trustedWorkspaces]);

  // Unified launch-failure finalizer: clears running state, marks message error, strips preempt & freezes queue
  const finalizeFailedLaunch = useCallback(
    (sessionId: string, runId: string, assistantMsgId: string, errMsg: string) => {
      if (activeRunIdBySessionRef.current.get(sessionId) !== runId) return;
      runCwdKeyByRunIdRef.current.delete(runId);
      runWorkspaceEpochByRunIdRef.current.delete(runId);
      activeRunIdBySessionRef.current.delete(sessionId);
      setRunningSessions((prev) => {
        const next = new Set(prev);
        next.delete(sessionId);
        runningSessionsRef.current = next;
        return next;
      });
      updateSessions((prev) => {
        return prev.map((s) =>
          s.id === sessionId
            ? {
                ...s,
                updatedAt: Date.now(),
                messages: s.messages.map((m) =>
                  m.id === assistantMsgId
                    ? { ...m, status: 'error' as const, error: errMsg }
                    : m
                ),
              }
            : s
        );
      });
      if ((queuedBySessionRef.current[sessionId]?.length || 0) > 0) {
        clearSessionPreemptFlags(sessionId);
        bumpSessionQueueEpoch(sessionId);
        const nextStates = {
          ...queueStateBySessionRef.current,
          [sessionId]: 'failed' as const,
        };
        queueStateBySessionRef.current = nextStates;
        setQueueStateBySession(nextStates);
      }
    },
    [bumpSessionQueueEpoch, clearSessionPreemptFlags]
  );

  // Dispatch a message turn immediately to a target session using freshest refs
  const dispatchMessageToSession = useCallback(
    async (
      sessionId: string,
      payload: {
        text: string;
        attachments: AttachmentItem[];
        quote: string;
        historyPrefix?: string;
        restartFromUserId?: string;
        clearDraft?: boolean;
        overrideCwd?: string;
        overrideModel?: string;
        overridePermissionMode?: PermissionMode;
      }
    ) => {
      const targetSession = sessionsRef.current.find((s) => s.id === sessionId);
      if (!targetSession) return;
      if (runningSessionsRef.current.has(sessionId)) return;

      const text = payload.text.trim();
      const outgoingAttachments = payload.attachments || [];
      const outgoingQuote = (payload.quote || '').trim();
      if (!text && outgoingAttachments.length === 0) return;

      const curSettings = settingsRef.current;
      const isEphemeral = Boolean(targetSession.ephemeral);
      const effectiveCwd = payload.overrideCwd || targetSession.cwd;
      const effectivePermissionMode =
        payload.overridePermissionMode !== undefined
          ? payload.overridePermissionMode
          : targetSession.permissionMode !== undefined
            ? targetSession.permissionMode
            : curSettings.defaultPermissionMode;
      const effectiveEffort = targetSession.effort || curSettings.defaultEffort || '';
      // Explicit 3-state model resolution: preserve frozen empty default ('') as well as explicit Flash/Pro
      const rawModel =
        payload.overrideModel !== undefined
          ? payload.overrideModel
          : targetSession.model || curSettings.defaultModel || '';
      const effectiveModel = /deepseek-v4-pro/i.test(rawModel)
        ? 'deepseek-v4-pro[1m]'
        : /deepseek-flash/i.test(rawModel)
          ? 'deepseek-flash[1m]'
          : '';
      const cwdKey = normalizePathKey(effectiveCwd, realPathMapRef.current);
      const sessionBoundCwdKey = normalizePathKey(
        targetSession.claudeSessionCwd || targetSession.cwd,
        realPathMapRef.current
      );
      const matchesBoundWorkspace = !sessionBoundCwdKey || cwdKey === sessionBoundCwdKey;
      const resumeSessionId =
        isEphemeral || payload.restartFromUserId || !matchesBoundWorkspace
          ? undefined
          : targetSession.claudeSessionId;

      const recapMsgs = isEphemeral
        ? filterMessagesForWorkspace(targetSession.messages, effectiveCwd, targetSession)
        : [];
      const effectiveHistoryPrefix =
        payload.historyPrefix !== undefined
          ? payload.historyPrefix
          : isEphemeral && recapMsgs.length > 0
            ? buildHistoryRecapForBranch(recapMsgs)
            : '';
      const basePrompt = buildPromptWithContext(text, outgoingAttachments, outgoingQuote);
      const promptForClaude = effectiveHistoryPrefix
        ? `${effectiveHistoryPrefix}\n\n${basePrompt}`
        : basePrompt;

      const trustedList = curSettings.trustedWorkspaces || [];
      const isTrustedWorkspace = trustedList.some(
        (t) => normalizePathKey(t, realPathMapRef.current) === cwdKey
      );

      const userMsg: ChatMessage = {
        id: uid(),
        role: 'user',
        createdAt: Date.now(),
        executionCwd: effectiveCwd,
        restartFromUserId: payload.restartFromUserId,
        text,
        quote: outgoingQuote || undefined,
        attachments: outgoingAttachments.length > 0 ? outgoingAttachments : undefined,
      };
      const assistantMsgId = uid();
      const runId = uid();
      const assistantMsg: ChatMessage = {
        id: assistantMsgId,
        role: 'assistant',
        createdAt: Date.now(),
        executionCwd: effectiveCwd,
        blocks: [],
        status: 'streaming',
        meta: {
          model: effectiveModel || undefined,
        },
      };

      const isFirstMessage = targetSession.messages.length === 0;
      const titleSource = text || outgoingAttachments[0]?.name || (isEphemeral ? '私密临时会话' : '新会话');
      const nextTitle =
        isFirstMessage && (targetSession.title === '新会话' || targetSession.title === '私密临时会话')
          ? (isEphemeral ? '私密: ' : '') +
            titleSource.replace(/\s+/g, ' ').slice(0, 26) +
            (titleSource.length > 26 ? '…' : '')
          : targetSession.title;

      setSessions((prev) => {
        const next = prev.map((s) =>
          s.id === sessionId
            ? {
                ...s,
                // Preserve current workspace's claudeSessionId when dispatching an older-cwd resumed queue item
                ...(!payload.restartFromUserId && normalizePathKey(s.cwd, realPathMapRef.current) === cwdKey
                  ? {
                      claudeSessionId: resumeSessionId,
                      claudeSessionCwd: resumeSessionId ? effectiveCwd : s.claudeSessionCwd,
                    }
                  : {}),
                title: nextTitle,
                updatedAt: Date.now(),
                // Only clear draft when explicitly submitted from composer; background queue MUST preserve unsent draft!
                ...(payload.clearDraft
                  ? { draftText: undefined, draftQuote: undefined, draftAttachments: undefined }
                  : {}),
                messages: [...s.messages, userMsg, assistantMsg],
              }
            : s
        );
        sessionsRef.current = next;
        return next;
      });

      stickToBottomRef.current = true;
      activeRunIdBySessionRef.current.set(sessionId, runId);
      runCwdKeyByRunIdRef.current.set(runId, cwdKey);
      runWorkspaceEpochByRunIdRef.current.set(runId, targetSession.workspaceEpoch || 0);

      setRunningSessions((prev) => {
        const next = new Set(prev);
        next.add(sessionId);
        runningSessionsRef.current = next;
        return next;
      });

      let res: { ok: boolean; error?: string };
      try {
        res = await window.desktopAPI.sendMessage({
          sessionId,
          messageId: assistantMsgId,
          runId,
          prompt: promptForClaude,
          cwd: effectiveCwd,
          claudeSessionId: resumeSessionId,
          permissionMode: effectivePermissionMode,
          model: effectiveModel,
          effort: effectiveEffort,
          trustedWorkspace: isTrustedWorkspace,
          ephemeral: isEphemeral,
          customSystemPrompt: curSettings.customSystemPrompt,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        finalizeFailedLaunch(sessionId, runId, assistantMsgId, `与主进程通信失败：${msg}`);
        return;
      }

      if (!res || !res.ok) {
        finalizeFailedLaunch(
          sessionId,
          runId,
          assistantMsgId,
          res?.error || '无法启动 Claude Code'
        );
      }
    },
    [filterMessagesForWorkspace, finalizeFailedLaunch]
  );

  const flushPendingDeltaEvents = useCallback(() => {
    if (deltaRafIdRef.current !== null) {
      window.cancelAnimationFrame(deltaRafIdRef.current);
      deltaRafIdRef.current = null;
    }
    const batch = pendingDeltaEventsRef.current;
    if (batch.length === 0) return;
    pendingDeltaEventsRef.current = [];
    updateSessions((prev) => {
      let working = prev;
      for (const item of batch) {
        working = applyEventWithBranch(
          working,
          item.event,
          item.capturedRunEpoch,
          realPathMapRef.current
        );
      }
      return working;
    });
  }, [updateSessions]);

  // Subscribe to Claude Code stream events with rAF-coalesced deltas, immutable run context & unified freeze gate
  useEffect(() => {
    const unsubscribe = window.desktopAPI.onClaudeEvent((event) => {
      const expectedRunId = activeRunIdBySessionRef.current.get(event.sessionId);
      if (event.runId && event.runId !== expectedRunId) {
        return;
      }

      // Capture immutable run workspace context SYNCHRONOUSLY at event receipt time so batched React updaters
      // never lose workspace verification even if a subsequent 'exit' event deletes map entries before flush!
      const capturedRunCwdKey = event.runId ? runCwdKeyByRunIdRef.current.get(event.runId) : undefined;
      const capturedRunEpoch = event.runId
        ? runWorkspaceEpochByRunIdRef.current.get(event.runId)
        : undefined;

      // Coalesce high-frequency streaming deltas to display frame rate (60-120Hz) so Markdown/Code never freezes
      if (event.kind === 'block_delta') {
        pendingDeltaEventsRef.current.push({ event, capturedRunEpoch });
        if (deltaRafIdRef.current === null) {
          deltaRafIdRef.current = window.requestAnimationFrame(() => {
            deltaRafIdRef.current = null;
            flushPendingDeltaEvents();
          });
        }
        return;
      }

      // Always flush any buffered deltas in strict arrival order before applying structural/terminal events
      flushPendingDeltaEvents();

      updateSessions((prev) => {
        let safeEvent = event;
        if ((event.kind === 'init' || event.kind === 'result') && event.claudeSessionId) {
          const sess = prev.find((s) => s.id === event.sessionId);
          const sessCwdKey = sess ? normalizePathKey(sess.cwd, realPathMapRef.current) : '';
          const sessEpoch = sess?.workspaceEpoch || 0;
          const cwdMismatch = Boolean(
            event.runId &&
              (!capturedRunCwdKey ||
                capturedRunCwdKey !== sessCwdKey ||
                (capturedRunEpoch !== undefined && capturedRunEpoch !== sessEpoch))
          );
          if (cwdMismatch) {
            safeEvent =
              event.kind === 'init'
                ? { ...event, claudeSessionId: '' }
                : { ...event, claudeSessionId: undefined };
          }
        }
        return applyEventWithBranch(prev, safeEvent, capturedRunEpoch, realPathMapRef.current);
      });

      if (event.kind === 'exit') {
        const sid = event.sessionId;
        if (event.runId) {
          runCwdKeyByRunIdRef.current.delete(event.runId);
          runWorkspaceEpochByRunIdRef.current.delete(event.runId);
        }
        if (!event.runId || !expectedRunId || event.runId === expectedRunId) {
          activeRunIdBySessionRef.current.delete(sid);
        }
        setRunningSessions((prev) => {
          const next = new Set(prev);
          next.delete(sid);
          runningSessionsRef.current = next;
          return next;
        });

        const queue = queuedBySessionRef.current[sid];
        const currentQueueState = queueStateBySessionRef.current[sid] || 'active';

        // UNIFIED FREEZE GATE: paused/failed/emergency_stopped ALWAYS blocks auto-dispatch (even preempted items!)
        if (currentQueueState !== 'active') {
          clearSessionPreemptFlags(sid);
          return;
        }

        // 1. Unified preemption: only valid when queue is active AND matches the exact aborted runId
        if (
          queue &&
          queue.length > 0 &&
          queue[0].preempt &&
          (!queue[0].preemptForRunId || !event.runId || queue[0].preemptForRunId === event.runId)
        ) {
          const preemptId = queue[0].id;
          const scheduledGlobal = globalQueueEpochRef.current;
          const scheduledSession = sessionQueueEpochRef.current.get(sid) || 0;
          window.setTimeout(() => {
            if (globalQueueEpochRef.current !== scheduledGlobal) return;
            if ((sessionQueueEpochRef.current.get(sid) || 0) !== scheduledSession) return;
            if ((queueStateBySessionRef.current[sid] || 'active') !== 'active') return;
            if (runningSessionsRef.current.has(sid)) return;
            const liveQueue = queuedBySessionRef.current[sid];
            if (!liveQueue || liveQueue.length === 0) return;
            const idx = liveQueue.findIndex((q) => q.id === preemptId && q.preempt);
            if (idx < 0) return;

            const target = liveQueue[idx];
            const rest = liveQueue
              .filter((_, i) => i !== idx)
              .map((q) =>
                q.preempt || q.preemptForRunId
                  ? { ...q, preempt: undefined, preemptForRunId: undefined }
                  : q
              );
            const nextMap = { ...queuedBySessionRef.current };
            if (rest.length > 0) {
              nextMap[sid] = rest;
            } else {
              delete nextMap[sid];
            }
            queuedBySessionRef.current = nextMap;
            setQueuedBySession(nextMap);

            // Predecessor was aborted for preemption: keep older remaining queued items paused until explicitly resumed
            if (rest.length > 0) {
              const nextStates = {
                ...queueStateBySessionRef.current,
                [sid]: 'paused' as const,
              };
              queueStateBySessionRef.current = nextStates;
              setQueueStateBySession(nextStates);
            }

            void dispatchMessageToSession(sid, {
              text: target.text,
              attachments: target.attachments || [],
              quote: target.quote || '',
              clearDraft: false,
              overrideCwd: target.cwd,
              overrideModel: target.model,
              overridePermissionMode: target.permissionMode,
            });
          }, 20);
          return;
        }

        // 2. If this turn did NOT succeed (failed or aborted), clear stale preempt & freeze queue!
        if (event.turnSucceeded !== true) {
          if (queue && queue.length > 0) {
            clearSessionPreemptFlags(sid);
            const existingState = queueStateBySessionRef.current[sid];
            const reason: 'paused' | 'failed' | 'emergency_stopped' =
              existingState === 'paused' || existingState === 'emergency_stopped'
                ? existingState
                : event.aborted
                  ? 'emergency_stopped'
                  : 'failed';
            const nextStates: Record<string, 'active' | 'paused' | 'failed' | 'emergency_stopped'> = {
              ...queueStateBySessionRef.current,
              [sid]: reason,
            };
            queueStateBySessionRef.current = nextStates;
            setQueueStateBySession(nextStates);
          }
          return;
        }

        // 3. STRICT SUCCESS & ACTIVE-QUEUE GATE: Only auto-dispatch when turnSucceeded===true AND queue is 'active'
        if (queue && queue.length > 0) {
          const scheduledGlobal = globalQueueEpochRef.current;
          const scheduledSession = sessionQueueEpochRef.current.get(sid) || 0;
          window.setTimeout(() => {
            if (globalQueueEpochRef.current !== scheduledGlobal) return;
            if ((sessionQueueEpochRef.current.get(sid) || 0) !== scheduledSession) return;
            if ((queueStateBySessionRef.current[sid] || 'active') !== 'active') return;
            if (runningSessionsRef.current.has(sid)) return;
            const liveQueue = queuedBySessionRef.current[sid];
            if (!liveQueue || liveQueue.length === 0) return;

            const [nextItem, ...rest] = liveQueue;
            const nextMap = { ...queuedBySessionRef.current };
            if (rest.length > 0) {
              nextMap[sid] = rest;
            } else {
              delete nextMap[sid];
            }
            queuedBySessionRef.current = nextMap;
            setQueuedBySession(nextMap);

            void dispatchMessageToSession(sid, {
              text: nextItem.text,
              attachments: nextItem.attachments || [],
              quote: nextItem.quote || '',
              clearDraft: false,
              overrideCwd: nextItem.cwd,
              overrideModel: nextItem.model,
              overridePermissionMode: nextItem.permissionMode,
            });
          }, 20);
        }
      }
    });
    return () => {
      unsubscribe();
      if (deltaRafIdRef.current !== null) {
        window.cancelAnimationFrame(deltaRafIdRef.current);
        deltaRafIdRef.current = null;
      }
    };
  }, [clearSessionPreemptFlags, dispatchMessageToSession, flushPendingDeltaEvents, updateSessions]);

  // Quit can precede both the composer and disk save timers. Flush any rAF deltas and include the live draft once.
  useEffect(() => window.desktopAPI.onFinalSnapshot(() => {
    // The IPC callback reads sessionsRef synchronously, before React's normal batched commit.
    flushSync(flushPendingDeltaEvents);
    const draft = composerRef.current;
    if (!draft.ready) return null;
    globalQueueEpochRef.current += 1;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    return sessionsRef.current.filter((s) => !s.ephemeral).map((s) =>
      s.id === draft.activeSessionId
        ? {
            ...s,
            draftText: draft.input || undefined,
            draftQuote: draft.quoteText || undefined,
            draftAttachments: draft.attachments.length ? draft.attachments : undefined,
          }
        : s
    );
  }), [flushPendingDeltaEvents]);

  // Persist sessions with adaptive debounce + 5s max-wait guarantee during long continuous streams
  useEffect(() => {
    if (!ready) return;
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
    }
    const elapsed = Date.now() - lastSaveAtRef.current;
    const delay = runningSessions.size > 0 ? (elapsed >= 5000 ? 0 : 1800) : 280;
    saveTimerRef.current = window.setTimeout(() => {
      lastSaveAtRef.current = Date.now();
      window.desktopAPI.saveSessions(sessions);
    }, delay);
    return () => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, [sessions, ready, runningSessions.size]);

  // Sync live composer draft into active non-ephemeral session (debounced 400ms) so direct exit never loses drafts
  useEffect(() => {
    if (!ready || !activeSessionId) return;
    const t = window.setTimeout(() => {
      updateSessions((prev) => {
        const target = prev.find((s) => s.id === activeSessionId);
        if (!target || target.ephemeral) return prev;
        const nextText = input || undefined;
        const nextQuote = quoteText || undefined;
        const nextAtts = attachments.length > 0 ? attachments : undefined;
        if (
          target.draftText === nextText &&
          target.draftQuote === nextQuote &&
          target.draftAttachments === nextAtts
        ) {
          return prev;
        }
        return prev.map((s) =>
          s.id === activeSessionId
            ? { ...s, draftText: nextText, draftQuote: nextQuote, draftAttachments: nextAtts }
            : s
        );
      });
    }, 400);
    return () => window.clearTimeout(t);
  }, [ready, activeSessionId, input, quoteText, attachments, updateSessions]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) || sessions[0] || null,
    [sessions, activeSessionId]
  );

  // Sync active session privacy context ONLY when active session ID or ephemeral status changes (zero per-token IPC spam)
  useEffect(() => {
    if (!ready || !activeSession) return;
    window.desktopAPI.setActiveSessionContext?.({
      sessionId: activeSession.id,
      ephemeral: Boolean(activeSession.ephemeral),
    });
  }, [ready, activeSession?.id, activeSession?.ephemeral]);

  // Apply theme attribute & persist for zero-flash next boot
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
    try {
      localStorage.setItem('ccd-theme', settings.theme);
    } catch {
      // ignore storage errors
    }
  }, [settings.theme]);

  const isCurrentRunning = activeSession ? runningSessions.has(activeSession.id) : false;
  const activeQueue = activeSession ? queuedBySession[activeSession.id] || [] : [];
  const queuedCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const [sid, list] of Object.entries(queuedBySession)) {
      if (list.length > 0) counts[sid] = list.length;
    }
    return counts;
  }, [queuedBySession]);

  // Combined built-in + user custom slash commands (custom overrides built-in of same /cmd without duplicate keys)
  const allSlashCommands = useMemo<SlashCommandDef[]>(() => {
    const custom: SlashCommandDef[] = (settings.customSlashCommands || []).map((c) => ({
      cmd: c.cmd.startsWith('/') ? c.cmd : `/${c.cmd}`,
      title: c.title,
      desc: c.desc,
      kind: c.autoSend ? 'send' : 'fill',
      text: c.prompt,
      isCustom: true,
    }));
    const customSet = new Set(custom.map((c) => c.cmd.toLowerCase()));
    return [...custom, ...BUILTIN_SLASH_COMMANDS.filter((b) => !customSet.has(b.cmd.toLowerCase()))];
  }, [settings.customSlashCommands]);

  // Filtered slash commands
  const matchingSlashCommands = useMemo(() => {
    const trimmed = input.trimStart();
    if (
      trimmed.startsWith('/') &&
      !trimmed.includes('\n') &&
      !trimmed.includes(' ') &&
      dismissedSlashInput !== input
    ) {
      const q = trimmed.toLowerCase();
      return allSlashCommands.filter(
        (c) => c.cmd.toLowerCase().startsWith(q) || c.title.toLowerCase().includes(q.slice(1))
      );
    }
    if (slashMenuOpen) {
      return allSlashCommands;
    }
    return [];
  }, [allSlashCommands, dismissedSlashInput, input, slashMenuOpen]);

  // In-conversation Ctrl+F matching message IDs (includes text, quotes, attachments, tool params/results, and errors)
  const findMatchMsgIds = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!findOpen || !q || !activeSession) return [] as string[];
    const matched: string[] = [];
    for (const m of activeSession.messages) {
      let hay = `${m.text || ''}\n${m.quote || ''}\n${m.error || ''}\n${m.stderr || ''}`;
      for (const att of m.attachments || []) {
        hay += `\n${att.name}\n${att.path}`;
      }
      for (const b of m.blocks || []) {
        if (b.type === 'text' || b.type === 'thinking') {
          hay += '\n' + b.text;
        } else if (b.type === 'tool_use') {
          hay += `\n${b.name}\n${b.rawInputJson || JSON.stringify(b.input || {})}\n${b.result || ''}`;
        }
      }
      if (hay.toLowerCase().includes(q)) {
        matched.push(m.id);
      }
    }
    return matched;
  }, [activeSession, findOpen, findQuery]);

  const findMatchMsgIdSet = useMemo(() => new Set(findMatchMsgIds), [findMatchMsgIds]);

  const currentFindMsgId =
    findMatchMsgIds.length > 0 ? findMatchMsgIds[findIndex % findMatchMsgIds.length] : null;

  useEffect(() => {
    setFindIndex(0);
  }, [findQuery, activeSessionId]);

  useEffect(() => {
    if (!currentFindMsgId) return;
    const el = scrollRef.current?.querySelector(`[data-msg-id="${currentFindMsgId}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [currentFindMsgId, findIndex]);

  // Current session active context footprint (latest assistant turn, not summed across turns)
  const sessionContextTokens = useMemo(() => {
    if (!activeSession) return 0;
    for (let i = activeSession.messages.length - 1; i >= 0; i--) {
      const m = activeSession.messages[i];
      if (m.role === 'assistant' && m.meta) {
        const ctx =
          m.meta.contextTokens ||
          (m.meta.inputTokens || 0) + (m.meta.outputTokens || 0);
        if (ctx > 0) return ctx;
      }
    }
    return 0;
  }, [activeSession]);

  const showSlashPalette =
    matchingSlashCommands.length > 0 &&
    (slashMenuOpen ||
      (dismissedSlashInput !== input &&
        input.trimStart().startsWith('/') &&
        !input.includes('\n') &&
        !input.trimStart().includes(' ')));

  useEffect(() => {
    setSlashIndex(0);
  }, [matchingSlashCommands.length, input]);

  // Auto-scroll selected item inside the `/` slash command palette on ArrowUp/ArrowDown
  useEffect(() => {
    if (!showSlashPalette) return;
    const selectedEl = slashListRef.current?.querySelector('.slash-item.is-selected');
    selectedEl?.scrollIntoView({ block: 'nearest' });
  }, [showSlashPalette, slashIndex]);

  const pinScrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollUntilRef.current = Date.now() + 80;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, []);

  // Smart auto-scroll when active session updates
  useEffect(() => {
    if (stickToBottomRef.current) {
      pinScrollToBottom();
    }
  }, [activeSession?.messages, activeSessionId, pinScrollToBottom]);

  // Keep pinned to bottom when async diagrams (e.g. Mermaid SVG) expand chat container height
  useEffect(() => {
    const container = chatContainerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stickToBottomRef.current) {
        pinScrollToBottom();
      }
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [activeSessionId, pinScrollToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const curTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = curTop;

    const isProgrammatic = Date.now() <= programmaticScrollUntilRef.current;
    if (!isProgrammatic) {
      setSelectionPopover((prev) => (prev ? null : prev));
    }

    const distanceFromBottom = el.scrollHeight - curTop - el.clientHeight;
    // Immediately release auto-scroll lock on the first deliberate upward wheel/trackpad tick
    if (!isProgrammatic && curTop < prevTop - 3) {
      stickToBottomRef.current = false;
    } else if (!isProgrammatic && distanceFromBottom < 36) {
      stickToBottomRef.current = true;
    }
    const showBtn = !stickToBottomRef.current && distanceFromBottom >= 48 && el.scrollHeight > el.clientHeight + 160;
    setShowScrollBottom((prev) => (prev === showBtn ? prev : showBtn));
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
    if (isCurrentRunning) {
      pinScrollToBottom();
    } else {
      programmaticScrollUntilRef.current = Date.now() + 450;
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  }, [isCurrentRunning, pinScrollToBottom]);

  // Auto-resize composer textarea synchronously before paint while preserving internal scrollTop on >7-line prompts
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const prevScrollTop = ta.scrollTop;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`;
    if (ta.scrollHeight > 180) {
      ta.scrollTop = prevScrollTop;
    }
  }, [input]);

  const appendAttachments = useCallback((items: AttachmentItem[]) => {
    if (items.length === 0) return;
    setAttachments((prev) => {
      const existingPaths = new Set(prev.map((a) => a.path));
      const merged = [...prev];
      for (const item of items) {
        if (!existingPaths.has(item.path)) {
          existingPaths.add(item.path);
          merged.push(item);
        }
      }
      return merged;
    });
  }, []);

  const appendAttachmentsToSession = useCallback(
    (targetSessionId: string, items: AttachmentItem[], isOriginPrivate: boolean) => {
      if (items.length === 0) return;
      const exists = sessionsRef.current.some((s) => s.id === targetSessionId);
      if (!exists) {
        // Origin session was deleted while async capture/paste was in flight: clean up private media & discard!
        if (isOriginPrivate) {
          void window.desktopAPI.cleanupPrivateSessionMedia?.(targetSessionId);
        }
        return;
      }
      if (activeSessionIdRef.current === targetSessionId) {
        appendAttachments(items);
        return;
      }
      // User switched away from the originating session: bind attachments strictly to the originating session's own draft!
      setSessions((prev) => {
        const next = prev.map((s) => {
          if (s.id !== targetSessionId) return s;
          const prevAtts = s.draftAttachments || [];
          const seen = new Set(prevAtts.map((a) => a.path));
          const merged = [...prevAtts];
          for (const item of items) {
            if (!seen.has(item.path)) {
              seen.add(item.path);
              merged.push(item);
            }
          }
          return { ...s, draftAttachments: merged };
        });
        sessionsRef.current = next;
        return next;
      });
    },
    [appendAttachments]
  );

  const handleFilesIntake = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;
      const originSessionId = activeSessionIdRef.current;
      const originSess = sessionsRef.current.find((s) => s.id === originSessionId);
      const isOriginPrivate = Boolean(originSess?.ephemeral);

      beginPendingAsyncAttachment(originSessionId);
      try {
        const diskPaths: string[] = [];
        const memoryImages: File[] = [];

        for (const file of files) {
          const localPath = window.desktopAPI.getPathForFile(file);
          if (localPath) {
            diskPaths.push(localPath);
          } else if (file.type.startsWith('image/')) {
            memoryImages.push(file);
          }
        }

        const added: AttachmentItem[] = [];
        if (diskPaths.length > 0) {
          const inspected = await window.desktopAPI.inspectPaths(diskPaths);
          added.push(...inspected);
        }

        const ephemeralSid = isOriginPrivate ? originSessionId : undefined;

        for (const imgFile of memoryImages) {
          try {
            const base64 = await fileToBase64(imgFile);
            const saved = await window.desktopAPI.savePastedImage({
              base64,
              mimeType: imgFile.type || 'image/png',
              name: imgFile.name,
              ephemeralSessionId: ephemeralSid,
            });
            added.push(saved);
          } catch {
            // skip unreadable image
          }
        }

        appendAttachmentsToSession(originSessionId, added, isOriginPrivate);
        if (activeSessionIdRef.current === originSessionId) {
          textareaRef.current?.focus();
        }
      } finally {
        endPendingAsyncAttachment(originSessionId);
      }
    },
    [appendAttachmentsToSession, beginPendingAsyncAttachment, endPendingAsyncAttachment]
  );

  // Global drag-and-drop file/image handler
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Boolean(e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files'));

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setIsDraggingFiles(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDraggingFiles(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void handleFilesIntake(e.dataTransfer.files);
      }
    };

    window.addEventListener('dragenter', onDragEnter, true);
    window.addEventListener('dragover', onDragOver, true);
    window.addEventListener('dragleave', onDragLeave, true);
    window.addEventListener('drop', onDrop, true);
    return () => {
      window.removeEventListener('dragenter', onDragEnter, true);
      window.removeEventListener('dragover', onDragOver, true);
      window.removeEventListener('dragleave', onDragLeave, true);
      window.removeEventListener('drop', onDrop, true);
    };
  }, [handleFilesIntake]);

  const handlePickFiles = useCallback(async () => {
    const originSessionId = activeSessionIdRef.current;
    beginPendingAsyncAttachment(originSessionId);
    try {
      const paths = await window.desktopAPI.pickFiles();
      if (paths.length === 0) return;
      const inspected = await window.desktopAPI.inspectPaths(paths);
      // Bind picked files strictly to originating session; pass false for private temp cleanup so user source files are never deleted
      appendAttachmentsToSession(originSessionId, inspected, false);
      if (activeSessionIdRef.current === originSessionId) {
        textareaRef.current?.focus();
      }
    } finally {
      endPendingAsyncAttachment(originSessionId);
    }
  }, [appendAttachmentsToSession, beginPendingAsyncAttachment, endPendingAsyncAttachment]);

  const handleCaptureScreen = useCallback(async (): Promise<AttachmentItem | null> => {
    if (capturingScreen) return null;
    const originSessionId = activeSessionIdRef.current;
    const originSess = sessionsRef.current.find((s) => s.id === originSessionId);
    const isOriginPrivate = Boolean(originSess?.ephemeral);
    const ephemeralSid = isOriginPrivate ? originSessionId : undefined;

    beginPendingAsyncAttachment(originSessionId);
    setCapturingScreen(true);
    try {
      const captured = await window.desktopAPI.captureScreenAttachment(true, ephemeralSid);
      if (captured) {
        appendAttachmentsToSession(originSessionId, [captured], isOriginPrivate);
        if (activeSessionIdRef.current === originSessionId) {
          window.setTimeout(() => textareaRef.current?.focus(), 40);
        }
      }
      return captured;
    } finally {
      endPendingAsyncAttachment(originSessionId);
      setCapturingScreen(false);
    }
  }, [appendAttachmentsToSession, beginPendingAsyncAttachment, capturingScreen, endPendingAsyncAttachment]);

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const files = Array.from(e.clipboardData?.files || []);
      if (files.length > 0) {
        e.preventDefault();
        void handleFilesIntake(files);
      }
    },
    [handleFilesIntake]
  );

  // Floating selection-to-quote popover inside the chat area
  useEffect(() => {
    const updateSelectionPopover = () => {
      const sel = window.getSelection();
      const chatEl = scrollRef.current;
      if (!sel || sel.isCollapsed || !chatEl) {
        setSelectionPopover(null);
        return;
      }

      const rawText = sel.toString().trim();
      if (!rawText) {
        setSelectionPopover(null);
        return;
      }

      const anchorNode = sel.anchorNode;
      const focusNode = sel.focusNode;
      if (
        !anchorNode ||
        !focusNode ||
        !chatEl.contains(anchorNode) ||
        !chatEl.contains(focusNode)
      ) {
        setSelectionPopover(null);
        return;
      }

      try {
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0)) {
          setSelectionPopover(null);
          return;
        }

        const centerX = rect.left + rect.width / 2;
        const clampedX = Math.max(88, Math.min(window.innerWidth - 88, centerX));
        const showBelow = rect.top < 96;
        const y = showBelow ? rect.bottom + 8 : rect.top - 8;

        setSelectionPopover({
          text: rawText.length > 2000 ? `${rawText.slice(0, 2000)}…` : rawText,
          x: clampedX,
          y,
          placement: showBelow ? 'below' : 'above',
        });
      } catch {
        setSelectionPopover(null);
      }
    };

    const onMouseUp = () => {
      window.setTimeout(updateSelectionPopover, 10);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.shiftKey || e.key === 'Escape') {
        if (e.key === 'Escape') {
          setSelectionPopover(null);
        } else {
          updateSelectionPopover();
        }
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.quote-popover-btn')) return;
      setSelectionPopover(null);
      if (!target?.closest('.slash-palette') && !target?.closest('.slash-trigger-btn')) {
        setSlashMenuOpen(false);
      }
      if (!target?.closest('.workspace-group')) {
        setWorkspaceMenuOpen(false);
      }
    };

    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, []);

  const handleApplySelectionQuote = useCallback(() => {
    if (!selectionPopover) return;
    setQuoteText(selectionPopover.text);
    setSelectionPopover(null);
    window.getSelection()?.removeAllRanges();
    setTimeout(() => textareaRef.current?.focus(), 20);
  }, [selectionPopover]);

  const resetTransientSessionUi = useCallback((closeSearchIfEmpty: boolean) => {
    setSlashMenuOpen(false);
    setDismissedSlashInput(null);
    setSelectionPopover(null);
    setWorkspaceMenuOpen(false);
    setEditingMsgId(null);
    setEditingMsgText('');
    if (closeSearchIfEmpty) {
      setFindOpen(false);
      setFindQuery('');
    }
  }, []);

  const handleNewSession = useCallback(() => {
    const activeHasContent = activeSession
      ? hasSessionContent(activeSession, input, attachments, quoteText) ||
        runningSessions.has(activeSession.id) ||
        (queuedBySession[activeSession.id]?.length || 0) > 0 ||
        hasPendingAsyncAttachment(activeSession.id)
      : false;

    // Only reuse an existing blank session if it is ALREADY in normal (non-private) mode!
    if (activeSession && !activeSession.ephemeral && !activeHasContent) {
      updateSessions((prev) =>
        prev.filter((s) => {
          const keep =
            s.id === activeSession.id ||
            hasSessionContent(s) ||
            runningSessions.has(s.id) ||
            (queuedBySession[s.id]?.length || 0) > 0 ||
            hasPendingAsyncAttachment(s.id);
          if (!keep && s.ephemeral) {
            void window.desktopAPI.cleanupPrivateSessionMedia(s.id);
          }
          return keep;
        })
      );
      setQuoteText('');
      resetTransientSessionUi(true);
      setTimeout(() => textareaRef.current?.focus(), 40);
      return;
    }

    // NEVER inherit a private session's working directory into a new persisted normal session
    const lastNormalCwd =
      sessionsRef.current.find((s) => !s.ephemeral && s.cwd)?.cwd ||
      settingsRef.current.recentWorkspaces?.[0] ||
      defaultCwd;
    const baseCwd = activeSession?.ephemeral
      ? lastNormalCwd
      : activeSession?.cwd || defaultCwd;
    const fresh = createSession(baseCwd, settingsRef.current);

    updateSessions((prev) => {
      const updated = prev
        .map((s) => {
          if (activeSession && s.id === activeSession.id) {
            return {
              ...s,
              draftText: input || undefined,
              draftQuote: quoteText || undefined,
              draftAttachments: attachments.length > 0 ? attachments : undefined,
            };
          }
          return s;
        })
        .filter((s) => {
          const keep =
            activeSession && s.id === activeSession.id
              ? activeHasContent
              : hasSessionContent(s) ||
                runningSessions.has(s.id) ||
                (queuedBySession[s.id]?.length || 0) > 0 ||
                hasPendingAsyncAttachment(s.id);
          if (!keep && s.ephemeral) {
            void window.desktopAPI.cleanupPrivateSessionMedia(s.id);
          }
          return keep;
        });
      return [fresh, ...updated];
    });

    setActiveSessionId(fresh.id);
    setInput('');
    setAttachments([]);
    setQuoteText('');
    resetTransientSessionUi(true);
    stickToBottomRef.current = true;
    setTimeout(() => textareaRef.current?.focus(), 40);
  }, [
    activeSession,
    attachments,
    defaultCwd,
    hasPendingAsyncAttachment,
    input,
    queuedBySession,
    quoteText,
    resetTransientSessionUi,
    runningSessions,
    updateSessions,
  ]);

  const handleSelectSession = useCallback(
    (targetId: string) => {
      if (!activeSession || targetId === activeSession.id) return;
      const target = sessions.find((s) => s.id === targetId);
      if (!target) return;

      const activeHasContent =
        hasSessionContent(activeSession, input, attachments, quoteText) ||
        runningSessions.has(activeSession.id) ||
        (queuedBySession[activeSession.id]?.length || 0) > 0 ||
        hasPendingAsyncAttachment(activeSession.id);

      updateSessions((prev) =>
        prev
          .map((s) => {
            if (s.id === activeSession.id && activeHasContent) {
              return {
                ...s,
                draftText: input || undefined,
                draftQuote: quoteText || undefined,
                draftAttachments: attachments.length > 0 ? attachments : undefined,
              };
            }
            return s;
          })
          .filter((s) => {
            const keep =
              s.id === targetId
                ? true
                : s.id === activeSession.id
                  ? activeHasContent
                  : hasSessionContent(s) ||
                    runningSessions.has(s.id) ||
                    (queuedBySession[s.id]?.length || 0) > 0 ||
                    hasPendingAsyncAttachment(s.id);
            if (!keep && s.ephemeral) {
              void window.desktopAPI.cleanupPrivateSessionMedia(s.id);
            }
            return keep;
          })
      );

      setActiveSessionId(targetId);
      setInput(target.draftText || '');
      setAttachments(target.draftAttachments || []);
      setQuoteText(target.draftQuote || '');
      resetTransientSessionUi(target.messages.length === 0);
      stickToBottomRef.current = true;
    },
    [
      activeSession,
      attachments,
      hasPendingAsyncAttachment,
      input,
      queuedBySession,
      quoteText,
      resetTransientSessionUi,
      runningSessions,
      sessions,
      updateSessions,
    ]
  );

  // Global in-window keyboard shortcuts (Ctrl+N, Ctrl+,, Ctrl+B, Ctrl+F)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'n') {
          e.preventDefault();
          handleNewSession();
        } else if (e.key === ',') {
          e.preventDefault();
          setSettingsOpen((v) => !v);
        } else if (k === 'b') {
          e.preventDefault();
          setSidebarOpen((v) => !v);
        } else if (k === 'f') {
          if (!activeSession || activeSession.messages.length === 0) return;
          e.preventDefault();
          setFindOpen(true);
          setTimeout(() => {
            findInputRef.current?.focus();
            findInputRef.current?.select();
          }, 20);
        }
      } else if (e.key === 'Escape' && lightbox) {
        setLightbox(null);
      } else if (e.key === 'Escape' && findOpen && !settingsOpen) {
        setFindOpen(false);
        setFindQuery('');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeSession, findOpen, handleNewSession, lightbox, settingsOpen]);

  // Listen to global hotkey / System Tray actions from Electron main process
  useEffect(() => {
    const unsub = window.desktopAPI.onMainAction((action) => {
      if (action.kind === 'attach_image' && action.item) {
        const targetSid = action.targetSessionId || activeSessionIdRef.current;
        appendAttachmentsToSession(targetSid, [action.item], Boolean(action.isPrivate));
        if (activeSessionIdRef.current === targetSid) {
          window.setTimeout(() => textareaRef.current?.focus(), 40);
        }
      } else if (action.kind === 'new_session') {
        handleNewSession();
      } else if (action.kind === 'emergency_stop_all') {
        // 1. Invalidate EVERY scheduled dequeue timer globally
        globalQueueEpochRef.current += 1;
        // 2. Strip any pending preempt priority while KEEPING all queued items safely in their queues
        const strippedQueues: Record<string, QueuedMessageItem[]> = {};
        let hadPreempt = false;
        for (const [sid, list] of Object.entries(queuedBySessionRef.current)) {
          strippedQueues[sid] = list.map((q) => {
            if (q.preempt || q.preemptForRunId) {
              hadPreempt = true;
              return { ...q, preempt: undefined, preemptForRunId: undefined };
            }
            return q;
          });
        }
        if (hadPreempt) {
          queuedBySessionRef.current = strippedQueues;
          setQueuedBySession(strippedQueues);
        }
        // A stop applies to existing queued work, not a future, unrelated queue.
        const nextStates: typeof queueStateBySessionRef.current = {};
        for (const sid of Object.keys(queuedBySessionRef.current)) {
          if ((queuedBySessionRef.current[sid]?.length || 0) > 0) {
            nextStates[sid] = 'emergency_stopped';
          }
        }
        queueStateBySessionRef.current = nextStates;
        setQueueStateBySession(nextStates);
        // 4. Abort all active sessions
        for (const sid of runningSessionsRef.current) {
          window.desktopAPI.abortSession(sid);
        }
      } else if (action.kind === 'save_error') {
        setSaveErrorNotice(action.message || '');
      }
    });
    return unsub;
  }, [appendAttachmentsToSession, handleNewSession]);

  const handleRenameSession = useCallback(
    (id: string, title: string) => {
      updateSessions((prev) =>
        prev.map((s) => (s.id === id ? { ...s, title, updatedAt: Date.now() } : s))
      );
    },
    [updateSessions]
  );

  const handleTogglePinSession = useCallback(
    (id: string) => {
      updateSessions((prev) =>
        prev.map((s) => (s.id === id ? { ...s, pinned: !s.pinned } : s))
      );
    },
    [updateSessions]
  );

  const applyWorkspaceFolder = useCallback(
    async (folderPath: string) => {
      if (!activeSession || !folderPath) return;
      setWorkspaceMenuOpen(false);
      const prevCwdKey = normalizePathKey(activeSession.cwd || '', realPathMapRef.current);
      const nextCwdKey = normalizePathKey(folderPath, realPathMapRef.current);
      const isDifferentWorkspace = Boolean(prevCwdKey && nextCwdKey && prevCwdKey !== nextCwdKey);

      // Isolate project context: switching to a different directory clears old project's CLI ID & ephemeral recap history
      setSessions((prev) => {
        const next = prev.map((s) =>
          s.id === activeSession.id
            ? {
                ...s,
                cwd: folderPath,
                ...(isDifferentWorkspace
                  ? {
                      claudeSessionId: undefined,
                      claudeSessionCwd: undefined,
                      prevWorkspaceCwd: s.cwd,
                      recapStartIndex: s.messages.length,
                      messages: s.messages.map((m, idx) => m.executionCwd
                        ? m : { ...m, executionCwd: messageWorkspace(s, m, idx) }),
                      workspaceEpoch: (s.workspaceEpoch || 0) + 1,
                    }
                  : {}),
                updatedAt: Date.now(),
              }
            : s
        );
        sessionsRef.current = next;
        return next;
      });

      if (isDifferentWorkspace && (queuedBySessionRef.current[activeSession.id]?.length || 0) > 0) {
        clearSessionPreemptFlags(activeSession.id);
        bumpSessionQueueEpoch(activeSession.id);
        const nextStates = {
          ...queueStateBySessionRef.current,
          [activeSession.id]: 'paused' as const,
        };
        queueStateBySessionRef.current = nextStates;
        setQueueStateBySession(nextStates);
      }

      // Private temporary sessions MUST NOT record visited directories into global recentWorkspaces
      if (activeSession.ephemeral) return;

      await saveQuickSetting(cur => ({
        ...cur,
        recentWorkspaces: [
          folderPath,
          ...(cur.recentWorkspaces || []).filter(p => normalizePathKey(p, realPathMapRef.current) !== nextCwdKey),
        ].slice(0, 10),
      }));
    },
    [activeSession, bumpSessionQueueEpoch, clearSessionPreemptFlags, saveQuickSetting]
  );

  const handlePickWorkspace = useCallback(async () => {
    if (!activeSession) return;
    setWorkspaceMenuOpen(false);
    const picked = await window.desktopAPI.pickFolder(activeSession.cwd || defaultCwd);
    if (!picked) return;
    await applyWorkspaceFolder(picked);
  }, [activeSession, applyWorkspaceFolder, defaultCwd]);

  const handleNewPrivateSession = useCallback(() => {
    const baseCwd = activeSession?.cwd || defaultCwd;
    const fresh = createSession(baseCwd, settingsRef.current, true);
    const activeHasContent = activeSession
      ? hasSessionContent(activeSession, input, attachments, quoteText) ||
        runningSessions.has(activeSession.id) ||
        (queuedBySession[activeSession.id]?.length || 0) > 0 ||
        hasPendingAsyncAttachment(activeSession.id)
      : false;
    updateSessions((prev) => {
      const updated = prev
        .map((s) => {
          if (activeSession && s.id === activeSession.id) {
            return {
              ...s,
              draftText: input || undefined,
              draftQuote: quoteText || undefined,
              draftAttachments: attachments.length > 0 ? attachments : undefined,
            };
          }
          return s;
        })
        .filter((s) => {
          const keep =
            activeSession && s.id === activeSession.id
              ? activeHasContent
              : hasSessionContent(s) ||
                runningSessions.has(s.id) ||
                (queuedBySession[s.id]?.length || 0) > 0 ||
                hasPendingAsyncAttachment(s.id);
          if (!keep && s.ephemeral) {
            void window.desktopAPI.cleanupPrivateSessionMedia(s.id);
          }
          return keep;
        });
      return [fresh, ...updated];
    });
    setActiveSessionId(fresh.id);
    setInput('');
    setAttachments([]);
    setQuoteText('');
    resetTransientSessionUi(true);
    stickToBottomRef.current = true;
    setTimeout(() => textareaRef.current?.focus(), 40);
  }, [
    activeSession,
    attachments,
    defaultCwd,
    hasPendingAsyncAttachment,
    input,
    queuedBySession,
    quoteText,
    resetTransientSessionUi,
    runningSessions,
    updateSessions,
  ]);

  const toggleWorkspaceSetting = useCallback(async (
    folderPath: string, field: 'trustedWorkspaces' | 'favoriteWorkspaces', limit: number
  ) => {
    if (!folderPath) return;
    const key = normalizePathKey(folderPath, realPathMapRef.current);
    await saveQuickSetting(cur => {
      const list = cur[field] || [];
      const rest = list.filter(p => normalizePathKey(p, realPathMapRef.current) !== key);
      return { ...cur, [field]: rest.length < list.length ? rest : [folderPath, ...list].slice(0, limit) };
    });
  }, [saveQuickSetting]);

  const handleToggleTrustWorkspace = useCallback((folderPath: string) =>
    toggleWorkspaceSetting(folderPath, 'trustedWorkspaces', 40), [toggleWorkspaceSetting]);

  const handleToggleFavoriteWorkspace = useCallback((folderPath: string) =>
    toggleWorkspaceSetting(folderPath, 'favoriteWorkspaces', 16), [toggleWorkspaceSetting]);

  const handleCyclePermissionMode = useCallback(() => {
    if (!activeSession) return;
    const cur =
      activeSession.permissionMode ||
      settingsRef.current.defaultPermissionMode ||
      'bypassPermissions';
    const idx = MODE_CYCLE.findIndex((m) => m.value === cur);
    const next = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length].value;
    updateSessions((prev) =>
      prev.map((s) => (s.id === activeSession.id ? { ...s, permissionMode: next } : s))
    );
  }, [activeSession, updateSessions]);

  const handleCycleModel = useCallback(() => {
    if (!activeSession) return;
    const effective = activeSession.model || settingsRef.current.defaultModel || '';
    const isCurrentlyPro = /deepseek-v4-pro/i.test(effective);
    // Explicitly store target model ID so switching Flash ALWAYS overrides default Pro
    const next = isCurrentlyPro ? 'deepseek-flash[1m]' : 'deepseek-v4-pro[1m]';
    updateSessions((prev) =>
      prev.map((s) => (s.id === activeSession.id ? { ...s, model: next } : s))
    );
  }, [activeSession, updateSessions]);

  const handleExportReply = useCallback(
    async (msgId: string, format: 'docx' | 'pdf', fullText: string) => {
      if (!activeSession || !fullText.trim()) return;
      const key = `${msgId}-${format}`;
      try {
        const res =
          format === 'docx'
            ? await window.desktopAPI.exportReplyDocx({
                title: activeSession.title,
                markdown: fullText,
              })
            : await window.desktopAPI.exportReplyPdf({
                title: activeSession.title,
                markdown: fullText,
              });
        if (res.ok) {
          setExportedTag(key);
          window.setTimeout(() => {
            setExportedTag((prev) => (prev === key ? null : prev));
          }, 2200);
        } else {
          setSaveErrorNotice(res.error || '导出文档失败，请检查目标文件是否被其他程序占用。');
        }
      } catch (err) {
        setSaveErrorNotice(
          `导出文档失败：${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [activeSession]
  );

  const openImageLightbox = useCallback((att: AttachmentItem) => {
    const initialSrc = att.thumbnailDataUrl || '';
    setLightbox({ name: att.name, path: att.path, src: initialSrc });
    void window.desktopAPI.readImageDataUrl(att.path).then((fullSrc) => {
      if (!fullSrc) return;
      setLightbox((prev) => (prev && prev.path === att.path ? { ...prev, src: fullSrc } : prev));
    });
  }, []);

  // Unified branch restart (shared by Edit-and-Resend and Retry): preserves original executionCwd,
  // filters history strictly to that workspace, and respects global/session emergency stop before truncating!
  const scheduleBranchRestart = useCallback(
    (
      sessionId: string,
      truncateAtIndex: number,
      params: {
        text: string;
        attachments: AttachmentItem[];
        quote: string;
        executionCwd?: string;
      }
    ) => {
      if (
        runningSessionsRef.current.has(sessionId) ||
        pendingBranchSessionsRef.current.has(sessionId)
      ) {
        return;
      }
      const requestedTurnId = sessionsRef.current.find(s => s.id === sessionId)?.messages[truncateAtIndex]?.id;
      if (!requestedTurnId) return;
      const scheduledGlobal = globalQueueEpochRef.current;
      const scheduledSession = sessionQueueEpochRef.current.get(sessionId) || 0;
      pendingBranchSessionsRef.current.add(sessionId);

      window.setTimeout(() => {
        pendingBranchSessionsRef.current.delete(sessionId);
        if (globalQueueEpochRef.current !== scheduledGlobal) return;
        if ((sessionQueueEpochRef.current.get(sessionId) || 0) !== scheduledSession) return;
        if (runningSessionsRef.current.has(sessionId)) return;

        const curSession = sessionsRef.current.find((s) => s.id === sessionId);
        if (!curSession) return;
        const source = curSession.messages[truncateAtIndex];
        if (!source || source.id !== requestedTurnId || source.role !== 'user') return;
        const targetCwd = params.executionCwd || messageWorkspace(curSession, source, truncateAtIndex);
        if (!targetCwd) {
          setSaveErrorNotice('这条旧消息缺少原工作目录，未执行重试。请确认目录后作为新消息发送。');
          return;
        }
        const original = source.restartFromUserId
          ? curSession.messages.findIndex(m => m.role === 'user' && m.id === source.restartFromUserId)
          : -1;
        const start = original >= 0 && original < truncateAtIndex ? original : truncateAtIndex;
        const sameWorkspaceKept = filterMessagesForWorkspace(curSession.messages.slice(0, start), targetCwd, curSession);
        const historyPrefix =
          sameWorkspaceKept.length > 0 ? buildHistoryRecapForBranch(sameWorkspaceKept) : '';

        void dispatchMessageToSession(sessionId, {
          text: params.text,
          attachments: params.attachments,
          quote: params.quote,
          overrideCwd: targetCwd,
          historyPrefix,
          restartFromUserId: curSession.messages[start].id,
        });
      }, 20);
    },
    [dispatchMessageToSession, filterMessagesForWorkspace]
  );

  const handleCommitEditUserMessage = useCallback(
    (msg: ChatMessage) => {
      if (!activeSession || runningSessionsRef.current.has(activeSession.id)) return;
      const nextText = editingMsgText.trim();
      const origAtts = msg.attachments || [];
      if (!nextText && origAtts.length === 0) return;

      const idx = activeSession.messages.findIndex((m) => m.id === msg.id);
      if (idx < 0) return;

      setEditingMsgId(null);
      setEditingMsgText('');

      scheduleBranchRestart(activeSession.id, idx, {
        text: nextText,
        attachments: origAtts,
        quote: msg.quote || '',
        executionCwd: msg.executionCwd,
      });
    },
    [activeSession, editingMsgText, scheduleBranchRestart]
  );

  const handleToggleAlwaysOnTop = useCallback(async () => {
    const next = await window.desktopAPI.toggleAlwaysOnTop();
    setAlwaysOnTop(next);
  }, []);

  const handleExportSession = useCallback(async () => {
    if (!activeSession || activeSession.messages.length === 0) return;
    try {
      const markdown = buildSessionMarkdown(activeSession);
      const res = await window.desktopAPI.exportSessionMarkdown({
        title: activeSession.title,
        markdown,
      });
      if (res.ok && res.path) {
        void window.desktopAPI.showItemInFolder(res.path);
      } else if (res.error) {
        setSaveErrorNotice(res.error);
      }
    } catch (err) {
      setSaveErrorNotice(`导出对话失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [activeSession]);

  const handleCopyReply = useCallback((msgId: string, fullText: string) => {
    if (!fullText.trim()) return;
    navigator.clipboard
      ?.writeText(fullText)
      .then(() => {
        setCopiedMsgId(msgId);
        window.setTimeout(() => {
          setCopiedMsgId((prev) => (prev === msgId ? null : prev));
        }, 1800);
      })
      .catch(() => {
        setSaveErrorNotice('复制失败：系统剪贴板当前被其他程序占用，请稍后重试。');
      });
  }, []);

  const handleDeleteSession = useCallback(
    (id: string) => {
      const deleting = sessionsRef.current.find((s) => s.id === id);
      if (runningSessions.has(id)) {
        window.desktopAPI.abortSession(id);
      }
      if (deleting?.ephemeral) {
        void window.desktopAPI.cleanupPrivateSessionMedia(id);
      }
      bumpSessionQueueEpoch(id);
      if (queuedBySessionRef.current[id]) {
        const nextMap = { ...queuedBySessionRef.current };
        delete nextMap[id];
        queuedBySessionRef.current = nextMap;
        setQueuedBySession(nextMap);
      }

      const remaining = sessionsRef.current.filter((s) => s.id !== id);
      let nextList: Session[];
      let nextActive: Session | null = null;
      if (remaining.length === 0) {
        const fresh = createSession(defaultCwd, settingsRef.current);
        nextList = [fresh];
        nextActive = fresh;
      } else {
        nextList = remaining;
        if (id === activeSessionId) {
          nextActive = remaining[0];
        }
      }

      sessionsRef.current = nextList;
      setSessions(nextList);

      // Isolate composer draft strictly per session: NEVER leak deleted (especially private!) draft into the newly active session
      if (nextActive) {
        setActiveSessionId(nextActive.id);
        setInput(nextActive.draftText || '');
        setAttachments(nextActive.draftAttachments || []);
        setQuoteText(nextActive.draftQuote || '');
        resetTransientSessionUi(nextActive.messages.length === 0);
      }
    },
    [activeSessionId, bumpSessionQueueEpoch, defaultCwd, resetTransientSessionUi, runningSessions]
  );

  const handleRemoveQueuedItem = useCallback((sessionId: string, itemId: string) => {
    const cur = queuedBySessionRef.current[sessionId] || [];
    const rest = cur.filter((item) => item.id !== itemId);
    const nextMap = { ...queuedBySessionRef.current };
    if (rest.length > 0) {
      nextMap[sessionId] = rest;
    } else {
      delete nextMap[sessionId];
    }
    queuedBySessionRef.current = nextMap;
    setQueuedBySession(nextMap);
  }, []);

  const handleClearQueue = useCallback(
    (sessionId: string) => {
      bumpSessionQueueEpoch(sessionId);
      const nextMap = { ...queuedBySessionRef.current };
      delete nextMap[sessionId];
      queuedBySessionRef.current = nextMap;
      setQueuedBySession(nextMap);
      const nextStates = { ...queueStateBySessionRef.current };
      delete nextStates[sessionId];
      queueStateBySessionRef.current = nextStates;
      setQueueStateBySession(nextStates);
    },
    [bumpSessionQueueEpoch]
  );

  const handleEditQueuedItem = useCallback(
    (sessionId: string, item: QueuedMessageItem) => {
      const owner = sessionsRef.current.find(s => s.id === sessionId);
      if (!owner || sessionId !== activeSessionIdRef.current) return;
      if (item.cwd && normalizePathKey(item.cwd, realPathMapRef.current) !==
        normalizePathKey(owner.cwd, realPathMapRef.current)) return;
      handleRemoveQueuedItem(sessionId, item.id);
      if (item.text) {
        setInput((prev) => (prev.trim() ? `${prev}\n${item.text}` : item.text));
      }
      if (item.attachments && item.attachments.length > 0) {
        appendAttachments(item.attachments);
      }
      if (item.quote) {
        setQuoteText(item.quote);
      }
      setTimeout(() => textareaRef.current?.focus(), 20);
    },
    [appendAttachments, handleRemoveQueuedItem]
  );

  const handleSendQueuedNow = useCallback(
    (sessionId: string, item: QueuedMessageItem) => {
      const cur = queuedBySessionRef.current[sessionId] || [];
      const rest = cur
        .filter((q) => q.id !== item.id)
        .map((q) =>
          q.preempt || q.preemptForRunId
            ? { ...q, preempt: undefined, preemptForRunId: undefined }
            : q
        );

      if (runningSessionsRef.current.has(sessionId)) {
        // Explicit user preemption authorizes running THIS item after aborting the current run (even if queue was frozen);
        // any older remaining items stay safely paused once this item dispatches!
        if ((queueStateBySessionRef.current[sessionId] || 'active') !== 'active') {
          const nextStates = { ...queueStateBySessionRef.current };
          delete nextStates[sessionId];
          queueStateBySessionRef.current = nextStates;
          setQueueStateBySession(nextStates);
        }
        const promoted: QueuedMessageItem = {
          ...item,
          preempt: true,
          preemptForRunId: activeRunIdBySessionRef.current.get(sessionId),
        };
        const nextMap = {
          ...queuedBySessionRef.current,
          [sessionId]: [promoted, ...rest],
        };
        queuedBySessionRef.current = nextMap;
        setQueuedBySession(nextMap);
        window.desktopAPI.abortSession(sessionId);
      } else {
        const nextMap = { ...queuedBySessionRef.current };
        if (rest.length > 0) {
          nextMap[sessionId] = rest;
        } else {
          delete nextMap[sessionId];
        }
        queuedBySessionRef.current = nextMap;
        setQueuedBySession(nextMap);
        void dispatchMessageToSession(sessionId, {
          text: item.text,
          attachments: item.attachments || [],
          quote: item.quote || '',
          clearDraft: false,
          overrideCwd: item.cwd,
          overrideModel: item.model,
          overridePermissionMode: item.permissionMode,
        });
      }
    },
    [dispatchMessageToSession]
  );

  const handleResumeQueue = useCallback(
    (sessionId: string) => {
      if (runningSessionsRef.current.has(sessionId)) return;
      // Explicitly unfreeze queue state only on user resume action
      const nextStates = { ...queueStateBySessionRef.current };
      delete nextStates[sessionId];
      queueStateBySessionRef.current = nextStates;
      setQueueStateBySession(nextStates);

      const queue = queuedBySessionRef.current[sessionId];
      if (!queue || queue.length === 0) return;
      const [first, ...restRaw] = queue;
      const rest = restRaw.map((q) =>
        q.preempt || q.preemptForRunId
          ? { ...q, preempt: undefined, preemptForRunId: undefined }
          : q
      );
      const nextMap = { ...queuedBySessionRef.current };
      if (rest.length > 0) {
        nextMap[sessionId] = rest;
      } else {
        delete nextMap[sessionId];
      }
      queuedBySessionRef.current = nextMap;
      setQueuedBySession(nextMap);
      void dispatchMessageToSession(sessionId, {
        text: first.text,
        attachments: first.attachments || [],
        quote: first.quote || '',
        clearDraft: false,
        overrideCwd: first.cwd,
        overrideModel: first.model,
        overridePermissionMode: first.permissionMode,
      });
    },
    [dispatchMessageToSession]
  );

  const handleSend = useCallback(
    async (
      overridePrompt?: string,
      overrideAttachments?: AttachmentItem[],
      overrideQuote?: string
    ) => {
      if (!activeSession) return;
      const text = (overridePrompt ?? input).trim();
      const outgoingAttachments =
        overrideAttachments !== undefined
          ? overrideAttachments
          : overridePrompt === undefined
          ? attachments
          : [];
      const outgoingQuote =
        overrideQuote !== undefined
          ? overrideQuote
          : overridePrompt === undefined
          ? quoteText.trim()
          : '';
      if (!text && outgoingAttachments.length === 0) {
        return;
      }

      setSlashMenuOpen(false);

      // If this session is currently running, freeze RESOLVED cwd/model/EFFECTIVE permission snapshot into its queue item
      if (runningSessionsRef.current.has(activeSession.id)) {
        const resolvedRawModel = activeSession.model || settingsRef.current.defaultModel || '';
        const resolvedFrozenModel = /deepseek-v4-pro/i.test(resolvedRawModel)
          ? 'deepseek-v4-pro[1m]'
          : /deepseek-flash/i.test(resolvedRawModel)
            ? 'deepseek-flash[1m]'
            : '';
        const curCwdKey = normalizePathKey(activeSession.cwd, realPathMapRef.current);
        const isCwdTrustedNow = (settingsRef.current.trustedWorkspaces || []).some(
          (t) => normalizePathKey(t, realPathMapRef.current) === curCwdKey
        );
        // Freeze EFFECTIVE permission mode at enqueue time so later trusting the workspace NEVER silently escalates an old queued item!
        const frozenPermissionMode: PermissionMode =
          !isCwdTrustedNow && activeSession.permissionMode === 'bypassPermissions'
            ? 'acceptEdits'
            : activeSession.permissionMode;
        const queuedItem: QueuedMessageItem = {
          id: uid(),
          text,
          quote: outgoingQuote || undefined,
          attachments: outgoingAttachments.length > 0 ? outgoingAttachments : undefined,
          createdAt: Date.now(),
          cwd: activeSession.cwd,
          model: resolvedFrozenModel,
          permissionMode: frozenPermissionMode,
        };
        const prevList = queuedBySessionRef.current[activeSession.id] || [];
        if (!prevList.length && queueStateBySessionRef.current[activeSession.id]) {
          const states = { ...queueStateBySessionRef.current };
          delete states[activeSession.id];
          queueStateBySessionRef.current = states;
          setQueueStateBySession(states);
        }
        const nextMap = {
          ...queuedBySessionRef.current,
          [activeSession.id]: [...prevList, queuedItem],
        };
        queuedBySessionRef.current = nextMap;
        setQueuedBySession(nextMap);

        if (overridePrompt === undefined) {
          setInput('');
          setAttachments([]);
          setQuoteText('');
        }
        setTimeout(() => textareaRef.current?.focus(), 20);
        return;
      }

      if (overridePrompt === undefined) {
        setInput('');
        setAttachments([]);
        setQuoteText('');
      }

      await dispatchMessageToSession(activeSession.id, {
        text,
        attachments: outgoingAttachments,
        quote: outgoingQuote,
        clearDraft: overridePrompt === undefined,
      });
    },
    [activeSession, attachments, dispatchMessageToSession, input, quoteText]
  );

  const handleRetryAssistantMessage = useCallback(
    (assistantMsgId: string) => {
      if (!activeSession || runningSessions.has(activeSession.id)) return;
      const msgs = activeSession.messages;
      const idx = msgs.findIndex((m) => m.id === assistantMsgId);
      if (idx <= 0) return;
      const prevUser = msgs[idx - 1];
      const assistantMsg = msgs[idx];
      if (!prevUser || prevUser.role !== 'user') return;

      scheduleBranchRestart(activeSession.id, idx - 1, {
        text: prevUser.text || '',
        attachments: prevUser.attachments || [],
        quote: prevUser.quote || '',
        executionCwd: prevUser.executionCwd || assistantMsg?.executionCwd,
      });
    },
    [activeSession, runningSessions, scheduleBranchRestart]
  );

  const executeSlashCommand = useCallback(
    async (item: SlashCommandDef) => {
      setSlashMenuOpen(false);
      if (item.kind === 'new') {
        setInput('');
        handleNewSession();
        return;
      }
      if (item.kind === 'new_private') {
        setInput('');
        handleNewPrivateSession();
        return;
      }
      if (item.kind === 'mode_plan') {
        if (activeSession) {
          updateSessions((prev) =>
            prev.map((s) => (s.id === activeSession.id ? { ...s, permissionMode: 'plan' } : s))
          );
        }
        setInput('');
        textareaRef.current?.focus();
        return;
      }
      if (item.kind === 'mode_bypass') {
        if (activeSession) {
          updateSessions((prev) =>
            prev.map((s) =>
              s.id === activeSession.id ? { ...s, permissionMode: 'bypassPermissions' } : s
            )
          );
        }
        setInput('');
        textareaRef.current?.focus();
        return;
      }
      if (item.kind === 'screenshot') {
        const originSessionId = activeSessionIdRef.current;
        setInput('');
        const captured = await handleCaptureScreen();
        if (captured) {
          const defaultPrompt = '请帮我查看并分析这张截屏中的内容：';
          if (activeSessionIdRef.current === originSessionId) {
            setInput((prev) => prev || defaultPrompt);
          } else {
            // Bind slash-command default prompt strictly to the originating session's draft (never leak to another session!)
            setSessions((prev) => {
              const next = prev.map((s) =>
                s.id === originSessionId && !s.draftText
                  ? { ...s, draftText: defaultPrompt }
                  : s
              );
              sessionsRef.current = next;
              return next;
            });
          }
        }
        return;
      }
      if (item.kind === 'fill' && item.text) {
        setInput(item.text);
        setTimeout(() => textareaRef.current?.focus(), 20);
        return;
      }
      if (item.kind === 'send' && item.text) {
        setInput('');
        void handleSend(item.text);
      }
    },
    [activeSession, handleCaptureScreen, handleNewPrivateSession, handleNewSession, handleSend]
  );

  const handleAbort = useCallback(() => {
    if (!activeSession) return;
    const sid = activeSession.id;
    // Bump ONLY this session's epoch so pausing A NEVER cancels another unrelated session's scheduled dequeue!
    bumpSessionQueueEpoch(sid);
    const cur = queuedBySessionRef.current[sid];
    if (cur && cur.length > 0) {
      const cleaned = cur.map((q) =>
        q.preempt || q.preemptForRunId
          ? { ...q, preempt: undefined, preemptForRunId: undefined }
          : q
      );
      const nextMap = { ...queuedBySessionRef.current, [sid]: cleaned };
      queuedBySessionRef.current = nextMap;
      setQueuedBySession(nextMap);
      const nextStates = {
        ...queueStateBySessionRef.current,
        [sid]: 'paused' as const,
      };
      queueStateBySessionRef.current = nextStates;
      setQueueStateBySession(nextStates);
    }
    window.desktopAPI.abortSession(sid);
  }, [activeSession, bumpSessionQueueEpoch]);

  const handleToggleTheme = useCallback(() =>
    saveQuickSetting(cur => ({ ...cur, theme: cur.theme === 'dark' ? 'light' : 'dark' })),
    [saveQuickSetting]
  );

  const handleSaveSettings = useCallback(async (nextSettings: AppSettings) => {
    const saved = await changeSettings(current => ({
      ...nextSettings,
      trustedWorkspaces: current.trustedWorkspaces,
      recentWorkspaces: current.recentWorkspaces,
      favoriteWorkspaces: current.favoriteWorkspaces,
    }));
    try {
      const info = await window.desktopAPI.detectBinary(saved.claudePath);
      if (settingsRef.current.claudePath === saved.claudePath) setBinary(info);
    } catch {
      setSaveErrorNotice('配置已保存，但暂时未能重新检测 Claude Code。');
    }
  }, [changeSettings]);

  const handleRedetectBinary = useCallback(async (customPath?: string) => {
    const info = await window.desktopAPI.detectBinary(customPath);
    setBinary(info);
    return info;
  }, []);

  const handleOpenSettings = useCallback(() => setSettingsOpen(true), []);
  const handleCollapseSidebar = useCallback(() => setSidebarOpen(false), []);
  const handleStartEditUserMessage = useCallback((msgId: string, currentText: string) => {
    setEditingMsgId(msgId);
    setEditingMsgText(currentText);
  }, []);
  const handleCancelEditUserMessage = useCallback(() => {
    setEditingMsgId(null);
    setEditingMsgText('');
  }, []);

  const extraReferencedPaths = useMemo(() => {
    if (!settingsOpen) return undefined;
    const paths: string[] = [];
    for (const a of attachments) {
      if (a.path) paths.push(a.path);
    }
    for (const list of Object.values(queuedBySession)) {
      for (const q of list) {
        for (const a of q.attachments || []) {
          if (a.path) paths.push(a.path);
        }
      }
    }
    for (const s of sessions) {
      for (const a of s.draftAttachments || []) {
        if (a.path) paths.push(a.path);
      }
      for (const m of s.messages) {
        for (const a of m.attachments || []) {
          if (a.path) paths.push(a.path);
        }
      }
    }
    return [...new Set(paths)];
  }, [attachments, queuedBySession, sessions, settingsOpen]);

  if (!ready || !activeSession) {
    return (
      <div className="boot-screen">
        <Loader2 size={22} className="spin" />
        <span>正在加载 Claude Code Desktop…</span>
      </div>
    );
  }

  const currentModeObj =
    MODE_CYCLE.find((m) => m.value === activeSession.permissionMode) || MODE_CYCLE[0];
  const effectiveActiveModel = activeSession.model || settings.defaultModel || '';
  const isProModelActive = /deepseek-v4-pro/i.test(effectiveActiveModel);
  const currentModelObj = isProModelActive ? MODEL_CYCLE[1] : MODEL_CYCLE[0];
  const hasDraftImageAttachment = attachments.some((a) => a.kind === 'image');
  const sessionHasHistoryImages = activeSession.messages.some((m) =>
    (m.attachments || []).some((a) => a.kind === 'image')
  );
  const isProTextOnlyWithImage =
    isProModelActive && (hasDraftImageAttachment || sessionHasHistoryImages);
  const concurrentSameCwdSession = (() => {
    if (!activeSession?.cwd) return null;
    for (const s of sessions) {
      if (s.id === activeSession.id || !runningSessions.has(s.id)) continue;
      if (pathsOverlap(s.cwd, activeSession.cwd, realPathMap)) {
        return s;
      }
    }
    return null;
  })();
  const contextCompactPct = Math.min(100, Math.round((sessionContextTokens / AUTO_COMPACT_WINDOW) * 100));
  const favWorkspaces = settings.favoriteWorkspaces || [];
  const favKeys = new Set(favWorkspaces.map((f) => normalizePathKey(f, realPathMap)));
  const recentWorkspaces = (settings.recentWorkspaces || []).filter(
    (p) => !favKeys.has(normalizePathKey(p, realPathMap))
  );
  const activeCwdKey = normalizePathKey(activeSession.cwd || '', realPathMap);
  const isCurrentCwdFav = Boolean(activeCwdKey && favKeys.has(activeCwdKey));
  const isCurrentCwdTrusted = (settings.trustedWorkspaces || []).some(
    (t) => normalizePathKey(t, realPathMap) === activeCwdKey
  );

  return (
    <div className="app-shell">
      {sidebarOpen && (
        <Sidebar
          sessions={sessions}
          activeSessionId={activeSession.id}
          runningSessions={runningSessions}
          queuedCounts={queuedCounts}
          theme={settings.theme}
          cliReady={binary.found}
          onNewSession={handleNewSession}
          onNewPrivateSession={handleNewPrivateSession}
          onSelectSession={handleSelectSession}
          onRenameSession={handleRenameSession}
          onTogglePinSession={handleTogglePinSession}
          onDeleteSession={handleDeleteSession}
          onToggleTheme={handleToggleTheme}
          onOpenSettings={handleOpenSettings}
          onCollapse={handleCollapseSidebar}
        />
      )}

      <div className="main-pane">
        {/* Draggable custom top bar with Windows native overlay safe area */}
        <header className="topbar">
          <div className="topbar-left">
            {!sidebarOpen && (
              <button
                type="button"
                className="icon-btn no-drag"
                onClick={() => setSidebarOpen(true)}
                title="展开侧边栏 (Ctrl+B)"
              >
                <PanelLeftOpen size={16} />
              </button>
            )}
            <span className="topbar-title" title={activeSession.title}>
              {activeSession.title}
            </span>

            <div className="workspace-group no-drag">
              <button
                type="button"
                className="workspace-pill"
                onClick={() => setWorkspaceMenuOpen((v) => !v)}
                title={`当前工作目录：${activeSession.cwd}\n点击切换或收藏。选择具体项目目录可审阅本轮文件变更，用户主目录不建立快照。`}
              >
                <FolderOpen size={13} className="workspace-pill-icon" />
                <span>{getFolderBaseName(activeSession.cwd)}</span>
                <ChevronDown size={11} className="workspace-caret" />
              </button>
              <button
                type="button"
                className="workspace-open-btn"
                onClick={() => window.desktopAPI.openFolderInExplorer(activeSession.cwd)}
                title={`在资源管理器中打开：${activeSession.cwd}`}
              >
                <ExternalLink size={12} />
              </button>

              {workspaceMenuOpen && (
                <div className="workspace-menu">
                  <div className="workspace-menu-section">
                    <div className="workspace-menu-label">当前工作目录</div>
                    <div className="workspace-menu-row is-current">
                      <span className="workspace-menu-path" title={activeSession.cwd}>
                        <strong>{getFolderBaseName(activeSession.cwd)}</strong>
                        <small>{activeSession.cwd}</small>
                      </span>
                      <button
                        type="button"
                        className={`workspace-star-btn ${isCurrentCwdFav ? 'is-fav' : ''}`}
                        title={isCurrentCwdFav ? '取消收藏此目录' : '收藏此工作目录'}
                        onClick={() => void handleToggleFavoriteWorkspace(activeSession.cwd)}
                      >
                        <Star size={12} fill={isCurrentCwdFav ? 'currentColor' : 'none'} />
                      </button>
                    </div>
                    <button
                      type="button"
                      className={`workspace-trust-toggle ${isCurrentCwdTrusted ? 'is-trusted' : ''}`}
                      onClick={() => void handleToggleTrustWorkspace(activeSession.cwd)}
                      title={
                        isCurrentCwdTrusted
                          ? '当前目录已信任：允许加载项目级 .claude/settings.json 与 .mcp.json（点击撤销信任）'
                          : '受限安全模式：默认仅加载你的用户级配置，隔离陌生仓库中的 Hook 与 MCP（点击信任此工作区）'
                      }
                    >
                      {isCurrentCwdTrusted ? <ShieldCheck size={12.5} /> : <ShieldAlert size={12.5} />}
                      <span>
                        {isCurrentCwdTrusted
                          ? '已信任工作区（允许项目级配置）'
                          : '受限模式（隔离陌生项目 Hook/MCP · 点击信任）'}
                      </span>
                    </button>
                  </div>

                  {favWorkspaces.length > 0 && (
                    <div className="workspace-menu-section">
                      <div className="workspace-menu-label">收藏目录</div>
                      {favWorkspaces.map((dir) => (
                        <div key={`fav-${dir}`} className="workspace-menu-row">
                          <button
                            type="button"
                            className="workspace-menu-pick"
                            title={dir}
                            onClick={() => void applyWorkspaceFolder(dir)}
                          >
                            <strong>{getFolderBaseName(dir)}</strong>
                            <small>{dir}</small>
                          </button>
                          <button
                            type="button"
                            className="workspace-star-btn is-fav"
                            title="取消收藏"
                            onClick={() => void handleToggleFavoriteWorkspace(dir)}
                          >
                            <Star size={12} fill="currentColor" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {recentWorkspaces.length > 0 && (
                    <div className="workspace-menu-section">
                      <div className="workspace-menu-label">最近使用</div>
                      {recentWorkspaces.slice(0, 6).map((dir) => (
                        <div key={`rec-${dir}`} className="workspace-menu-row">
                          <button
                            type="button"
                            className="workspace-menu-pick"
                            title={dir}
                            onClick={() => void applyWorkspaceFolder(dir)}
                          >
                            <strong>{getFolderBaseName(dir)}</strong>
                            <small>{dir}</small>
                          </button>
                          <button
                            type="button"
                            className="workspace-star-btn"
                            title="加入收藏"
                            onClick={() => void handleToggleFavoriteWorkspace(dir)}
                          >
                            <Star size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="workspace-menu-footer">
                    <button
                      type="button"
                      className="workspace-menu-action"
                      onClick={() => void handlePickWorkspace()}
                    >
                      <FolderPlus size={13} />
                      <span>选择其他文件夹…</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="topbar-right no-drag">
            {sessionContextTokens > 0 && (
              <button
                type="button"
                className={`context-token-pill ${sessionContextTokens >= 300_000 ? 'is-high' : ''}`}
                onClick={() => void handleSend('/compact')}
                disabled={isCurrentRunning}
                title={`当前单轮上下文占用约 ${sessionContextTokens.toLocaleString()} tokens（约占 384k 自动压缩线的 ${contextCompactPct}% · 模型物理上限 1M）\n点击手动执行 /compact 压缩上下文`}
              >
                <Layers size={12} />
                <span>{formatContextUsage(sessionContextTokens)}</span>
              </button>
            )}
            {activeSession.messages.length > 0 && (
              <>
                <button
                  type="button"
                  className={`icon-btn ${findOpen ? 'is-pinned-top' : ''}`}
                  onClick={() => {
                    setFindOpen((v) => !v);
                    setTimeout(() => findInputRef.current?.focus(), 20);
                  }}
                  title="在当前对话中搜索 (Ctrl+F)"
                >
                  <Search size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={handleExportSession}
                  title="导出当前对话为 Markdown"
                >
                  <Download size={15} />
                </button>
              </>
            )}
            <button
              type="button"
              className={`icon-btn ${alwaysOnTop ? 'is-pinned-top' : ''}`}
              onClick={handleToggleAlwaysOnTop}
              title={alwaysOnTop ? '取消窗口置顶' : '将窗口置顶悬浮'}
            >
              <Pin size={15} />
            </button>
          </div>
        </header>

        {findOpen && (
          <div className="chat-find-bar">
            <Search size={13} className="chat-find-icon" />
            <input
              ref={findInputRef}
              type="text"
              className="chat-find-input"
              placeholder="搜索当前对话消息…"
              value={findQuery}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && findMatchMsgIds.length > 0) {
                  e.preventDefault();
                  setFindIndex((i) =>
                    e.shiftKey
                      ? (i - 1 + findMatchMsgIds.length) % findMatchMsgIds.length
                      : (i + 1) % findMatchMsgIds.length
                  );
                } else if (e.key === 'Escape') {
                  setFindOpen(false);
                  setFindQuery('');
                }
              }}
            />
            {findQuery.trim() && (
              <span className="chat-find-count">
                {findMatchMsgIds.length > 0
                  ? `${(findIndex % findMatchMsgIds.length) + 1} / ${findMatchMsgIds.length}`
                  : '0 / 0'}
              </span>
            )}
            <button
              type="button"
              className="icon-btn"
              disabled={findMatchMsgIds.length === 0}
              onClick={() =>
                setFindIndex((i) => (i - 1 + findMatchMsgIds.length) % findMatchMsgIds.length)
              }
              title="上一条匹配 (Shift+Enter)"
            >
              <ChevronUp size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={findMatchMsgIds.length === 0}
              onClick={() => setFindIndex((i) => (i + 1) % findMatchMsgIds.length)}
              title="下一条匹配 (Enter)"
            >
              <ChevronDown size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                setFindOpen(false);
                setFindQuery('');
              }}
              title="关闭搜索 (Esc)"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Conversation Canvas */}
        <div className="chat-stage">
          <main className="chat-scroll" ref={scrollRef} onScroll={handleScroll}>
            <div
              ref={chatContainerRef}
              className={`chat-container ${activeSession.messages.length === 0 ? 'is-empty' : ''}`}
            >
              {activeSession.messages.length === 0 ? (
                <div className="empty-state">
                  <div className="empty-badge">
                    <BrandLogo size={60} radius={15} />
                  </div>
                  <h1>今天想一起完成什么？</h1>
                  <p className="empty-subtitle">
                    集代码工程、屏幕识图、文档解析与 Word / Excel / PDF 原生导出于一体的桌面全能 Agent。
                  </p>

                  {!binary.found && (
                    <button
                      type="button"
                      className="warning-banner clickable"
                      onClick={handleOpenSettings}
                    >
                      <AlertCircle size={15} />
                      <span>未检测到本地 Claude Code，点击此处打开「设置」指定 claude.exe 路径。</span>
                    </button>
                  )}

                  <div className="quick-grid">
                    {QUICK_PROMPTS.map((item) => {
                      const Icon = item.icon;
                      return (
                        <button
                          key={item.label}
                          type="button"
                          className="quick-card"
                          onClick={() => {
                            if (item.prompt === '__ACTION_REGION_SNIP__') {
                              void handleCaptureScreen();
                            } else {
                              void handleSend(item.prompt);
                            }
                          }}
                        >
                          <div className="quick-card-head">
                            <span className="quick-card-icon">
                              <Icon size={15} />
                            </span>
                            <span className="quick-card-title">{item.label}</span>
                          </div>
                          <span className="quick-card-desc">{item.desc}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="message-list">
                  {activeSession.messages.map((msg, index) => {
                    const isEditingThis = editingMsgId === msg.id;
                    return (
                      <MessageItem
                        key={msg.id}
                        msg={msg}
                        sessionCwd={messageWorkspace(activeSession, msg, index)}
                        isCurrentRunning={isCurrentRunning}
                        isFindMatch={findMatchMsgIdSet.has(msg.id)}
                        isFindCurrent={currentFindMsgId === msg.id}
                        isEditingThis={isEditingThis}
                        editingText={isEditingThis ? editingMsgText : ''}
                        isCopied={copiedMsgId === msg.id}
                        isDocxExported={exportedTag === `${msg.id}-docx`}
                        isPdfExported={exportedTag === `${msg.id}-pdf`}
                        onStartEdit={handleStartEditUserMessage}
                        onChangeEditText={setEditingMsgText}
                        onCancelEdit={handleCancelEditUserMessage}
                        onCommitEdit={handleCommitEditUserMessage}
                        onOpenLightbox={openImageLightbox}
                        onCopyReply={handleCopyReply}
                        onExportReply={handleExportReply}
                        onRetryAssistant={handleRetryAssistantMessage}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          </main>

          {showScrollBottom && (
            <button
              type="button"
              className="scroll-bottom-btn"
              onClick={scrollToBottom}
              title="回到底部"
            >
              <ArrowDown size={15} />
            </button>
          )}
        </div>

        {/* Antigravity-style Floating Composer */}
        <footer className="composer-wrap">
          <div className="composer-card">
            {activeQueue.length > 0 && (
              <div className="queue-panel">
                <div className="queue-panel-head">
                  <span className="queue-head-title">
                    <Clock size={12} />
                    <span>待发送队列 ({activeQueue.length})</span>
                  </span>
                  <span className="queue-head-hint">
                    {queueStateBySession[activeSession.id] === 'emergency_stopped'
                      ? '已因紧急停止冻结，需点击「继续发送」手动恢复'
                      : queueStateBySession[activeSession.id] === 'failed'
                      ? '前序任务失败已自动冻结，需点击「继续发送」手动恢复'
                      : queueStateBySession[activeSession.id] === 'paused'
                      ? '队列已暂停，点击「继续发送」恢复'
                      : isCurrentRunning
                      ? '当前回复完成后自动按顺序发送'
                      : '已暂停，可一键继续发送'}
                  </span>
                  <div className="queue-head-actions">
                    {!isCurrentRunning && (
                      <button
                        type="button"
                        className="queue-head-btn is-primary"
                        onClick={() => handleResumeQueue(activeSession.id)}
                        title="立即开始发送队列中的下一条"
                      >
                        <Play size={11} fill="currentColor" />
                        <span>继续发送</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="queue-head-btn"
                      onClick={() => handleClearQueue(activeSession.id)}
                      title="清空全部排队消息"
                    >
                      清空
                    </button>
                  </div>
                </div>
                <div className="queue-list">
                  {activeQueue.map((item, idx) => {
                    const attCount = item.attachments?.length || 0;
                    const preview =
                      item.text ||
                      (attCount > 0 ? `[附件: ${item.attachments![0].name}${attCount > 1 ? ` 等 ${attCount} 项` : ''}]` : '');
                    const itemModeLabel =
                      MODE_CYCLE.find((m) => m.value === item.permissionMode)?.label ||
                      (item.permissionMode === 'acceptEdits' ? '自动编辑' : item.permissionMode || '');
                    const itemDirName = item.cwd ? getFolderBaseName(item.cwd) : '';
                    const editInOtherFolder = !!item.cwd &&
                      normalizePathKey(item.cwd, realPathMap) !== normalizePathKey(activeSession.cwd, realPathMap);
                    return (
                      <div key={item.id} className={`queue-item ${item.preempt ? 'is-preempt' : ''}`}>
                        <span className="queue-index">{idx + 1}</span>
                        {item.preempt && <span className="queue-preempt-tag">待插队</span>}
                        <span className="queue-text" title={item.text || preview}>
                          {preview}
                        </span>
                        {(itemDirName || itemModeLabel) && (
                          <span
                            className="queue-meta-tag"
                            title={`执行目录：${item.cwd || activeSession.cwd}\n有效权限：${itemModeLabel || '默认'}`}
                          >
                            <span>
                              {[itemDirName, itemModeLabel].filter(Boolean).join(' · ')}
                            </span>
                          </span>
                        )}
                        {attCount > 0 && (
                          <span className="queue-meta-tag" title={`包含 ${attCount} 个附件`}>
                            <Paperclip size={10} />
                            <span>{attCount}</span>
                          </span>
                        )}
                        {item.quote && (
                          <span className="queue-meta-tag" title="包含引用内容">
                            <Quote size={10} />
                          </span>
                        )}
                        <div className="queue-item-actions">
                          <button
                            type="button"
                            className="queue-act-btn"
                            onClick={() => handleEditQueuedItem(activeSession.id, item)}
                            disabled={editInOtherFolder}
                            title={editInOtherFolder ? `切回 ${item.cwd} 后可撤回编辑` : '撤回到输入框编辑'}
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            className="queue-act-btn is-accent"
                            onClick={() => handleSendQueuedNow(activeSession.id, item)}
                            title={
                              isCurrentRunning
                                ? '停止当前输出并立即插队发送此条'
                                : '立即发送此条'
                            }
                          >
                            <CornerUpRight size={12} />
                          </button>
                          <button
                            type="button"
                            className="queue-act-btn is-danger"
                            onClick={() => handleRemoveQueuedItem(activeSession.id, item.id)}
                            title="从队列移除"
                          >
                            <X size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {showSlashPalette && (
              <div className="slash-palette">
                <div className="slash-palette-head">快捷 Agent 指令（↑↓ 选择 · Enter 执行 · Esc 关闭面板）</div>
                <div className="slash-palette-list" ref={slashListRef}>
                  {matchingSlashCommands.map((item, idx) => (
                    <button
                      key={item.cmd}
                      type="button"
                      className={`slash-item ${idx === slashIndex ? 'is-selected' : ''}`}
                      onMouseEnter={() => setSlashIndex(idx)}
                      onClick={() => void executeSlashCommand(item)}
                    >
                      <span className="slash-cmd">{item.cmd}</span>
                      <span className="slash-title">
                        {item.title}
                        {item.isCustom && <span className="cmd-custom-badge">自定义</span>}
                      </span>
                      <span className="slash-desc">{item.desc}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {quoteText && (
              <div className="composer-quote">
                <span className="composer-quote-icon">
                  <CornerDownRight size={14} />
                </span>
                <div className="composer-quote-text" title={quoteText}>
                  {quoteText}
                </div>
                <button
                  type="button"
                  className="composer-quote-close"
                  title="取消引用"
                  onClick={() => setQuoteText('')}
                >
                  <X size={13} />
                </button>
              </div>
            )}

            {activeSession.ephemeral && (
              <div className="composer-private-banner">
                <EyeOff size={13} />
                <span>
                  私密临时会话 · 不落盘本地历史与 CLI 记录（对话内容仍会发往 DeepSeek 接口）
                </span>
              </div>
            )}

            {concurrentSameCwdSession && (
              <div className="composer-concurrency-warn">
                <AlertCircle size={13} />
                <span>
                  提示：另一正在运行的会话「{concurrentSameCwdSession.title}」也在操作重叠目录「
                  {getFolderBaseName(concurrentSameCwdSession.cwd)}」，并发改文件可能互相覆盖
                </span>
              </div>
            )}

            {isProTextOnlyWithImage && (
              <div className="composer-vision-warn">
                <AlertCircle size={13} />
                <span>
                  {hasDraftImageAttachment
                    ? '当前 Pro (deepseek-v4-pro) 为纯文本模型，无法直接识别图片'
                    : '本会话历史包含图片，切到纯文本 Pro 会让历史图片不可见并失效缓存'}
                </span>
                <button
                  type="button"
                  className="composer-vision-switch-btn"
                  onClick={() =>
                    updateSessions((prev) =>
                      prev.map((s) =>
                        s.id === activeSession.id ? { ...s, model: 'deepseek-flash[1m]' } : s
                      )
                    )
                  }
                >
                  切到 Flash 看图
                </button>
              </div>
            )}

            {attachments.length > 0 && (
              <div className="composer-attachments">
                {attachments.map((att) =>
                  att.kind === 'image' && att.thumbnailDataUrl ? (
                    <div
                      key={att.id}
                      className="attach-thumb is-previewable"
                      title={`点击放大预览：${att.name}`}
                      onClick={() => openImageLightbox(att)}
                    >
                      <img src={att.thumbnailDataUrl} alt={att.name} />
                      <button
                        type="button"
                        className="attach-remove-btn"
                        title="移除"
                        onClick={(e) => {
                          e.stopPropagation();
                          setAttachments((prev) => prev.filter((item) => item.id !== att.id));
                        }}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ) : (
                    <div key={att.id} className="attach-chip" title={att.path}>
                      <span className="attach-chip-icon">
                        {att.kind === 'folder' ? (
                          <Folder size={14} />
                        ) : att.kind === 'image' ? (
                          <ImageIcon size={14} />
                        ) : (
                          <File size={14} />
                        )}
                      </span>
                      <span className="attach-chip-name">{att.name}</span>
                      {att.size ? (
                        <span className="attach-chip-size">{formatBytes(att.size)}</span>
                      ) : null}
                      <button
                        type="button"
                        className="attach-chip-remove"
                        title="移除"
                        onClick={() =>
                          setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                        }
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )
                )}
              </div>
            )}

            <textarea
              ref={textareaRef}
              rows={1}
              className="composer-input"
              placeholder={
                isCurrentRunning
                  ? '正在生成回复… 可继续输入并按 Enter 加入排队，完成后自动发送'
                  : '输入任务，或输入 / 呼出截屏、Word/Excel 导出、规划与审查指令…'
              }
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onPaste={handlePaste}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={(e) => {
                if (showSlashPalette && !isComposingRef.current) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSlashIndex((i) => (i + 1) % matchingSlashCommands.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSlashIndex(
                      (i) => (i - 1 + matchingSlashCommands.length) % matchingSlashCommands.length
                    );
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setSlashMenuOpen(false);
                    setDismissedSlashInput(input);
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    const picked = matchingSlashCommands[slashIndex] || matchingSlashCommands[0];
                    if (picked) {
                      void executeSlashCommand(picked);
                    }
                    return;
                  }
                }

                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !isComposingRef.current &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />

            <div className="composer-toolbar">
              <div className="composer-controls">
                <button
                  type="button"
                  className="attach-trigger-btn"
                  onClick={handlePickFiles}
                  title="添加本地文件或图片（支持拖拽文件与 Ctrl+V 粘贴截图）"
                >
                  <Paperclip size={15} />
                </button>

                <button
                  type="button"
                  className="attach-trigger-btn"
                  onClick={() => void handleCaptureScreen()}
                  disabled={capturingScreen}
                  title="区域截屏（自动隐藏窗口，拖拽长方形框选截屏范围）"
                >
                  {capturingScreen ? <Loader2 size={14} className="spin" /> : <Scissors size={15} />}
                </button>

                <button
                  type="button"
                  className={`attach-trigger-btn slash-trigger-btn ${slashMenuOpen ? 'is-active' : ''}`}
                  onClick={() => {
                    setDismissedSlashInput(null);
                    setSlashMenuOpen((v) => !v);
                  }}
                  title="打开 / 快捷指令面板"
                >
                  <span className="slash-glyph">/</span>
                </button>

                <span className="toolbar-divider" />

                <button
                  type="button"
                  className={`mode-pill ${
                    !isCurrentCwdTrusted && activeSession.permissionMode === 'bypassPermissions'
                      ? 'mode-edits'
                      : currentModeObj.badgeClass
                  }`}
                  onClick={handleCyclePermissionMode}
                  title={
                    !isCurrentCwdTrusted && activeSession.permissionMode === 'bypassPermissions'
                      ? '当前目录未信任：为防止陌生目录越权，全自动模式已由主进程自动降级为「自动编辑 (acceptEdits)」。请先在顶栏工作区菜单点击「信任此工作区」后再开启全自动。'
                      : currentModeObj.tip
                  }
                >
                  <ShieldCheck size={12} />
                  <span>
                    {!isCurrentCwdTrusted && activeSession.permissionMode === 'bypassPermissions'
                      ? '自动编辑 (未信任)'
                      : currentModeObj.label}
                  </span>
                </button>

                <button
                  type="button"
                  className={`effort-pill ${activeSession.model ? 'has-effort' : ''}`}
                  onClick={handleCycleModel}
                  title={currentModelObj.tip}
                >
                  <Cpu size={11.5} />
                  <span>{currentModelObj.label}</span>
                </button>

                {activeSession.claudeSessionId && (
                  <span
                    className="session-linked-tag"
                    title={`已绑定 Claude 会话上下文：${activeSession.claudeSessionId}`}
                  >
                    <TerminalSquare size={12} />
                    <span>上下文已衔接</span>
                  </span>
                )}
              </div>

              <div className="composer-actions">
                {isCurrentRunning && (
                  <button
                    type="button"
                    className="stop-btn"
                    onClick={handleAbort}
                    title="停止当前执行（已排队消息将保留）"
                  >
                    <Square size={12} fill="currentColor" />
                    <span>停止</span>
                  </button>
                )}
                <button
                  type="button"
                  className={`send-btn ${isCurrentRunning ? 'is-queue-mode' : ''}`}
                  onClick={() => void handleSend()}
                  disabled={!input.trim() && attachments.length === 0}
                  title={
                    isCurrentRunning
                      ? '加入待发送队列 (Enter)，当前回答完成后自动发送'
                      : '发送 (Enter)'
                  }
                >
                  <ArrowUp size={15} />
                  {isCurrentRunning && <span className="send-btn-label">排队</span>}
                </button>
              </div>
            </div>
          </div>
        </footer>

        {selectionPopover && (
          <button
            type="button"
            className={`quote-popover-btn placement-${selectionPopover.placement}`}
            style={{ left: selectionPopover.x, top: selectionPopover.y }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleApplySelectionQuote}
          >
            <Quote size={13} />
            <span>引用</span>
          </button>
        )}

        {isDraggingFiles && (
          <div className="drop-overlay" aria-hidden="true">
            <div className="drop-overlay-card">
              <div className="drop-overlay-icon">
                <Upload size={22} />
              </div>
              <div className="drop-overlay-title">松开鼠标以添加文件或图片</div>
              <div className="drop-overlay-desc">
                支持多选拖拽图片、代码、PDF / Word / Excel / PPT 或文件夹
              </div>
            </div>
          </div>
        )}
      </div>

      {saveErrorNotice && (
        <div className="save-error-toast" role="alert">
          <AlertCircle size={14} />
          <span>{saveErrorNotice}</span>
          <button type="button" onClick={() => setSaveErrorNotice('')} title="关闭提示">
            <X size={13} />
          </button>
        </div>
      )}

      {lightbox && (
        <div
          className="image-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={() => setLightbox(null)}
        >
          <div className="image-lightbox-toolbar" onClick={(e) => e.stopPropagation()}>
            <span className="image-lightbox-title" title={lightbox.path}>
              {lightbox.name}
            </span>
            <div className="image-lightbox-actions">
              <button
                type="button"
                className="lightbox-btn"
                onClick={() => window.desktopAPI.openPath(lightbox.path)}
                title="用系统默认看图工具打开"
              >
                <ExternalLink size={13} />
                <span>系统打开</span>
              </button>
              <button
                type="button"
                className="lightbox-btn"
                onClick={() => window.desktopAPI.showItemInFolder(lightbox.path)}
                title="在资源管理器中定位"
              >
                <FolderOpen size={13} />
                <span>定位</span>
              </button>
              <button
                type="button"
                className="lightbox-btn is-close"
                onClick={() => setLightbox(null)}
                title="关闭预览 (Esc)"
              >
                <X size={14} />
              </button>
            </div>
          </div>
          <div className="image-lightbox-stage" onClick={() => setLightbox(null)}>
            <img
              src={lightbox.src}
              alt={lightbox.name}
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        </div>
      )}

      {settingsOpen && (
        <SettingsModal
          settings={settings}
          binary={binary}
          extraReferencedPaths={extraReferencedPaths}
          onSave={handleSaveSettings}
          onRedetect={handleRedetectBinary}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}

export default App;
