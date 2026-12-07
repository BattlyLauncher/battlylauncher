import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { win32 } from 'node:path';
import { createInterface } from 'node:readline';

const keys = new Map([
  ['forward', 0x57], ['back', 0x53], ['left', 0x41], ['right', 0x44],
  ['jump', 0x20], ['inventory', 0x45], ['escape', 0x1b],
]);

function inputCommand(action: unknown): string {
  if (action === 'focus') {return 'F';}
  const key = typeof action === 'string' ? keys.get(action) : undefined;
  if (key !== undefined) {return 'K ' + key;}
  if (action && typeof action === 'object' && 'x' in action && 'y' in action &&
      typeof action.x === 'number' && typeof action.y === 'number' &&
      [action.x, action.y].every(n => Number.isInteger(n) && n >= 0 && n <= 1000)) {
    return `${'move' in action && action.move === true ? 'M' : 'C'} ${action.x} ${action.y}`;
  }
  throw new Error('remote_game_invalid_action');
}

// Keep window lookup and input in one process during the stream. Each tap validates
// the HWND against the tracked process and the foreground window before posting.
const script = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public class BattlyGameWindow {
 public delegate bool Each(IntPtr h, IntPtr state);
 [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
 [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
 [StructLayout(LayoutKind.Sequential)] public struct CursorInfo { public int Size, Flags; public IntPtr Handle; public Point Position; }
 [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr param);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder name,int len);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h,int command);
 [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
 [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
 [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint which);
 [DllImport("user32.dll")] static extern uint MapVirtualKey(uint key,uint type);
 [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h,uint msg,IntPtr w,IntPtr l);
 [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out Rect bounds);
 [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out Rect bounds);
 [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h,ref Point p);
 [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h,int attr,out Rect r,int len);
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
 static uint Owner(IntPtr h) { uint pid; GetWindowThreadProcessId(h,out pid); return pid; }
 public static IntPtr Find(uint pid,IntPtr fallback) {
   IntPtr result=IntPtr.Zero;
   EnumWindows((h,unused)=>{
     if (Owner(h)!=pid || !IsWindowVisible(h)) return true;
     StringBuilder name=new StringBuilder(160); GetClassName(h,name,160);
     if (name.ToString().StartsWith("GLFW") || name.ToString().StartsWith("LWJGL")) { result=h; return false; }
     return true;
   },IntPtr.Zero);
   return result!=IntPtr.Zero ? result : Owner(fallback)==pid && IsWindowVisible(fallback) ? fallback : IntPtr.Zero;
 }
 static bool Foreground(IntPtr h,uint pid) { return Owner(h)==pid && GetAncestor(GetForegroundWindow(),2)==h; }
 public static bool Focus(IntPtr h,uint pid) {
   if (Owner(h)!=pid) return false;
   if (Foreground(h,pid)) return true;
   if (IsIconic(h)) ShowWindowAsync(h,9);
   for (int attempt=0;attempt<3 && Owner(h)==pid;attempt++) {
     SetForegroundWindow(h);
     Thread.Sleep(65);
     if (Foreground(h,pid)) return true;
   }
   return false;
 }
 public static bool Key(IntPtr h,uint pid,uint key) {
   if (!Foreground(h,pid)) return false;
   int state=1 | (int)(MapVirtualKey(key,0)<<16);
   if (!PostMessage(h,0x100,(IntPtr)key,(IntPtr)state)) return false;
   Thread.Sleep(80);
   return Owner(h)==pid && PostMessage(h,0x101,(IntPtr)key,(IntPtr)(state | unchecked((int)0xc0000000)));
 }
 public static int PointAt(IntPtr h,uint pid,int x,int y,bool click) {
   if (!Foreground(h,pid)) return 3;
   Rect win,client;
   if (DwmGetWindowAttribute(h,9,out win,Marshal.SizeOf(typeof(Rect)))!=0 && !GetWindowRect(h,out win)) return 0;
   if (!GetClientRect(h,out client)) return 0;
   Point screen=new Point { X=win.Left+(int)Math.Round((win.Right-win.Left-1)*x/1000.0),Y=win.Top+(int)Math.Round((win.Bottom-win.Top-1)*y/1000.0) };
   Point p=screen;
   if (!ScreenToClient(h,ref p) || p.X<0 || p.Y<0 || p.X>=client.Right || p.Y>=client.Bottom) return 2;
   CursorInfo cursor=new CursorInfo { Size=Marshal.SizeOf(typeof(CursorInfo)) };
   bool visible=GetCursorInfo(ref cursor) && (cursor.Flags & 1)!=0;
   if (!click && !visible) return 1;
   if (!Foreground(h,pid) || GetAncestor(WindowFromPoint(screen),2)!=h) return 3;
   if (visible && !SetCursorPos(screen.X,screen.Y)) return 0;
   if (!click) return 1;
   IntPtr pos=(IntPtr)((p.X & 65535) | (p.Y<<16));
   if (!PostMessage(h,0x200,IntPtr.Zero,pos) || !PostMessage(h,0x201,(IntPtr)1,pos)) return 0;
   Thread.Sleep(65);
   return Owner(h)==pid && PostMessage(h,0x202,IntPtr.Zero,pos) ? 1 : 0;
 }
}
'@
try { [void][BattlyGameWindow]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch {}
$p=Get-Process -Id __PID__
while ($null -ne ($line=[Console]::ReadLine())) {
  $fields=$line.Split(' ')
  try {
    if ($p.HasExited) { break }
    $p.Refresh()
    $h=[BattlyGameWindow]::Find(__PID__,$p.MainWindowHandle)
    $result='0'
    if ($h -ne [IntPtr]::Zero) {
      switch ($fields[1]) {
        H { $result=$h.ToInt64().ToString() }
        K { if ([BattlyGameWindow]::Key($h,__PID__,[uint32]$fields[2])) { $result='1' } }
        F { if ([BattlyGameWindow]::Focus($h,__PID__)) { $result='1' } }
        C { $result=[BattlyGameWindow]::PointAt($h,__PID__,[int]$fields[2],[int]$fields[3],$true).ToString() }
        M { $result=[BattlyGameWindow]::PointAt($h,__PID__,[int]$fields[2],[int]$fields[3],$false).ToString() }
      }
    }
    [Console]::WriteLine($fields[0]+':'+$result)
  } catch { [Console]::WriteLine($fields[0]+':0') }
}
`;

export class GameWindowInput {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, (line: string) => void>();
  #seq = 0;
  #closed = false;
  constructor(pid: number, signal: AbortSignal) {
    if (process.platform !== 'win32') {throw new Error('remote_game_windows_only');}
    if (!Number.isSafeInteger(pid) || pid <= 0) {throw new Error('remote_game_unavailable');}
    signal.throwIfAborted();
    const shell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    this.#child = spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script.replaceAll('__PID__', String(pid)), 'utf16le').toString('base64')], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#child.stderr.resume();
    this.#child.stdin.on('error', () => this.close());
    createInterface({ input: this.#child.stdout }).on('line', line => {
      const match = /^(\d+):(\d+)$/.exec(line);
      if (match) {this.#pending.get(Number(match[1]))?.(match[2]);}
    });
    const abort = (): void => this.close();
    signal.addEventListener('abort', abort, { once: true });
    const closed = (): void => {
      signal.removeEventListener('abort', abort);
      this.close();
    };
    this.#child.once('error', closed);
    this.#child.once('close', closed);
  }
  close(): void {
    if (this.#closed) {return;}
    this.#closed = true;
    this.#child.kill();
    for (const complete of this.#pending.values()) {complete('0');}
  }
  async #command(command: string): Promise<string> {
    if (this.#closed || this.#pending.size > 3) {throw new Error('remote_game_unavailable');}
    const id = ++this.#seq;
    return new Promise(resolve => {
      const timeout = setTimeout(() => this.close(), 5000);
      this.#pending.set(id, line => {
        clearTimeout(timeout);
        this.#pending.delete(id);
        resolve(line);
      });
      this.#child.stdin.write(id + ' ' + command + '\n');
    });
  }
  async handle(): Promise<string> {
    const handle = await this.#command('H');
    if (handle === '0') {throw new Error('remote_game_unavailable');}
    return handle;
  }
  async tap(action: unknown): Promise<void> {
    const result = await this.#command(inputCommand(action));
    if (result === '2') {throw new Error('remote_game_outside_client');}
    if (result !== '1') {throw new Error(action === 'focus' ? 'remote_focus_blocked' : 'remote_game_focus_required');}
  }
}
