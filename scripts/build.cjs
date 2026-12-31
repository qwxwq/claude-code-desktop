'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { publish } = require('./artifacts.cjs');
const { guard } = require('./build-restore-guard.cjs');
const { version } = require('../package.json');

const root = fs.realpathSync.native(path.resolve(__dirname, '..'));
const bundles = {
  'main.cjs': 'main',
  'preload.cjs': 'preload',
  'snipper-preload.cjs': 'snipperPreload',
  'mcp-server.cjs': 'mcpServer',
};

async function build(command, node, directory, env) {
  if (command !== 'build:electron') {
    const stage = directory('renderer');
    const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
    await node(vite, 'build', '--outDir', path.join(stage, 'dist'));
    publish(root, stage, '', ['dist']);
  }
  if (command !== 'build:renderer') {
    const stage = directory('electron');
    guard({ env, directory });
    for (const [file, entry] of Object.entries(bundles)) {
      await node(require.resolve('esbuild/bin/esbuild'), 'electron/' + entry + '.ts', '--bundle',
        '--platform=node', '--format=cjs', '--external:electron', '--outfile=' + path.join(stage, file),
        ...(entry === 'mcpServer' ? ['--minify'] : []));
    }
    publish(root, stage, 'dist-electron', Object.keys(bundles));
  }
  if (command !== 'pack:dir' && command !== 'dist') return;

  const { stage, names } = await packageWindows(command, node, directory, env);
  publish(root, stage, 'release', names);
}

async function packageWindows(command, node, directory, env) {
  const expected = new Set([...Object.keys(bundles), 'restore-guard.exe']);
  for (const name of fs.readdirSync(path.join(root, 'dist-electron'))) {
    if (!expected.has(name)) throw new Error('Unexpected file in dist-electron, packaging stopped: ' + name);
  }
  const stage = directory('package');
  const dirOnly = command === 'pack:dir';
  const names = ['win-unpacked'];
  const setup = 'Claude-Code-Setup-' + version + '.exe';
  if (!dirOnly) names.push(setup, 'Claude-Code-Portable-' + version + '.exe');
  // Never let electron-builder empty an existing win-unpacked or reuse a
  // previous packaging workspace. Only the named deliverables leave staging.
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  await node(require.resolve('electron-builder/cli.js'), '--win', '--x64', '--publish', 'never',
    '--config.directories.output=' + stage, '--config.electronDist=node_modules/electron/dist',
    ...(dirOnly ? ['--dir', '--config.win.signAndEditExecutable=false', '--config.npmRebuild=false'] : []));
  if (!dirOnly && fs.existsSync(path.join(stage, setup + '.blockmap'))) names.push(setup + '.blockmap');
  const unpacked = path.join(stage, 'win-unpacked');
  for (const file of ['Claude Code.exe', 'resources/app.asar',
    'resources/app.asar.unpacked/dist-electron/restore-guard.exe',
    'resources/app.asar.unpacked/dist-electron/mcp-server.cjs']) {
    if (!fs.statSync(path.join(unpacked, file)).size) throw new Error('Empty package member: ' + file);
  }
  return { stage, names };
}

module.exports = { build, guard, packageWindows };
