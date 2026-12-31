import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import type { ClaudeStreamEvent, SnapshotBlockInput } from '../src/types';

const FILE_LIMIT = 4 * 1024 * 1024;
const INPUT_LIMIT = 8 * 1024 * 1024;
const MAX_CALLS = 512;
const windows = process.platform === 'win32';
const key = (name: string) => windows ? name.toLowerCase() : name;
const reserved = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[\d¹²³])(?:\s*\.|$)/i;

type Action = {
  file: string;
  old?: string;
  value: string;
  all: boolean;
  state: 'pending' | 'ok' | 'invalid';
};

function relativePath(root: string, raw: unknown): string | undefined {
  if (!root || typeof raw !== 'string' || !raw || raw.length > 32767 || /^[\\/]{2}/.test(raw)) return;
  if (!windows && raw.includes('\\')) return;
  const absolute = path.isAbsolute(raw);
  if (windows && absolute && !/^[a-z]:[\\/]/i.test(raw)) return;
  // Check the spelling before normalization. A '..' could cross a junction.
  const body = absolute ? raw.slice(path.parse(raw).root.length) : raw.replace(/^\.[\\/]/, '');
  if (body.split(/[\\/]/).some(part => !part || /[:*?"<>|\x00-\x1f]|[. ]$/.test(part) || reserved.test(part))) return;
  const relative = absolute ? path.relative(root, raw) : body;
  if (!relative || path.isAbsolute(relative) || /^\.\.(?:[\\/]|$)/.test(relative)) return;
  return relative.replace(/\\/g, '/');
}

function textInput(value: unknown): value is string {
  return typeof value === 'string' && value.length <= FILE_LIMIT && !value.includes('\0') &&
    Buffer.byteLength(value) <= FILE_LIMIT && Buffer.from(value).toString('utf8') === value;
}

function edit(text: string, old: string, value: string, all: boolean): string | undefined {
  const first = text.indexOf(old);
  if (first < 0 || (!all && text.indexOf(old, first + 1) >= 0)) return;
  const parts: string[] = [];
  let start = 0, size = text.length;
  for (let pos = first; pos >= 0; pos = text.indexOf(old, start)) {
    size += value.length - old.length;
    if (size > FILE_LIMIT || parts.length >= 32768) return;
    // Concatenation keeps $&, $1 and other replacement patterns literal.
    parts.push(text.slice(start, pos), value);
    start = pos + old.length;
  }
  parts.push(text.slice(start));
  return parts.join('');
}

// A single CLI run, never serialized. A path, a prompt or a successful shell
// command alone does not explain the exact bytes observed in the final scan.
export class TurnEvidence {
  private readonly root: string;
  private readonly calls = new Map<string, Action | null>();
  private readonly actions = new Map<string, Action[]>();
  private readonly blocked = new Set<string>();
  private remaining = INPUT_LIMIT;
  private seenCalls = 0;
  private disabled = false;
  private run?: { sessionId: string; messageId: string; runId?: string };

  constructor(root: string) {
    this.root = path.isAbsolute(root) ? path.resolve(root) : '';
  }

  private disable() {
    this.disabled = true;
    this.calls.clear();
    this.actions.clear();
    this.blocked.clear();
  }

  private register(block: SnapshotBlockInput) {
    const id = block.toolUseId;
    const native = block.name === 'Write' || block.name === 'Edit';
    const input = block.input;
    const file = native && relativePath(this.root, input?.file_path);
    if (++this.seenCalls > MAX_CALLS || !id || id.length > 512 || this.calls.size >= MAX_CALLS || (native && !file)) {
      this.disable();
      return;
    }
    if (file && (this.remaining -= Buffer.byteLength(file)) < 0) return this.disable();
    if (this.calls.has(id)) {
      const prior = this.calls.get(id);
      if (prior) prior.state = 'invalid';
      if (file) this.blocked.add(key(file));
      return;
    }
    this.calls.set(id, null);
    if (!file) return;
    const name = key(file);
    const old = block.name === 'Edit' ? input?.old_string : undefined;
    const value = block.name === 'Edit' ? input?.new_string : input?.content;
    const all = input?.replace_all;
    if (!textInput(value) || (block.name === 'Edit' &&
        (!textInput(old) || !old || old === value || (all !== undefined && typeof all !== 'boolean')))) {
      this.blocked.add(name);
      return;
    }
    this.remaining -= Buffer.byteLength(value) + (typeof old === 'string' ? Buffer.byteLength(old) : 0);
    if (this.remaining < 0) return this.disable();
    const chain = this.actions.get(name) || [];
    // Two concurrent writes to one file have no reliable replay order.
    if (chain.length >= 64 || chain.at(-1)?.state === 'pending') this.blocked.add(name);
    const action: Action = { file, old: typeof old === 'string' ? old : undefined, value, all: all === true, state: 'pending' };
    this.calls.set(id, action);
    chain.push(action);
    this.actions.set(name, chain);
  }

  observe(event: ClaudeStreamEvent): void {
    if (this.disabled || (event.kind !== 'assistant_snapshot' && event.kind !== 'tool_result')) return;
    const { sessionId, messageId, runId } = event;
    this.run ??= { sessionId, messageId, runId };
    if (this.run.sessionId !== sessionId || this.run.messageId !== messageId || this.run.runId !== runId) {
      return this.disable();
    }
    if (event.kind === 'assistant_snapshot') {
      for (const block of event.blocks) {
        if (block.type === 'tool_use') this.register(block);
        if (this.disabled) break;
      }
      return;
    }
    const id = event.toolUseId;
    const action = this.calls.get(id);
    if (action) {
      action.state = action.state === 'pending' && event.isError === false ? 'ok' : 'invalid';
    } else if (!this.calls.has(id)) {
      if (!id || id.length > 512 || this.calls.size >= MAX_CALLS) return this.disable();
      this.calls.set(id, null); // An out-of-order receipt cannot acknowledge a later call.
    }
  }

  verified(relative: string, before: Buffer | null, after: Buffer | null): boolean {
    if (this.disabled || !after || after.length > FILE_LIMIT || !isUtf8(after) || after.includes(0)) return false;
    if (before && (before.length > FILE_LIMIT || !isUtf8(before) || before.includes(0) || before.equals(after))) return false;
    const file = relativePath(this.root, relative);
    if (!file || path.isAbsolute(relative) || this.blocked.has(key(file))) return false;
    const chain = this.actions.get(key(file));
    if (!chain?.length) return false;
    let text = before?.toString('utf8') ?? null;
    let budget = 32 * 1024 * 1024;
    for (const action of chain) {
      if (action.file !== file || action.state !== 'ok') return false;
      if (action.old === undefined) text = action.value;
      else {
        if (text === null) return false;
        const updated = edit(text, action.old, action.value, action.all);
        if (updated === undefined) return false;
        text = updated;
      }
      const bytes = Buffer.byteLength(text);
      if (bytes > FILE_LIMIT || (budget -= bytes) < 0) return false;
    }
    return text !== null && Buffer.from(text).equals(after);
  }
}
