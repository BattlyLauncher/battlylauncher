import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

function localPath(value: string): string | undefined {
  if (value.length > 4096 || !/^[a-z]:[\\/]/i.test(value)) {
    return;
  }
  const parts = value.slice(3).split(/[\\/]+/);
  for (const part of parts) {
    if (
      /[:*?"<>|\p{Cc}]|[. ]$/u.test(part) ||
      /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)
    ) {
      return;
    }
  }
  return win32.normalize(value).replace(/\\$/, '');
}

function gameFile(target: string, allowedRoots: readonly string[]): string | undefined {
  const file = localPath(target);
  if (!file || /[\\/]$/.test(target)) {
    return;
  }
  for (const raw of allowedRoots) {
    const root = localPath(raw);
    if (
      root &&
      root.length > 3 &&
      file.slice(0, root.length + 1).toLowerCase() === root.toLowerCase() + '\\'
    ) {
      return root + file.slice(root.length);
    }
  }
}

// Keep the target out of PowerShell source and command lines. Validate each path component
// in the bounded helper before registering the single file with Windows Restart Manager.
const probe = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class BattlyFileHolders {
    // RM_UNIQUE_PROCESS starts with a DWORD and a DWORD-aligned FILETIME.
    [StructLayout(LayoutKind.Sequential, Pack = 4, CharSet = CharSet.Unicode)]
    struct ProcessInfo {
        public uint pid;
        public long started;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 257)] public string app;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string service;
        public uint type, status, session, restartable;
    }
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int RmStartSession(out uint session, uint flags, StringBuilder key);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int RmRegisterResources(uint session, uint count, string[] paths,
        uint apps, IntPtr processes, uint services, IntPtr names);
    [DllImport("rstrtmgr.dll")]
    static extern int RmGetList(uint session, out uint needed, ref uint count,
        [Out] ProcessInfo[] results, out uint rebootReasons);
    [DllImport("rstrtmgr.dll")]
    static extern int RmEndSession(uint session);
    [DllImport("kernel32.dll")]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")]
    static extern bool GetProcessTimes(IntPtr handle, out long started, out long end,
        out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr handle, uint flags, StringBuilder name, ref int length);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static void PrintName(ProcessInfo process) {
        const uint QueryLimitedInformation = 0x1000;
        IntPtr handle = OpenProcess(QueryLimitedInformation, false, process.pid);
        if (handle == IntPtr.Zero) return;
        try {
            long started, end, kernel, user;
            if (!GetProcessTimes(handle, out started, out end, out kernel, out user)
                || started != process.started) return; // A PID can be reused.
            int length = 4096;
            var name = new StringBuilder(length);
            if (QueryFullProcessImageName(handle, 0, name, ref length))
                Console.WriteLine(Path.GetFileName(name.ToString()));
        } finally { CloseHandle(handle); }
    }

    public static void Inspect(string file) {
        string current = Path.GetPathRoot(file);
        var type = new DriveInfo(current).DriveType;
        if (type != DriveType.Fixed && type != DriveType.Removable) return;
        foreach (var part in file.Substring(current.Length).Split('\\')) {
            current = Path.Combine(current, part);
            var attributes = File.GetAttributes(current);
            if ((attributes & FileAttributes.ReparsePoint) != 0) return;
            if (current == file && (attributes & FileAttributes.Directory) != 0) return;
        }
        uint session;
        if (RmStartSession(out session, 0, new StringBuilder(33)) != 0) return;
        try {
            if (RmRegisterResources(session, 1, new[] { file }, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0) return;
            uint needed, reasons, count = 128;
            var results = new ProcessInfo[count];
            if (RmGetList(session, out needed, ref count, results, out reasons) != 0) return;
            for (int i = 0; i < count; ++i) PrintName(results[i]);
        } finally { RmEndSession(session); }
    }
}
'@
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[BattlyFileHolders]::Inspect($env:BATTLY_LOCK_TARGET)
`;

async function runProbe(script: string, file: string, since?: number): Promise<string> {
  try {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const cwd = win32.join(systemRoot, 'System32');
    const shell = win32.join(cwd, 'WindowsPowerShell', 'v1.0');
    return await new Promise<string>((resolve) => {
      const child = execFile(
        win32.join(shell, 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          // Avoid a cold module discovery scan for Add-Type and Select-Object.
          String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop` +
            '\n' +
            script,
        ],
        {
          cwd,
          // Supply Windows' profile and module locations without passing launcher
          // credentials, custom PowerShell modules or user-controlled search paths.
          env: {
            SystemRoot: systemRoot,
            windir: systemRoot,
            SystemDrive: win32.parse(systemRoot).root.slice(0, 2),
            ComSpec: win32.join(cwd, 'cmd.exe'),
            Path: [cwd, systemRoot, shell].join(';'),
            PSModulePath: win32.join(shell, 'Modules'),
            ProgramData: process.env.ProgramData,
            ProgramFiles: process.env.ProgramFiles,
            USERPROFILE: process.env.USERPROFILE,
            LOCALAPPDATA: process.env.LOCALAPPDATA,
            APPDATA: process.env.APPDATA,
            TEMP: process.env.TEMP,
            TMP: process.env.TMP,
            BATTLY_LOCK_TARGET: file,
            BATTLY_BLOCK_SINCE: since?.toString(),
          },
          windowsHide: true,
          timeout: 3000,
          maxBuffer: 16384,
          encoding: 'utf8',
        },
        (error, stdout) => resolve(error ? '' : stdout),
      );
      child.stdin?.end();
    });
  } catch {
    // Neither unavailable event logs nor a timed-out probe should hide the original error.
    return '';
  }
}

export async function findWindowsFileHolders(
  target: string,
  allowedRoots: readonly string[],
): Promise<string[]> {
  const file = gameFile(target, allowedRoots);
  if (process.platform !== 'win32' || !file) {
    return [];
  }
  const stdout = await runProbe(probe, file);
  const names = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. ()+-]{0,91}\.exe$/iu.test(line)) {
      names.set(line.toLowerCase(), line);
    }
  }
  return [...names.values()].slice(0, 5);
}

// Only enforcement events qualify. Compare the affected path, never another
// process in the event or the localized message. Only the matching ID leaves PS.
const policyProbe = String.raw`
$ErrorActionPreference = 'Stop'
$start = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:BATTLY_BLOCK_SINCE).LocalDateTime
$target = $env:BATTLY_LOCK_TARGET
$filters = @(
  @{ LogName='Microsoft-Windows-Windows Defender/Operational'; ID=1121,1123; StartTime=$start },
  @{ LogName='Microsoft-Windows-AppLocker/EXE and DLL'; ID=8004; StartTime=$start }
)
foreach ($filter in $filters) {
  try {
    foreach ($event in (Get-WinEvent -FilterHashtable $filter -MaxEvents 16 -ErrorAction Stop)) {
      [xml]$record = $event.ToXml()
      if ($event.Id -eq 8004) {
        $path = [string]$record.Event.UserData.RuleAndFileData.FilePath
        $path = $path.Replace('%OSDRIVE%', [IO.Path]::GetPathRoot($env:SystemRoot).TrimEnd('\'))
      } else {
        $path = [string]($record.Event.EventData.Data | Where-Object { $_.Name -eq 'Path' } | Select-Object -First 1).'#text'
      }
      if ($path -and $path -ieq $target) {
        [Console]::WriteLine($event.Id)
        return
      }
    }
  } catch { continue }
}
`;

export async function windowsBlockPolicy(
  target: string,
  launchStartedAt: number,
  // Java may be selected outside the game, but its path must originate in the
  // observed spawn. File operations from an error must stay in the game root.
  gameRoots?: readonly string[],
): Promise<'Microsoft Defender' | 'AppLocker' | undefined> {
  const file = gameRoots ? gameFile(target, gameRoots) : localPath(target);
  if (process.platform !== 'win32' || !file || !Number.isSafeInteger(launchStartedAt)) {
    return;
  }
  const since = Math.max(launchStartedAt, Date.now() - 15_000);
  const event = (await runProbe(policyProbe, file, since)).trim();
  if (event === '8004') {
    return 'AppLocker';
  }
  if (event === '1121' || event === '1123') {
    return 'Microsoft Defender';
  }
}
