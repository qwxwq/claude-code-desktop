import type {
  AssistantBlock,
  ChatMessage,
  ClaudeStreamEvent,
  Session,
  ToolUseBlock,
} from '../types';

function tryParseJson(raw: string, isFinal = false): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('{') || !trimmed.endsWith('}')) return {};
  // Avoid O(N^2) JSON.parse thrashing on huge streaming file-write payloads until block_stop
  if (!isFinal && trimmed.length > 16384) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function updateAssistantMessage(
  sessions: Session[],
  sessionId: string,
  messageId: string,
  updater: (msg: ChatMessage, session: Session) => { msg: ChatMessage; sessionPatch?: Partial<Session> }
): Session[] {
  let changed = false;
  const next = sessions.map((session) => {
    if (session.id !== sessionId) return session;
    let msgChanged = false;
    let sessionPatch: Partial<Session> | undefined;

    const messages = session.messages.map((msg) => {
      if (msg.id !== messageId) return msg;
      const res = updater(msg, session);
      msgChanged = true;
      sessionPatch = res.sessionPatch;
      return res.msg;
    });

    if (!msgChanged) return session;
    changed = true;
    return {
      ...session,
      ...sessionPatch,
      updatedAt: Date.now(),
      messages,
    };
  });

  return changed ? next : sessions;
}

function normCwdForMatch(p?: string): string {
  return (p || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function canPatchSessionIdForMsg(msg: ChatMessage, session: Session): boolean {
  if (!msg.executionCwd) return true;
  return normCwdForMatch(msg.executionCwd) === normCwdForMatch(session.cwd);
}

export function applyClaudeEvent(sessions: Session[], event: ClaudeStreamEvent): Session[] {
  return updateAssistantMessage(sessions, event.sessionId, event.messageId, (msg, session) => {
    const blocks: AssistantBlock[] = [...(msg.blocks || [])];
    const meta = { ...(msg.meta || {}) };

    switch (event.kind) {
      case 'init': {
        const allowSessionId = Boolean(event.claudeSessionId) && canPatchSessionIdForMsg(msg, session);
        return {
          msg: {
            ...msg,
            meta: {
              ...meta,
              model: event.model || meta.model,
            },
          },
          sessionPatch: allowSessionId
            ? {
                claudeSessionId: event.claudeSessionId,
                claudeSessionCwd: session.cwd,
                lastCliTotalCostUsd: session.claudeSessionId === event.claudeSessionId
                  ? session.lastCliTotalCostUsd
                  : undefined,
              }
            : undefined,
        };
      }

      case 'step_start': {
        return {
          msg: {
            ...msg,
            meta: {
              ...meta,
              model: event.model || meta.model,
            },
          },
        };
      }

      case 'block_start': {
        const exists = blocks.some((b) => b.key === event.blockKey);
        if (!exists) {
          if (event.blockType === 'thinking') {
            blocks.push({
              key: event.blockKey,
              type: 'thinking',
              text: '',
              done: false,
            });
          } else if (event.blockType === 'text') {
            blocks.push({
              key: event.blockKey,
              type: 'text',
              text: '',
            });
          } else if (event.blockType === 'tool_use') {
            blocks.push({
              key: event.blockKey,
              type: 'tool_use',
              toolUseId: event.toolUseId || event.blockKey,
              name: event.toolName || 'Tool',
              input: {},
              rawInputJson: '',
              status: 'running',
            });
          }
        }
        return { msg: { ...msg, blocks } };
      }

      case 'block_delta': {
        const idx = blocks.findIndex((b) => b.key === event.blockKey);
        if (idx === -1) {
          if (event.deltaType === 'thinking_delta') {
            blocks.push({ key: event.blockKey, type: 'thinking', text: event.text, done: false });
          } else if (event.deltaType === 'text_delta') {
            blocks.push({ key: event.blockKey, type: 'text', text: event.text });
          }
          return { msg: { ...msg, blocks } };
        }

        const target = blocks[idx];
        if (target.type === 'thinking' && event.deltaType === 'thinking_delta') {
          blocks[idx] = { ...target, text: target.text + event.text };
        } else if (target.type === 'text' && event.deltaType === 'text_delta') {
          blocks[idx] = { ...target, text: target.text + event.text };
        } else if (target.type === 'tool_use' && event.deltaType === 'input_json_delta') {
          const rawInputJson = target.rawInputJson + event.text;
          const parsed = tryParseJson(rawInputJson);
          blocks[idx] = {
            ...target,
            rawInputJson,
            input: Object.keys(parsed).length > 0 ? parsed : target.input,
          };
        }
        return { msg: { ...msg, blocks } };
      }

      case 'block_stop': {
        const idx = blocks.findIndex((b) => b.key === event.blockKey);
        if (idx !== -1) {
          const target = blocks[idx];
          if (target.type === 'thinking') {
            blocks[idx] = { ...target, done: true };
          } else if (target.type === 'tool_use' && target.rawInputJson) {
            const parsed = tryParseJson(target.rawInputJson, true);
            if (Object.keys(parsed).length > 0) {
              blocks[idx] = { ...target, input: parsed };
            }
          }
        }
        return { msg: { ...msg, blocks } };
      }

      case 'assistant_snapshot': {
        for (const snap of event.blocks) {
          const key = `${event.stepIndex}:${snap.index}`;
          let idx = blocks.findIndex((b) => b.key === key);
          if (idx === -1 && snap.type === 'tool_use' && snap.toolUseId) {
            idx = blocks.findIndex(
              (b) => b.type === 'tool_use' && b.toolUseId === snap.toolUseId
            );
          }

          const existingBlock = idx !== -1 ? blocks[idx] : undefined;
          if (snap.type === 'thinking') {
            const snapThinking = snap.text || '';
            const lastThinkingBlock = [...blocks].reverse().find((b) => b.type === 'thinking');
            if (!existingBlock) {
              if (!lastThinkingBlock || lastThinkingBlock.text.trim() !== snapThinking.trim()) {
                blocks.push({
                  key,
                  type: 'thinking',
                  text: snapThinking,
                  done: true,
                });
              }
            } else if (existingBlock.type === 'thinking') {
              blocks[idx] = {
                ...existingBlock,
                text: snapThinking || existingBlock.text,
                done: true,
              };
            }
          } else if (snap.type === 'text') {
            const snapText = snap.text || '';
            const lastTextBlock = [...blocks].reverse().find((b) => b.type === 'text');
            if (!existingBlock) {
              if (!lastTextBlock || lastTextBlock.text.trim() !== snapText.trim()) {
                blocks.push({
                  key,
                  type: 'text',
                  text: snapText,
                });
              }
            } else if (existingBlock.type === 'text') {
              blocks[idx] = {
                ...existingBlock,
                text: snapText || existingBlock.text,
              };
            }
          } else if (snap.type === 'tool_use') {
            if (!existingBlock) {
              blocks.push({
                key,
                type: 'tool_use',
                toolUseId: snap.toolUseId || key,
                name: snap.name || 'Tool',
                input: snap.input || {},
                rawInputJson: JSON.stringify(snap.input || {}),
                status: 'running',
              });
            } else if (existingBlock.type === 'tool_use') {
              const existing = existingBlock as ToolUseBlock;
              blocks[idx] = {
                ...existing,
                toolUseId: snap.toolUseId || existing.toolUseId,
                name: snap.name || existing.name,
                input:
                  snap.input && Object.keys(snap.input).length > 0
                    ? snap.input
                    : existing.input,
              };
            }
          }
        }

        return {
          msg: {
            ...msg,
            blocks,
            meta: {
              ...meta,
              model: event.model || meta.model,
            },
          },
        };
      }

      case 'tool_result': {
        const idx = blocks.findIndex(
          (b) => b.type === 'tool_use' && b.toolUseId === event.toolUseId
        );
        if (idx !== -1 && blocks[idx].type === 'tool_use') {
          const existing = blocks[idx] as ToolUseBlock;
          blocks[idx] = {
            ...existing,
            status: event.isError ? 'error' : 'done',
            isError: event.isError,
            result: event.content,
          };
        }
        return { msg: { ...msg, blocks } };
      }

      case 'stderr': {
        const prev = msg.stderr ? `${msg.stderr}\n` : '';
        return {
          msg: {
            ...msg,
            stderr: `${prev}${event.text}`.trim(),
          },
        };
      }

      case 'result': {
        const finalizedBlocks = blocks.map((b) => {
          if (b.type === 'thinking') return { ...b, done: true };
          if (b.type === 'tool_use' && b.status === 'running') {
            if (event.isError) {
              return {
                ...b,
                status: 'error' as const,
                isError: true,
                result: b.result || '(任务出错，未收到此工具执行回执)',
              };
            }
            // Never assume 'done' without an explicit tool_result receipt; leave running for exit to classify
            return b;
          }
          return b;
        });

        if (event.resultText && !event.isError) {
          const tail = finalizedBlocks.at(-1);
          if (tail?.type === 'text' && tail.text && event.resultText.startsWith(tail.text)) {
            finalizedBlocks[finalizedBlocks.length - 1] = { ...tail, text: event.resultText };
          } else if (!finalizedBlocks.some(b => b.type === 'text' && b.text.trim())) {
            finalizedBlocks.push({ key: 'result-text', type: 'text', text: event.resultText });
          }
        }

        const allowSessionId = Boolean(event.claudeSessionId) && canPatchSessionIdForMsg(msg, session);
        // Claude CLI's result.total_cost_usd is cumulative across a --resume session; compute incremental turn cost
        let turnCostUsd = event.costUsd;
        let nextLastCliTotalCost = session.claudeSessionId === event.claudeSessionId
          ? session.lastCliTotalCostUsd
          : undefined;
        if (typeof event.costUsd === 'number' && event.costUsd >= 0) {
          const sameCliSession =
            Boolean(event.claudeSessionId) &&
            Boolean(session.claudeSessionId) &&
            event.claudeSessionId === session.claudeSessionId;
          const prevCumulative =
            sameCliSession && typeof session.lastCliTotalCostUsd === 'number'
              ? session.lastCliTotalCostUsd
              : 0;
          turnCostUsd =
            event.costUsd >= prevCumulative
              ? Number((event.costUsd - prevCumulative).toFixed(6))
              : event.costUsd;
          if (event.claudeSessionId && allowSessionId) {
            nextLastCliTotalCost = event.costUsd;
          }
        }
        // A repeated terminal event belongs to this message, not a second billable turn.
        const alreadyCounted = typeof meta.costUsd === 'number';
        const addedCost = !alreadyCounted && typeof turnCostUsd === 'number' ? turnCostUsd : 0;
        const nextTotalCost = Number(((session.totalCostUsd || 0) + addedCost).toFixed(6));

        return {
          msg: {
            ...msg,
            blocks: finalizedBlocks,
            status: event.isError ? 'error' : 'done',
            error: event.isError ? event.resultText || 'Claude Code 返回了错误。' : msg.error,
            resumeFailed: event.resumeFailed ?? msg.resumeFailed,
            meta: {
              ...meta,
              costUsd: meta.costUsd ?? turnCostUsd,
              durationMs: event.durationMs ?? meta.durationMs,
              inputTokens: event.inputTokens ?? meta.inputTokens,
              outputTokens: event.outputTokens ?? meta.outputTokens,
              contextTokens: event.contextTokens ?? meta.contextTokens,
              cacheReadTokens: event.cacheReadTokens ?? meta.cacheReadTokens,
              cacheHitRate: event.cacheHitRate ?? meta.cacheHitRate,
            },
          },
          sessionPatch: {
            ...(allowSessionId
              ? {
                  claudeSessionId: event.claudeSessionId,
                  claudeSessionCwd: session.cwd,
                  lastCliTotalCostUsd: nextLastCliTotalCost,
                }
              : {}),
            totalCostUsd: nextTotalCost,
          },
        };
      }

      case 'exit': {
        if (event.turnReview) msg = { ...msg, turnReview: event.turnReview };
        const succeeded = event.turnSucceeded === true;
        const finalizedBlocks = blocks.map((b) => {
          if (b.type === 'thinking') return { ...b, done: true };
          if (b.type === 'tool_use' && b.status === 'running') {
            if (event.aborted || !succeeded) {
              return {
                ...b,
                status: 'error' as const,
                isError: true,
                result:
                  b.result ||
                  (event.aborted
                    ? '(任务已停止，此工具结果未确认)'
                    : '(任务异常结束，未收到此工具回执)'),
              };
            }
            // Normal exit without a matching tool_result MUST stay unconfirmed (never done)
            return {
              ...b,
              status: 'unconfirmed' as const,
              result: b.result || '(未收到该工具的执行回执，结果待人工核对)',
            };
          }
          return b;
        });

        if (event.aborted) {
          return {
            msg: {
              ...msg,
              blocks: finalizedBlocks,
              status: 'aborted',
            },
          };
        }

        // Strict completion: any abnormal exit or missing result event must NOT be marked done
        if (!succeeded) {
          return {
            msg: {
              ...msg,
              blocks: finalizedBlocks,
              status: 'error',
              error:
                msg.error ||
                event.failureReason ||
                msg.stderr ||
                (event.code !== 0
                  ? `进程异常退出 (exit code ${event.code ?? 'null'})`
                  : '未收到完整终态结果，任务可能未执行完毕'),
            },
          };
        }

        if (msg.status === 'streaming') {
          return {
            msg: {
              ...msg,
              blocks: finalizedBlocks,
              status: 'done',
            },
          };
        }

        return { msg: { ...msg, blocks: finalizedBlocks } };
      }

      default:
        return { msg };
    }
  });
}
