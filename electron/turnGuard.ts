import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readRootIdentity, type FileStamp } from './turnScan';

export const contentHash = (data: Buffer) => createHash('sha256').update(data).digest('base64');

export type GuardRequest = {
  op: 'remove' | 'replace' | 'create';
  file: string;
  parent: string;
  stamp?: FileStamp;
  digest?: string;
  content?: Buffer;
};

function encode(request: GuardRequest) {
  const { op, file, parent, stamp, digest, content } = request;
  return [op, Buffer.from(file).toString('base64'), parent, stamp?.identity,
    stamp?.mtime, stamp?.ctime, digest, content?.toString('base64')].join('|') + '\n';
}

// One child per private operation or small group of backup removals. Only stdin
// carries sensitive bytes. Never pass file names, hashes or contents in argv.
export function runGuard(requests: GuardRequest[]): Promise<string[]> {
  if (!requests.length) return Promise.resolve([]);
  const fail = () => requests.map(() => 'unavailable');
  if (process.platform !== 'win32') return Promise.resolve(fail());
  const folder = process.versions.electron
    ? __dirname.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')
    : path.resolve('dist-electron');
  return new Promise(resolve => {
    const child = spawn(path.join(folder, 'restore-guard.exe'), [], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => { child.kill(); }, 30000);
    timer.unref();
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', () => { clearTimeout(timer); resolve(fail()); });
    child.on('close', () => {
      clearTimeout(timer);
      const replies = out.trim().split(/\r?\n/);
      resolve(requests.map((_, i) => replies[i] || 'unavailable'));
    });
    child.stdin.on('error', () => { /* close/error reports the status */ });
    child.stdin.end(requests.map(encode).join(''), 'ascii');
  });
}

export async function writePrivate(file: string, before: Buffer | null, after: Buffer | null,
  stamp: FileStamp | undefined, stillLive: () => boolean, expectedParent?: string) {
  const parent = expectedParent ?? await readRootIdentity(path.dirname(file));
  if (!stillLive()) throw new Error('私密快照已失效，已取消操作。');
  const [status] = await runGuard([{
    op: after === null ? 'create' : before === null ? 'remove' : 'replace',
    file, parent, stamp, digest: after === null ? undefined : contentHash(after), content: before ?? undefined,
  }]);
  if (status === 'ok') return;
  if (['32', '33', '6800'].includes(status)) throw new Error('文件正在被使用，已阻止恢复。请保存并关闭编辑器后再试。');
  if (['80', '183', 'conflict'].includes(status)) throw new Error('文件已变化或目标已存在，已拒绝覆盖。');
  throw new Error('无法安全写入。请检查磁盘空间、权限和本地 NTFS 事务支持。未使用明文备份。(' + status + ')');
}
