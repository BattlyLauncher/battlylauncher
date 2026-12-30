import { BrowserWindow, screen } from 'electron';
import { join } from 'node:path';

type Prompt = { message: string; detail: string; cancel: string; allow: string };

// Only the player can answer. This local window has no preload, IPC endpoints
// or input bridge from Minecraft, even if the overlay itself is offscreen.
export async function askCaptureConsent(
  owner: BrowserWindow,
  prompt: Prompt,
  signal: AbortSignal,
): Promise<boolean> {
  if (owner.isDestroyed() || signal.aborted) {
    return false;
  }
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const width = Math.min(workArea.width, 480);
  const win = new BrowserWindow({
    title: 'Battly',
    show: false,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    width,
    height: Math.min(390, workArea.height),
    useContentSize: true,
    backgroundColor: '#0e1929',
    autoHideMenuBar: true,
    webPreferences: {
      partition: 'play-consent',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
    },
  });
  const wc = win.webContents;
  const close = () => {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  };
  win.setAlwaysOnTop(true, 'screen-saver');
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.on('before-input-event', (event, key) => {
    if (key.type === 'keyDown' && key.key === 'Escape') {
      event.preventDefault();
      close();
    }
  });
  owner.once('closed', close);
  signal.addEventListener('abort', close, { once: true });
  const timeout = setTimeout(close, 60000);
  try {
    const closed = new Promise<false>((resolve) => win.once('closed', () => resolve(false)));
    await win.loadFile(join(__dirname, '../../renderer/capture-consent.html'));
    // Keep localized labels as text and fit the window before it becomes visible.
    const height: unknown = await wc.executeJavaScript(`(async (labels) => {
      for (const [id,label] of Object.entries(labels)) document.getElementById(id).textContent=label;
      document.querySelector('section').dir='auto';
      await document.fonts.ready;
      return Math.ceil(document.querySelector('main').getBoundingClientRect().height);
    })(${JSON.stringify({ question: prompt.message, description: prompt.detail, cancel: prompt.cancel, allow: prompt.allow })})`);
    if (
      win.isDestroyed() ||
      signal.aborted ||
      typeof height !== 'number' ||
      !Number.isFinite(height)
    ) {
      return false;
    }
    const h = Math.min(height, workArea.height);
    win.setBounds({
      width,
      height: h,
      x: Math.round(workArea.x + (workArea.width - width) / 2),
      y: Math.round(workArea.y + (workArea.height - h) / 2),
    });
    const decision: Promise<unknown> = wc.executeJavaScript(`new Promise(resolve=>{
      document.getElementById('cancel').onclick=()=>resolve(false);
      document.getElementById('allow').onclick=event=>resolve(event.isTrusted && document.hasFocus());
      document.getElementById('cancel').focus();
    })`);
    win.show();
    return (
      (await Promise.race([closed, decision])) === true &&
      !signal.aborted &&
      !win.isDestroyed() &&
      win.isFocused() &&
      !owner.isDestroyed()
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', close);
    owner.removeListener('closed', close);
    close();
  }
}
