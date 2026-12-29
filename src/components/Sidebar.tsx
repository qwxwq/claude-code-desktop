import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  EyeOff,
  Loader2,
  MessageSquare,
  Moon,
  PanelLeftClose,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import type { Session } from '../types';
import { BrandLogo } from './BrandLogo';

interface SidebarProps {
  sessions: Session[];
  activeSessionId: string;
  runningSessions: Set<string>;
  queuedCounts?: Record<string, number>;
  theme: 'dark' | 'light';
  cliReady: boolean;
  onNewSession: () => void;
  onNewPrivateSession: () => void;
  onSelectSession: (id: string) => void;
  onRenameSession: (id: string, title: string) => void;
  onTogglePinSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onCollapse: () => void;
}

function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function sessionMatchesQuery(session: Session, q: string): boolean {
  if (session.title.toLowerCase().includes(q)) return true;
  if (session.draftText && session.draftText.toLowerCase().includes(q)) return true;
  if (session.draftQuote && session.draftQuote.toLowerCase().includes(q)) return true;
  if (session.cwd && session.cwd.toLowerCase().includes(q)) return true;
  for (const att of session.draftAttachments || []) {
    if (att.name.toLowerCase().includes(q) || att.path.toLowerCase().includes(q)) return true;
  }
  for (const m of session.messages || []) {
    if (m.text && m.text.toLowerCase().includes(q)) return true;
    if (m.quote && m.quote.toLowerCase().includes(q)) return true;
    if (m.error && m.error.toLowerCase().includes(q)) return true;
    for (const att of m.attachments || []) {
      if (att.name.toLowerCase().includes(q) || att.path.toLowerCase().includes(q)) return true;
    }
    for (const b of m.blocks || []) {
      if ((b.type === 'text' || b.type === 'thinking') && b.text.toLowerCase().includes(q)) {
        return true;
      }
      if (b.type === 'tool_use') {
        if (b.name.toLowerCase().includes(q)) return true;
        if (b.result && b.result.toLowerCase().includes(q)) return true;
        if (b.rawInputJson && b.rawInputJson.toLowerCase().includes(q)) return true;
      }
    }
  }
  return false;
}

function getDisplaySessionTitle(session: Session): { label: string; isDraft: boolean } {
  const hasMessages = (session.messages || []).length > 0;
  const draft = (session.draftText || '').trim();
  const hasDraftAtts = (session.draftAttachments || []).length > 0;
  if (!hasMessages && (draft || hasDraftAtts)) {
    const preview =
      draft || (session.draftAttachments?.[0]?.name ? `附件: ${session.draftAttachments[0].name}` : '未发送草稿');
    const clean = preview.replace(/\s+/g, ' ');
    return {
      label: session.title !== '新会话' ? session.title : clean.slice(0, 22) + (clean.length > 22 ? '…' : ''),
      isDraft: true,
    };
  }
  return { label: session.title, isDraft: false };
}

export const Sidebar: React.FC<SidebarProps> = React.memo(({
  sessions,
  activeSessionId,
  runningSessions,
  queuedCounts,
  theme,
  cliReady,
  onNewSession,
  onNewPrivateSession,
  onSelectSession,
  onRenameSession,
  onTogglePinSession,
  onDeleteSession,
  onToggleTheme,
  onOpenSettings,
  onCollapse,
}) => {
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editingId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [editingId]);

  const startRename = (session: Session) => {
    setEditingId(session.id);
    setDraftTitle(session.title);
  };

  const commitRename = () => {
    if (!editingId) return;
    const trimmed = draftTitle.trim();
    if (trimmed) {
      onRenameSession(editingId, trimmed);
    }
    setEditingId(null);
  };

  const cancelRename = () => {
    setEditingId(null);
    setDraftTitle('');
  };

  const orderedFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = q ? sessions.filter((s) => sessionMatchesQuery(s, q)) : sessions;
    return [...base].sort((a, b) => {
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return b.updatedAt - a.updatedAt;
    });
  }, [sessions, query]);

  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <div className="brand-row">
          <div className="brand-mark">
            <BrandLogo size={24} radius={7} />
          </div>
          <span className="brand-name">Claude Code</span>
          <span
            className={`cli-dot ${cliReady ? 'is-ok' : 'is-err'}`}
            title={cliReady ? '本地 Claude Code CLI 已连接' : '未检测到本地 Claude Code CLI'}
          />
          <button
            type="button"
            className="icon-btn subtle"
            onClick={onCollapse}
            title="收起侧边栏 (Ctrl+B)"
          >
            <PanelLeftClose size={16} />
          </button>
        </div>

        <div className="new-chat-row">
          <button type="button" className="new-chat-btn" onClick={onNewSession} title="新建会话 (Ctrl+N)">
            <Plus size={16} className="new-chat-plus" />
            <span>新建会话</span>
          </button>
          <button
            type="button"
            className="new-private-btn"
            onClick={onNewPrivateSession}
            title="新建私密临时会话（不落盘本地历史、不保存 CLI 记录）"
          >
            <EyeOff size={15} />
          </button>
        </div>

        {sessions.length >= 2 && (
          <div className="sidebar-search">
            <Search size={13} />
            <input
              type="text"
              placeholder="搜索会话标题或内容…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="search-clear-btn"
                onClick={() => setQuery('')}
                title="清空搜索"
              >
                <X size={12} />
              </button>
            )}
          </div>
        )}
      </div>

      <div className="sidebar-list">
        {orderedFiltered.length === 0 ? (
          <div className="sidebar-empty">暂无匹配的会话</div>
        ) : (
          orderedFiltered.map((session) => {
            const isActive = session.id === activeSessionId;
            const isRunning = runningSessions.has(session.id);
            const queuedCount = queuedCounts?.[session.id] || 0;
            const isEditing = editingId === session.id;
            return (
              <div
                key={session.id}
                role="button"
                tabIndex={isEditing ? -1 : 0}
                className={`session-item ${isActive ? 'active' : ''} ${isEditing ? 'is-editing' : ''} ${
                  session.pinned ? 'is-pinned' : ''
                }`}
                onClick={() => {
                  if (!isEditing) onSelectSession(session.id);
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  startRename(session);
                }}
                onKeyDown={(e) => {
                  if (isEditing || e.target !== e.currentTarget) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectSession(session.id);
                  } else if (e.key === 'F2') {
                    e.preventDefault();
                    startRename(session);
                  }
                }}
              >
                {isRunning ? (
                  <Loader2 size={14} className="spin text-accent" />
                ) : session.ephemeral ? (
                  <EyeOff size={13} className="session-icon private-icon" />
                ) : session.pinned ? (
                  <Pin size={13} className="session-icon pinned-icon" />
                ) : (
                  <MessageSquare size={14} className="session-icon" />
                )}

                {isEditing ? (
                  <input
                    ref={renameInputRef}
                    type="text"
                    className="session-rename-input"
                    value={draftTitle}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    onBlur={commitRename}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        commitRename();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelRename();
                      }
                    }}
                  />
                ) : (
                  <>
                    {(() => {
                      const disp = getDisplaySessionTitle(session);
                      return (
                        <span className="session-title" title={`${disp.label}（双击可重命名）`}>
                          {disp.isDraft && <span className="session-draft-tag">草稿</span>}
                          {disp.label}
                        </span>
                      );
                    })()}
                    {queuedCount > 0 && (
                      <span className="session-queue-badge" title={`待发送队列中有 ${queuedCount} 条消息`}>
                        +{queuedCount}
                      </span>
                    )}
                    <span className="session-time">
                      {formatRelativeTime(session.updatedAt)}
                    </span>
                    <div className="session-actions">
                      <button
                        type="button"
                        className="session-act-btn"
                        title="重命名会话 (双击或 F2)"
                        onClick={(e) => {
                          e.stopPropagation();
                          startRename(session);
                        }}
                      >
                        <Pencil size={11.5} />
                      </button>
                      <button
                        type="button"
                        className={`session-act-btn ${session.pinned ? 'is-active' : ''}`}
                        title={session.pinned ? '取消置顶' : '置顶会话'}
                        onClick={(e) => {
                          e.stopPropagation();
                          onTogglePinSession(session.id);
                        }}
                      >
                        <Pin size={12} />
                      </button>
                      <button
                        type="button"
                        className="session-act-btn danger"
                        title="删除会话"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteSession(session.id);
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className="sidebar-footer">
        <button
          type="button"
          className="theme-toggle-btn"
          onClick={onToggleTheme}
          title={theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
        >
          {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          <span>{theme === 'dark' ? '浅色' : '深色'}</span>
        </button>

        <button
          type="button"
          className="settings-trigger-btn"
          onClick={onOpenSettings}
          title="Agent 设置 (Ctrl+,)"
        >
          <Settings size={14} />
          <span>设置</span>
        </button>
      </div>
    </aside>
  );
});

Sidebar.displayName = 'Sidebar';
