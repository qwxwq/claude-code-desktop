'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const { withTempRun } = require('./temp-run.cjs');
const { build, guard } = require('./build.cjs');

const root = path.resolve(__dirname, '..');
const reviewTests = [
  'scan', 'diff', 'review', 'safety', 'evidence', 'backups', 'private',
].map(name => 'tests/turn-' + name + '.test.cjs');

function execute(exe, args, env, smoke = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd: root, env, windowsHide: true, shell: false,
      stdio: smoke ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    });
    let output = '';
    let failure;
    child.stdout?.on('data', chunk => {
      process.stdout.write(chunk);
      output = (output + chunk).slice(-65536);
    });
    function stop(reason, code) {
      failure ??= Object.assign(new Error(reason), { exitCode: code });
      if (child.exitCode === null && !child.killed) child.kill();
    }
    const interrupt = () => stop('Interrupted', 130);
    const terminate = () => stop('Terminated', 143);
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
    const timeout = smoke && setTimeout(() => stop('Electron smoke test timed out', 124), 60000);
    child.on('error', error => { failure ??= error; });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      if (failure) return reject(failure);
      if (code !== 0) return reject(Object.assign(new Error(
        path.basename(exe) + ' exited with ' + (signal || code)), { exitCode: code || 1 }));
      if (smoke && !/SMOKE_TEST_RESULT=.*"reviewRestore":true/.test(output)) {
        return reject(new Error('Electron did not confirm the restore smoke test'));
      }
      resolve();
    });
  });
}

async function run(command, args, { env, directory }) {
  const node = (...argv) => execute(process.execPath, argv, env);
  if (command === 'dist' && args.length === 1 && args[0] === '--dir') {
    command = 'pack:dir';
    args = [];
  }
  if (args.length && !(command === 'test' && args.length === 1 && args[0] === '--check-package')) {
    throw new Error('Unexpected arguments for ' + command);
  }
  switch (command) {
    case 'test':
      return node('tests/desktop-regression-v8.cjs', '.', ...args);
    case 'test:review':
      guard({ env, directory });
      return node('--test', ...reviewTests);
    case 'build':
    case 'build:renderer':
    case 'build:electron':
    case 'pack:dir':
    case 'dist':
      return build(command, node, directory, env);
    case 'test:cleanup':
      return node('--test', 'tests/cleanup.test.cjs');
    case 'smoke':
    case 'smoke:release': {
      const dev = command === 'smoke';
      const exe = dev ? require('electron') : path.join(root, 'release', 'win-unpacked', 'Claude Code.exe');
      for (const key of Object.keys(env)) {
        if (/^(APPDATA|LOCALAPPDATA|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)$/i.test(key)) delete env[key];
      }
      env.APPDATA = directory('roaming');
      env.LOCALAPPDATA = directory('local');
      return execute(exe, [
        ...(dev ? ['.'] : []), '--smoke-test', '--review-smoke', '--user-data-dir=' + directory('profile'),
      ], env, true);
    }
    default:
      throw new Error('Unknown task: ' + command);
  }
}

if (require.main === module) {
  withTempRun(scope => run(process.argv[2], process.argv.slice(3), scope)).catch(error => {
    console.error(error.message);
    process.exitCode = error.exitCode || 1;
  });
}

module.exports = { execute };
