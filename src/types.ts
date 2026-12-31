export type PermissionMode =
  | ''
  | 'acceptEdits'
  | 'auto'
  | 'plan'
  | 'bypassPermissions'
  | 'dontAsk'
  | 'manual';

export type EffortLevel = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface CustomSlashCommand {
  id: string;
  cmd: string;
  title: string;
  desc: string;
  prompt: string;
  autoSend?: boolean;
}

export interface StorageStats {
  sessionCount: number;
  sessionsBytes: number;
  pastedCount: number;
  pastedBytes: number;
  orphanPastedCount: number;
  orphanPastedBytes: number;
  tempCapturesCount: number;
  tempCapturesBytes: number;
}

export interface RestoreStorage {
  cleanupToken: string;
  backupBytes: number;
  backupCount: number;
  protectedCount: number;
  protectedBytes: number;
  managedCount: number;
  managedBytes: number;
  snapshotBytes: number;
  snapshotCount: number;
  maxBytes: number;
  maxFiles: number;
  retentionDays: number;
  directories: string[];
  incomplete: boolean;
}

export interface RestoreCleanup {
  removed: number;
  freedBytes: number;
  skipped: number;
  stats: RestoreStorage;
}

export interface AppSettings {
  claudePath: string;
  defaultPermissionMode: PermissionMode;
  defaultModel: string;
  defaultEffort: EffortLevel;
  theme: 'dark' | 'light';
  customSystemPrompt?: string;
  notifyOnComplete?: boolean;
  minimizeToTray?: boolean;
  enableGlobalShortcuts?: boolean;
  recentWorkspaces?: string[];
  favoriteWorkspaces?: string[];
  trustedWorkspaces?: string[];
  customSlashCommands?: CustomSlashCommand[];
}

export interface ThinkingBlock {
  key: string;
  type: 'thinking';
  text: string;
  done: boolean;
}

export interface TextBlock {
  key: string;
  type: 'text';
  text: string;
}

export interface ToolUseBlock {
  key: string;
  type: 'tool_use';
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  rawInputJson: string;
  status: 'running' | 'done' | 'error' | 'unconfirmed';
  result?: string;
  isError?: boolean;
}

export type AssistantBlock = ThinkingBlock | TextBlock | ToolUseBlock;

export interface MessageMeta {
  model?: string;
  costUsd?: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  contextTokens?: number;
  cacheReadTokens?: number;
  cacheHitRate?: number;
}

export interface AttachmentItem {
  id: string;
  name: string;
  path: string;
  kind: 'image' | 'file' | 'folder';
  size?: number;
  thumbnailDataUrl?: string;
}

export interface QueuedMessageItem {
  id: string;
  text: string;
  quote?: string;
  attachments?: AttachmentItem[];
  createdAt: number;
  cwd?: string;
  model?: string;
  permissionMode?: PermissionMode;
  preempt?: boolean;
  preemptForRunId?: string;
}

export interface TurnReviewSummary {
  id: string;
  added: number;
  modified: number;
  deleted: number;
  warning?: string;
}

export interface TurnFileChange {
  verified?: boolean;
  id: string;
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  state: 'ready' | 'restored' | 'conflict' | 'blocked';
  reason?: string;
  beforeBytes: number | null;
  afterBytes: number | null;
}

export interface TurnReviewDetail {
  privateMode?: boolean;
  backupTarget: string;
  backupDirs?: string[];
  root: string;
  files: TurnFileChange[];
  warnings: string[];
}

export interface TurnDiffLine {
  kind: 'add' | 'remove' | 'same' | 'gap';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface TurnDiff {
  lines: TurnDiffLine[];
  note?: string;
}

export interface TurnRestoreReport {
  warnings?: string[];
  backupDirs?: string[];
  restored: string[];
  failures: Array<{ path: string; reason: string }>;
}

export interface ChatMessage {
  turnReview?: TurnReviewSummary;
  id: string;
  role: 'user' | 'assistant';
  createdAt: number;
  executionCwd?: string;
  /** Original user turn to replace only after the CLI has started the new branch. */
  restartFromUserId?: string;
  text?: string;
  quote?: string;
  attachments?: AttachmentItem[];
  blocks?: AssistantBlock[];
  status?: 'streaming' | 'done' | 'error' | 'aborted';
  error?: string;
  resumeFailed?: boolean;
  stderr?: string;
  meta?: MessageMeta;
}

export interface Session {
  id: string;
  claudeSessionId?: string;
  claudeSessionCwd?: string;
  prevWorkspaceCwd?: string;
  recapStartIndex?: number;
  workspaceEpoch?: number;
  title: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  permissionMode: PermissionMode;
  model: string;
  effort: EffortLevel;
  messages: ChatMessage[];
  totalCostUsd: number;
  pinned?: boolean;
  ephemeral?: boolean;
  draftText?: string;
  draftQuote?: string;
  draftAttachments?: AttachmentItem[];
  lastCliTotalCostUsd?: number;
}

export interface ClaudeBinaryInfo {
  found: boolean;
  path: string;
  version: string;
  source: 'custom' | 'detected' | 'missing';
}

export interface SendMessageParams {
  sessionId: string;
  messageId: string;
  runId?: string;
  prompt: string;
  cwd: string;
  claudeSessionId?: string;
  permissionMode: PermissionMode;
  model: string;
  effort: EffortLevel;
  trustedWorkspace?: boolean;
  ephemeral?: boolean;
  customSystemPrompt?: string;
}

export interface SnapshotBlockInput {
  index: number;
  type: 'thinking' | 'text' | 'tool_use';
  text?: string;
  toolUseId?: string;
  name?: string;
  input?: Record<string, unknown>;
}

export type ClaudeStreamEvent = (
  | {
      sessionId: string;
      messageId: string;
      kind: 'init';
      claudeSessionId: string;
      model?: string;
      tools?: string[];
    }
  | {
      sessionId: string;
      messageId: string;
      kind: 'step_start';
      stepIndex: number;
      model?: string;
    }
  | {
      sessionId: string;
      messageId: string;
      kind: 'block_start';
      blockKey: string;
      blockType: 'thinking' | 'text' | 'tool_use';
      toolUseId?: string;
      toolName?: string;
    }
  | {
      sessionId: string;
      messageId: string;
      kind: 'block_delta';
      blockKey: string;
      deltaType: 'thinking_delta' | 'text_delta' | 'input_json_delta';
      text: string;
    }
  | {
      sessionId: string;
      messageId: string;
      kind: 'block_stop';
      blockKey: string;
    }
  | {
      sessionId: string;
      messageId: string;
      kind: 'assistant_snapshot';
      stepIndex: number;
      model?: string;
      blocks: SnapshotBlockInput[];
    }
  | {
      sessionId: string;
      messageId: string;
      kind: 'tool_result';
      toolUseId: string;
      content: string;
      isError: boolean;
    }
  | {
      sessionId: string;
      messageId: string;
      kind: 'stderr';
      text: string;
    }
  | {
      sessionId: string;
      messageId: string;
      kind: 'result';
      claudeSessionId?: string;
      isError: boolean;
      resultText?: string;
      costUsd?: number;
      durationMs?: number;
      inputTokens?: number;
      outputTokens?: number;
      contextTokens?: number;
      cacheReadTokens?: number;
      cacheHitRate?: number;
      resumeFailed?: boolean;
    }
  | {
      sessionId: string;
      messageId: string;
      kind: 'exit';
      turnReview?: TurnReviewSummary;
      code: number | null;
      aborted: boolean;
      turnSucceeded?: boolean;
      failureReason?: string;
    }
) & { runId?: string };

export type MainWindowAction =
  | { kind: 'attach_image'; item: AttachmentItem; targetSessionId?: string; isPrivate?: boolean }
  | { kind: 'new_session' }
  | { kind: 'emergency_stop_all' }
  | { kind: 'save_error'; message: string };

export interface DesktopAPI {
  getTurnReview: (id: string) => Promise<TurnReviewDetail>;
  getTurnDiff: (id: string, fileId: string) => Promise<TurnDiff>;
  restoreTurnFiles: (id: string, fileIds: string[], manualPath?: string) => Promise<TurnRestoreReport>;
  savePrivateTurnCopy: (id: string, fileId: string) => Promise<boolean>;
  getAppInfo: () => Promise<{
    defaultCwd: string;
    binary: ClaudeBinaryInfo;
    settings: AppSettings;
    sessions: Session[];
    alwaysOnTop: boolean;
  }>;
  detectBinary: (customPath?: string) => Promise<ClaudeBinaryInfo>;
  saveSettings: (settings: AppSettings) => Promise<AppSettings>;
  saveSessions: (sessions: Session[]) => Promise<void>;
  onFinalSnapshot: (read: () => Session[] | null) => () => void;
  pickFolder: (defaultPath?: string) => Promise<string | null>;
  pickFiles: () => Promise<string[]>;
  getPathForFile: (file: File) => string;
  inspectPaths: (filePaths: string[]) => Promise<AttachmentItem[]>;
  savePastedImage: (payload: {
    base64: string;
    mimeType: string;
    name?: string;
    ephemeralSessionId?: string;
  }) => Promise<AttachmentItem>;
  captureScreenAttachment: (
    hideWindow?: boolean,
    ephemeralSessionId?: string
  ) => Promise<AttachmentItem | null>;
  cleanupPrivateSessionMedia: (sessionId?: string) => Promise<void>;
  setActiveSessionContext: (ctx: { sessionId: string; ephemeral: boolean }) => void;
  readImageDataUrl: (imagePath: string) => Promise<string | null>;
  resolveRealPaths: (paths: string[]) => Promise<Record<string, string>>;
  openPath: (targetPath: string, baseCwd?: string) => Promise<void>;
  showItemInFolder: (targetPath: string, baseCwd?: string) => Promise<void>;
  openFolderInExplorer: (folderPath: string) => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  getAlwaysOnTop: () => Promise<boolean>;
  toggleAlwaysOnTop: () => Promise<boolean>;
  exportSessionMarkdown: (payload: {
    title: string;
    markdown: string;
  }) => Promise<{ ok: boolean; path?: string; error?: string }>;
  exportReplyDocx: (payload: {
    title: string;
    markdown: string;
  }) => Promise<{ ok: boolean; path?: string; error?: string }>;
  exportReplyPdf: (payload: {
    title: string;
    markdown: string;
  }) => Promise<{ ok: boolean; path?: string; error?: string }>;
  getStorageStats: () => Promise<StorageStats>;
  getRestoreStorage: () => Promise<RestoreStorage>;
  cleanupRestoreBackups: (token: string) => Promise<RestoreCleanup>;
  cleanupMediaCache: (extraReferencedPaths?: string[]) => Promise<{
    removedFiles: number;
    freedBytes: number;
    blockedReason?: string;
    stats: StorageStats;
  }>;
  sendMessage: (params: SendMessageParams) => Promise<{ ok: boolean; error?: string }>;
  abortSession: (sessionId: string) => Promise<void>;
  onClaudeEvent: (callback: (event: ClaudeStreamEvent) => void) => () => void;
  onMainAction: (callback: (action: MainWindowAction) => void) => () => void;
}

declare global {
  interface Window {
    desktopAPI: DesktopAPI;
  }
}
