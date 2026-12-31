import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import type { SnapshotProtection } from './turnArchive';
import { TurnReviews } from './turnReviews';

// Only called with --smoke-test --review-smoke. Exercise the real preload, IPC,
// dialogs and encrypted snapshots against a disposable four-file workspace.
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
  await fs.unlink(file('c.txt'));
  await write('d.txt', 'changed');
  const summary = await reviews.finish(cap);
  await reviews.archive.prune();
  const dir = path.join(profile, 'claude-code-desktop', 'turns');
  const archive = summary?.id && path.join(dir, summary.id + '.bin');
  await write('d.txt', 'external change');
  return {
    // Hand IPC a fresh instance with empty memory caches so the dialog has to decrypt from disk.
    reviews: new TurnReviews(profile, protection),
    summary,
    async check(win: BrowserWindow) {
      try {
        if (!summary || summary.modified !== 2 || summary.added !== 1 || summary.deleted !== 1) {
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
            click('.turn-review-one');
            await wait(() => q('.turn-review-confirm'), 'confirmation');
            click('.turn-review-confirm .btn-secondary');
            await wait(() => !q('.turn-review-confirm'), 'cancel');
            click('.turn-review-one');
            await wait(() => q('.turn-review-commit'), 'confirm single');
            click('.turn-review-commit');
            await wait(() => q('.tr-report')?.textContent.includes('已恢复 1') &&
              q('.turn-review-batch:not(:disabled)') && q('.turn-review-one:disabled'), 'one file');
            click('.turn-review-batch');
            await wait(() => q('.turn-review-confirm')?.querySelectorAll('li').length === 2, 'batch');
            click('.turn-review-commit');
            await wait(() => q('.tr-report')?.textContent.includes('已恢复 2') &&
              q('.tr-list-title')?.textContent.includes('0 个可恢复'), 'batch report');
            click('.turn-review-dialog [aria-label="关闭"]');
          })()
        `);
        const text = (name: string) => fs.readFile(file(name), 'utf8');
        return (await text('a.txt')) === 'original line\n' &&
          !(await fs.readdir(cwd)).includes('b.txt') &&
          (await text('c.txt')) === 'keep deleted file' && (await text('d.txt')) === 'external change';
      } finally {
        for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) await fs.unlink(file(name)).catch(() => {});
        if (archive) await fs.unlink(archive).catch(() => {});
        for (const folder of [dir, path.dirname(dir), profile]) await fs.rmdir(folder).catch(() => {});
        await fs.rmdir(cwd).catch(() => {});
      }
    },
  };
}
