'use strict';
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const suites = [
  'patch-312-runtime',
  'battly-tunnel-integration',
  'bypack-transfer',
  'cosmetics-service',
  'crash-mod-details',
  'crash-repair-history',
  'crash-share',
  'curseforge-catalog',
  'instance-restore',
  'language-packs',
  'launch-cancellation',
  'launch-diagnostics',
  'horizon-install',
  'launcher-file-reuse',
  'launch-download-retry',
  'launch-report-state',
  'mesa-zero-exit',
  'microsoft-session',
  'mod-catalog-routing',
  'modrinth-dependencies',
  'resource-pack-install',
  'modpack-deadline',
  'modpack-transfer',
  'play-overlay',
  'native-overlay-transitions',
  'worlds-studio-focus',
  'worlds-voice-recovery',
  'profile-background',
  'protected-file-save',
  'remote-files',
  'remote-server-logs',
  'remote-settings',
  'remote-support',
  'server-domain-tunnel',
  'social-profiles',
  'sodium-driver-diagnostics',
  'terracotta-runtime',
  'worlds-content',
  'worlds-guest',
  'worlds-diagnostics',
  'worlds-host',
  'worlds-host-content',
  'worlds-version-compat',
];

function run(binary, args, timeout) {
  const result = spawnSync(binary, args, {
    cwd: path.join(__dirname, '..'),
    windowsHide: true,
    stdio: 'inherit',
    timeout,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`Suite failed: ${args.join(' ')}`);
}

function test(names) {
  run(
    process.execPath,
    [
      '--test',
      '--test-concurrency=3',
      ...names.map((name) => path.join(__dirname, name + '.test.cjs')),
    ],
    300000,
  );
}

if (process.argv.includes('--electron')) {
  test(['cosmetics-shop', 'emotes-shop']);
  for (const name of [
    'battly-ads-ui.test',
    'crash-report-dialog.test',
    'instance-restore-ui',
    'modpack-recovery-ui',
    'patch-notes-ui',
    'remote-home-bar.electron',
    'worlds-guest-dialog-qa',
  ]) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'battly-ui-test-'));
    try {
      console.log('Electron:', name);
      run(
        require('electron'),
        [path.join(__dirname, name + '.cjs'), '--user-data-dir=' + profile],
        90000,
      );
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
} else {
  // Keep the live Windows lock probe isolated from game and network fixtures.
  test(['windows-file-holders']);
  test(suites);
}
