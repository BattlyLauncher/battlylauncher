const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const {
  findWindowsFileHolders,
  windowsBlockPolicy,
} = require('../dist/main/minecraft/windows-file-holders');

function mockProbe(t, result) {
  // execFile has a custom promisifier. Replace the whole function for this test.
  const original = childProcess.execFile;
  t.after(() => {
    childProcess.execFile = original;
  });
  childProcess.execFile = t.mock.fn((_app, _args, _options, done) => {
    if (result instanceof Error) done(result);
    else done(null, result);
    return { stdin: { end: t.mock.fn() } };
  });
  return childProcess.execFile.mock;
}

test('rejects paths outside a game directory without starting a helper', async (t) => {
  const probe = mockProbe(t, 'unexpected.exe');
  const root = 'C:\\games\\Battly';
  for (const path of [
    'runtime\\ucrtbase.dll',
    root,
    root + '-other\\ucrtbase.dll',
    root + '\\..\\Battly\\ucrtbase.dll',
    root + '/.. /ucrtbase.dll',
    root + '/runtime/ucrtbase.dll:stream',
    root + '\\NUL.dll',
    '\\\\server\\games\\ucrtbase.dll',
    '\\\\?\\C:\\games\\Battly\\ucrtbase.dll',
    '\\\\.\\pipe\\Battly',
  ]) {
    assert.deepEqual(await findWindowsFileHolders(path, [root]), []);
    assert.equal(await windowsBlockPolicy(path, Date.now(), [root]), undefined);
  }
  const file = root + '\\runtime\\ucrtbase.dll';
  for (const roots of [[], ['C:\\'], ['C:\\games\\..\\games']]) {
    assert.deepEqual(await findWindowsFileHolders(file, roots), []);
    assert.equal(await windowsBlockPolicy(file, Date.now(), roots), undefined);
  }
  assert.equal(await windowsBlockPolicy(file, Number.NaN), undefined);
  if (process.platform !== 'win32') {
    assert.deepEqual(await findWindowsFileHolders(file, [root]), []);
  }
  assert.equal(probe.callCount(), 0);
});

// Run the production script in Windows PowerShell, replacing only the event source.
// Record filter arguments on stderr so empty results cannot hide a failed fixture.
const fakeEvents = `
function Get-WinEvent {
  param($FilterHashtable, $MaxEvents, $ErrorAction)
  $since = ([DateTimeOffset]$FilterHashtable.StartTime).ToUnixTimeMilliseconds()
  [Console]::Error.WriteLine("$($FilterHashtable.LogName)|$($FilterHashtable.ID -join ',')|$MaxEvents|$since")
  if ($env:TEST_EVENT_ID -eq 'denied') { throw 'Log unavailable' }
  $id = [int]$env:TEST_EVENT_ID
  if ($FilterHashtable.ID -notcontains $id) { return }
  $event = [pscustomobject]@{ Id = $id; Message = $env:BATTLY_LOCK_TARGET }
  $event | Add-Member -MemberType ScriptMethod -Name ToXml -Value { $env:TEST_EVENT_XML }
  return $event
}
`;

// A cold Windows runner may take longer than the launcher's entire probe
// budget to start PowerShell. Check that budget separately from the OS result.
function fixtureOptions(options) {
  assert.equal(options.timeout, 3000);
  return { ...options, timeout: 15000 };
}

test(
  'classifies only matching Defender and AppLocker block events using the PowerShell XML parser',
  { skip: process.platform !== 'win32', timeout: 150000 },
  async (t) => {
    const original = childProcess.execFile;
    t.after(() => {
      childProcess.execFile = original;
    });
    const game = join(process.env.SystemRoot.slice(0, 3), 'Battly');
    const file = join(game, 'runtime', 'javaw.exe');
    const other = join(game, 'other', 'javaw.exe');
    const defender = (path) => `<EventData>
      <Data Name="Process Name">${file}</Data>
      <Data Name="Path">${path}</Data>
    </EventData>`;
    const appLocker = (path) => `<UserData>
      <RuleAndFileData xmlns="http://schemas.microsoft.com/schemas/event/Microsoft.Windows/1.0.0.0">
        <FilePath>${path}</FilePath>
      </RuleAndFileData>
    </UserData>`;
    const check = async (id, fields, expected) => {
      const launch = Date.now() - 1000;
      const xml = `<Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event">
        <System><EventID>${id}</EventID></System>${fields}
      </Event>`;
      let output;
      childProcess.execFile = (app, args, options, done) => {
        const command = [...args.slice(0, -1), fakeEvents + args.at(-1)];
        const env = { ...options.env, TEST_EVENT_ID: String(id), TEST_EVENT_XML: xml };
        return original(
          app,
          command,
          { ...fixtureOptions(options), env },
          (error, stdout, stderr) => {
            output = { error, stdout, stderr };
            done(error, stdout);
          },
        );
      };
      const result = await windowsBlockPolicy(file, launch, id === 8004 ? undefined : [game]);
      assert.ok(output);
      // Windows PowerShell may exit 1 if the final query raised a caught exception.
      if (id === 'denied' && output.error) assert.equal(output.error.code, 1);
      else assert.ifError(output.error);
      const logs = [`Microsoft-Windows-Windows Defender/Operational|1121,1123|16|${launch}`];
      if (expected !== 'Microsoft Defender') {
        logs.push(`Microsoft-Windows-AppLocker/EXE and DLL|8004|16|${launch}`);
      }
      assert.deepEqual(output.stderr.trim().split(/\r?\n/), logs);
      assert.equal(output.stdout.trim(), expected ? String(id) : '');
      assert.equal(result, expected);
    };
    await check(1121, defender(file.toUpperCase()), 'Microsoft Defender');
    await check(1123, defender(file), 'Microsoft Defender');
    await check(8004, appLocker('%OSDRIVE%' + file.slice(2)), 'AppLocker');
    await check(1121, defender(other), undefined);
    await check(1123, defender(file + '.backup'), undefined);
    await check(8004, appLocker(other), undefined);
    await check(1122, defender(file), undefined);
    await check(8003, appLocker(file), undefined);
    await check('denied', '', undefined);
  },
);

test(
  'keeps file paths out of commands and limits results to distinct executable names',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = "C:\\Games\\Battly's $(test)";
    const file = root + '\\runtime\\ucrtbase.dll';
    const probe = mockProbe(
      t,
      [
        'JavaW.exe',
        'javaw.exe',
        'C:\\Users\\private\\helper.exe',
        'notes.txt',
        'Explorer.exe -arg',
        '<img>.exe',
        'Windows Terminal.exe',
        'a\u202eb.exe',
        'a'.repeat(100) + '.exe',
      ].join('\r\n'),
    );
    assert.deepEqual(await findWindowsFileHolders(file, [root]), [
      'javaw.exe',
      'Windows Terminal.exe',
    ]);
    const [executable, args, options] = probe.calls[0].arguments;
    assert.equal(basename(executable), 'powershell.exe');
    assert.equal(args.join(' ').includes(file), false);
    assert.equal(options.env.BATTLY_LOCK_TARGET, file);
    assert.equal(options.env.USERPROFILE, process.env.USERPROFILE);
    assert.equal(options.env.PSModulePath, join(dirname(executable), 'Modules'));
    assert.equal(probe.calls[0].result.stdin.end.mock.callCount(), 1);
    assert.equal(options.windowsHide, true);
    assert(options.timeout > 0 && options.timeout <= 3000);
    assert(options.maxBuffer > 0 && options.maxBuffer <= 16384);
  },
);

test(
  'a failed probe leaves the launch error available',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const probe = mockProbe(t, new Error('PowerShell unavailable'));
    assert.deepEqual(await findWindowsFileHolders('C:\\Battly\\a.dll', ['C:\\Battly']), []);
    assert.equal(probe.callCount(), 1);
  },
);

test(
  'identifies a live rename lock, refuses junctions and leaves the holder and file intact',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    const original = childProcess.execFile;
    t.after(() => {
      childProcess.execFile = original;
    });
    childProcess.execFile = (app, args, options, done) =>
      original(app, args, fixtureOptions(options), done);
    const root = await mkdtemp(join(tmpdir(), 'battly-file-holders-'));
    assert.equal(resolve(dirname(root)), resolve(tmpdir()));
    assert(basename(root).startsWith('battly-file-holders-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
    const game = join(root, "Battly's edición & $(unused)");
    const bin = join(game, 'runtime', 'java', 'bin');
    const file = join(bin, 'ucrtbase.dll');
    const renamed = join(bin, 'renamed.dll');
    const other = join(root, 'other');
    await mkdir(bin, { recursive: true });
    await mkdir(other);
    await writeFile(file, 'fixture');
    await symlink(bin, join(other, 'bin'), 'junction');

    const holder = childProcess.spawn(
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
          $ErrorActionPreference = 'Stop'
          $file = [IO.File]::Open($env:TEST_FILE, 'Open', 'Read', 'Read')
          try {
            [Console]::WriteLine('ready')
            [void][Console]::ReadLine()
          } finally { $file.Dispose() }
        `,
      ],
      { windowsHide: true, env: { ...process.env, TEST_FILE: file } },
    );
    const exited = once(holder, 'exit');
    try {
      const [ready] = await Promise.race([once(holder.stdout, 'data'), exited]);
      assert.equal(String(ready).trim(), 'ready');
      await assert.rejects(rename(file, renamed), { code: /^(?:EPERM|EBUSY|EACCES)$/ });
      assert.deepEqual(await findWindowsFileHolders(file, [other, game]), ['powershell.exe']);
      assert.deepEqual(
        await findWindowsFileHolders(join(other, 'bin', basename(file)), [other]),
        [],
      );
      assert.deepEqual(await findWindowsFileHolders(bin, [game]), []);
      assert.deepEqual(await findWindowsFileHolders(renamed, [game]), []);
      assert.equal(holder.exitCode, null);
      await assert.rejects(rename(file, renamed), { code: /^(?:EPERM|EBUSY|EACCES)$/ });
      assert.equal(await readFile(file, 'utf8'), 'fixture');
    } finally {
      holder.stdin.end();
      await exited;
    }
    assert.deepEqual(await findWindowsFileHolders(file, [game]), []);
    await rename(file, renamed);
  },
);
