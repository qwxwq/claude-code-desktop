import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import type { SnapshotProtection } from './turnArchive';
import { TurnReviews } from './turnReviews';

// Only called with --smoke-test --review-smoke. Exercise the real preload, IPC,
// dialogs and encrypted snapshots against a disposable workspace.
export async function prepareReviewSmoke(protection: SnapshotProtection) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-turn-smoke-'));
  const profile = path.join(cwd, 'smoke-profile');
  const reviews = new TurnReviews(profile, protection);
  const file = (name: string) => path.join(cwd, name);
  const write = (name: string, text: string) => fs.writeFile(file(name), text);
  await write('a.txt', 'original line\n');
  await write('c.txt', 'keep deleted file');
  await write('d.txt', 'before');
  const cap = reviews.begin({ cwd, sessionId: 'preview-chat-demo' });
  await reviews.capture(cap);
  await write('a.txt', 'replacement line\n');
  await write('b.txt', 'generated');
  await write('e.txt', 'also generated');
  await write('mine.txt', 'user created');
  for (const [name, contents] of [['a.txt', 'replacement line\n'], ['b.txt', 'generated'], ['e.txt', 'also generated']]) {
    const meta = { sessionId: cap.sessionId, messageId: 'demo-a1' };
    cap.evidence.observe({ ...meta, kind: 'assistant_snapshot', stepIndex: 0, blocks: [
      { index: 0, type: 'tool_use', toolUseId: name, name: 'Write', input: { file_path: file(name), content: contents } },
    ] });
    cap.evidence.observe({ ...meta, kind: 'tool_result', toolUseId: name, content: 'ok', isError: false });
  }
  await fs.unlink(file('c.txt'));
  await write('d.txt', 'changed');
  const summary = await reviews.finish(cap);
  await reviews.archive.prune();
  const dir = path.join(profile, 'claude-code-desktop', 'turns');
  const archive = summary?.id && path.join(dir, summary.id + '.bin');
  await write('d.txt', 'external change');
  const client = new TurnReviews(profile, protection);
  const secret = file('private');
  await fs.mkdir(secret);
  await write('private/secret.txt', 'private draft');
  const privateCap = client.begin({ cwd: secret, sessionId: 'smoke-private', ephemeral: true });
  await client.capture(privateCap);
  await write('private/secret.txt', 'private edit');
  const privateSummary = await client.finish(privateCap);
  return {
    // Hand IPC a fresh instance with empty memory caches so the dialog has to decrypt from disk.
    reviews: client,
    summary, privateSummary,
    async check(win: BrowserWindow) {
      try {
        if (!summary || summary.modified !== 2 || summary.added !== 3 || summary.deleted !== 1) {
          throw new Error('Missing smoke file changes: ' + JSON.stringify(summary));
        }
        if (!archive || (await fs.readFile(archive)).includes(summary.id)) {
          throw new Error('Expected an encrypted on-disk snapshot');
        }
        await win.webContents.executeJavaScript(`
          (async () => {
            const q = selector => document.querySelector(selector);
            const wait = async (predicate, label) => {
              for (let n = 0; n < 150; n++) {
                if (predicate()) return;
                await new Promise(resolve => setTimeout(resolve, 25));
              }
              throw Error('File review timeout: ' + label);
            };
            const click = selector => q(selector).click();
            click('.turn-review-open');
            await wait(() => q('.tr-diff')?.textContent.includes('replacement line'), 'preview');
            if (!q('.tr-diff').textContent.includes('original line')) throw Error('Missing before lines');
            if (!q('.turn-review-dialog').textContent.includes('有冲突')) throw Error('Missing conflict');
            if (!q('.turn-review-batch').disabled) throw Error('Implicit restore all');
            click('.turn-review-one');
            await wait(() => q('.turn-review-confirm'), 'confirmation');
            click('.turn-review-confirm .btn-secondary');
            await wait(() => !q('.turn-review-confirm'), 'cancel');
            click('.turn-review-one');
            await wait(() => q('.turn-review-commit'), 'confirm single');
            click('.turn-review-commit');
            await wait(() => q('.tr-report')?.textContent.includes('已恢复 1') &&
              q('.turn-review-batch:disabled') && q('.turn-review-one:disabled') && q('.tr-backups') &&
              q('.tr-select-verified:not(:disabled)'), 'one file');
            click('.tr-select-verified');
            await wait(() => !q('.turn-review-batch').disabled, 'select verified');
            click('.tr-list-actions button:last-child');
            await wait(() => q('.turn-review-batch').disabled, 'clear selection');
            click('.tr-select-verified');
            await wait(() => !q('.turn-review-batch').disabled, 'reselect');
            click('.turn-review-batch');
            await wait(() => q('.turn-review-confirm')?.querySelectorAll('li').length === 2, 'batch');
            if (q('.turn-review-confirm').textContent.includes('mine.txt')) throw Error('Manual file selected');
            click('.turn-review-commit');
            await wait(() => q('.tr-report')?.textContent.includes('已恢复 2') &&
              q('.tr-list-title')?.textContent.includes('2 个可恢复') && q('.turn-review-batch').disabled,
              'batch report');
            click('.turn-review-file[title="c.txt"]');
            await wait(() => q('.turn-review-one:not(:disabled)'), 'select unknown');
            click('.turn-review-one');
            await wait(() => q('.tr-manual-path') && q('.turn-review-commit').disabled, 'manual confirmation');
            const input = q('.tr-manual-path');
            const enter = value => {
              Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
              input.dispatchEvent(new Event('input', { bubbles: true }));
            };
            enter('wrong');
            if (!q('.turn-review-commit').disabled) throw Error('Wrong filename accepted');
            enter('c.txt');
            await wait(() => !q('.turn-review-commit').disabled, 'correct path');
            click('.turn-review-commit');
            await wait(() => q('.tr-report')?.textContent.includes('已恢复 1') &&
              q('.tr-list-title')?.textContent.includes('1 个可恢复') && q('.turn-review-one').disabled, 'manual restore');
            click('.turn-review-dialog [aria-label="关闭"]');
            click('.turn-review-open');
            await wait(() => q('.tr-backup-dir') && q('.turn-review-batch').disabled, 'backups after reopen');
            click('.turn-review-dialog [aria-label="关闭"]');
            await wait(() => !q('.turn-review-dialog'), 'close review');
            document.querySelectorAll('.turn-review-open')[1].click();
            await wait(() => q('.tr-private-note') && q('.turn-review-save-copy'), 'private mode');
            if (q('.tr-backups')) throw Error('Private review exposed a backup folder');
            click('.turn-review-one');
            await wait(() => q('.tr-manual-path'), 'confirm private');
            const privateInput = q('.tr-manual-path');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(privateInput, 'secret.txt');
            privateInput.dispatchEvent(new Event('input', { bubbles: true }));
            await wait(() => !q('.turn-review-commit').disabled, 'private confirmation');
            click('.turn-review-commit');
            await wait(() => q('.tr-report')?.textContent.includes('已恢复 1') &&
              q('.turn-review-one').disabled && q('.turn-review-save-copy'), 'private restored');
            if (q('.tr-backups')) throw Error('Unexpected private backups');
            click('.turn-review-dialog [aria-label="关闭"]');
            await wait(() => !q('.turn-review-dialog'), 'close private');
            click('.settings-trigger-btn');
            await wait(() => q('.modal-tab'), 'settings');
            Array.from(document.querySelectorAll('.modal-tab')).find(e => e.textContent.includes('存储')).click();
            await wait(() => q('.restore-cleanup:not(:disabled)'), 'registered backups');
            click('.restore-cleanup');
            await wait(() => q('.restore-clean-confirm[open]'), 'cleanup dialog');
            click('.restore-clean-confirm .modal-footer button');
            await wait(() => !q('.restore-clean-confirm[open]'), 'cleanup cancel');
            const stats = await window.desktopAPI.getRestoreStorage();
            if (stats.managedCount !== 3 || stats.backupCount !== 3 || stats.snapshotCount !== 1) {
              throw Error('Unexpected restore storage counts: ' + JSON.stringify(stats));
            }
            click('.restore-cleanup');
            await wait(() => q('.restore-clean-confirm[open]'), 'cleanup again');
            click('.restore-clean-commit');
            await wait(() => q('.restore-storage .storage-clean-notice')?.textContent.includes('已清理 3') &&
              q('.restore-cleanup').disabled, 'confirmed cleanup');
            click('.modal-header .icon-btn');
          })()
        `);
        const text = (name: string) => fs.readFile(file(name), 'utf8');
        const final = await client.storage();
        return final.snapshotCount === 1 && final.backupCount === 0 &&
          (await text('private/secret.txt')) === 'private draft' && (await fs.readdir(secret)).length === 1 &&
          (await text('a.txt')) === 'original line\n' &&
          !(await fs.readdir(cwd)).includes('b.txt') &&
          !(await fs.readdir(cwd)).includes('e.txt') && (await text('mine.txt')) === 'user created' &&
          (await text('c.txt')) === 'keep deleted file' && (await text('d.txt')) === 'external change';
      } finally {
        client.forgetPrivate('smoke-private');
        await fs.unlink(file('private/secret.txt')).catch(() => {});
        await fs.rmdir(secret).catch(() => {});
        await fs.rmdir(path.join(profile, 'claude-code-desktop', 'restore-receipts')).catch(() => {});
        for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'mine.txt']) await fs.unlink(file(name)).catch(() => {});
        const backups = path.join(profile, 'claude-code-desktop', 'restore-backups');
        if (summary?.id) {
          const folder = path.join(backups, summary.id);
          for (const name of await fs.readdir(folder).catch(() => [])) {
            if (/^[a-z0-9]{6}-[abe]\.txt$/i.test(name)) await fs.unlink(path.join(folder, name)).catch(() => {});
          }
          await fs.rmdir(folder).catch(() => {});
          await fs.rmdir(backups).catch(() => {});
        }
        if (archive) await fs.unlink(archive).catch(() => {});
        for (const folder of [dir, path.dirname(dir), profile]) await fs.rmdir(folder).catch(() => {});
        await fs.rmdir(cwd).catch(() => {});
      }
    },
  };
}
