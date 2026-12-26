import { randomUUID } from 'node:crypto';
import { BrowserWindow, type WebContents, type IpcMainEvent } from 'electron';
import { desktopChannels } from '../../shared/desktop-api';
import { supportLauncherAction, supportPanel, type SupportLauncherSnapshot, type SupportPanel } from '../../shared/social/support-launcher';

const active = new Map<AbortSignal, (action: unknown) => Promise<void>>();

export async function navigateSupportLauncher(action: unknown, signal: AbortSignal): Promise<void> {
  const request = active.get(signal);
  if (!request) {throw new Error('remote_stream_inactive');}
  return request(action);
}

export async function streamLauncher(
  contents: WebContents, signal: AbortSignal, publish: (data: unknown) => void, shareImage = false,
): Promise<void> {
  signal.throwIfAborted();
  if (active.size) {throw new Error('remote_stream_busy');}
  const id = randomUUID();
  let visibility: SupportPanel | '' = '';
  let visibleView = '';
  let revision = 0;
  let frameNumber = 0;
  const frames = new Map<number, { panel: SupportPanel; revision: number; at: number }>();
  let timer: ReturnType<typeof setTimeout>;
  let inspection = '';
  const replies = new Map<string, (error?: string) => void>();
  const wait = (request: string, send: () => void): Promise<void> => new Promise((resolve, reject) => {
    const finish = (error?: string): void => {
      clearTimeout(timer);
      replies.delete(request);
      if (error) {reject(Error(error));} else {resolve();}
    };
    const timer = setTimeout(() => finish('remote_launcher_unavailable'), 3500);
    replies.set(request, finish);
    try { send(); } catch { finish('remote_launcher_unavailable'); }
  });
  const update = (event: IpcMainEvent, message: {
    id?: unknown; snapshot?: Partial<SupportLauncherSnapshot>; request?: unknown; error?: unknown;
  }): void => {
    if (!message || signal.aborted || event.senderFrame !== contents.mainFrame || message.id !== id) {return;}
    const snapshot = message.snapshot;
    if (!snapshot || snapshot.panel !== null && !supportPanel(snapshot.panel) || !Array.isArray(snapshot.items)) {return;}
    const view = snapshot.panel && !snapshot.transfer ? snapshot.panel : '';
    const viewKey = view && snapshot.detail ? view + ':detail' : view;
    visibility = view;
    if (viewKey !== visibleView) {
      visibleView = viewKey;
      revision++;
      // A shared-to-shared transition invalidates input, but can keep the last safe image.
      if (!view) {publish({ clearImage: true });}
    }
    if (message.request === inspection) {
      replies.get(inspection)?.();
      return;
    }
    const items = snapshot.panel ? snapshot.items.filter(item => typeof item === 'string').slice(0, 24).map(item => item.slice(0, 120)) : [];
    const detail = snapshot.panel === 'mods' && snapshot.detail && typeof snapshot.detail.title === 'string' && typeof snapshot.detail.description === 'string'
      ? { title: snapshot.detail.title.slice(0, 120), description: snapshot.detail.description.slice(0, 450) } : undefined;
    const transfer = snapshot.panel === 'downloads' && snapshot.transfer && ['preparing','running','exited','failed','ready'].includes(snapshot.transfer.state)
      ? { state: snapshot.transfer.state, percent: Number.isFinite(snapshot.transfer.percent) ? Math.min(100, Math.max(0, Math.round(snapshot.transfer.percent!))) : null } : undefined;
    const catalogChoices = snapshot.panel === 'downloads' && Array.isArray(snapshot.catalogChoices) ? items.filter(value => snapshot.catalogChoices!.includes(value)) : undefined;
    publish({ panel: snapshot.panel, items, ...(transfer && { transfer }), ...(catalogChoices && { catalogChoices }), next: snapshot.next === true, previous: snapshot.previous === true, ...(detail && { detail }) });
    const error = message.error === 'remote_launcher_private' || message.error === 'remote_launcher_unavailable' ||
      message.error === 'remote_launcher_control_unavailable' ? message.error : undefined;
    replies.get(typeof message.request === 'string' ? message.request : id)?.(error);
  };
  let closed = false;
  const lost = (): void => {
    if (!closed && !signal.aborted) {publish({ ended: true });}
    cancel();
  };
  const cancel = (): void => {
    if (closed) {return;}
    closed = true;
    clearTimeout(timer);
    if (!contents.isDestroyed()) {contents.ipc.off(desktopChannels.supportMirrorUpdate, update);}
    contents.off('destroyed', lost);
    contents.off('render-process-gone', lost);
    contents.off('did-navigate', lost);
    signal.removeEventListener('abort', cancel);
    active.delete(signal);
    for (const complete of replies.values()) {complete('remote_stream_inactive');}
    if (!contents.isDestroyed()) {contents.send(desktopChannels.supportMirrorCommand, { id, type: 'stop' });}
  };
  contents.ipc.on(desktopChannels.supportMirrorUpdate, update);
  contents.once('destroyed', lost);
  contents.once('render-process-gone', lost);
  contents.once('did-navigate', lost);
  signal.addEventListener('abort', cancel, { once: true });
  active.set(signal, async action => {
    if (action === 'focus') {
      signal.throwIfAborted();
      const owner = BrowserWindow.fromWebContents(contents);
      if (!owner || !visibility) {throw Error('remote_launcher_private');}
      if (owner.isMinimized()) {owner.restore();}
      owner.show();
      owner.focus();
      if (!owner.isFocused()) {throw Error('remote_focus_blocked');}
      return;
    }
    if (!supportLauncherAction(action)) {throw Error('remote_launcher_invalid_action');}
    let panel: SupportPanel | undefined;
    if (typeof action === 'object' && 'pointer' in action) {
      const frame = frames.get(action.frame);
      if (!frame || frame.revision !== revision || frame.panel !== visibility || Date.now() - frame.at > 2000) {
        throw Error('remote_launcher_frame_expired');
      }
      panel = frame.panel;
    }
    const request = randomUUID();
    await wait(request, () => contents.send(desktopChannels.supportMirrorCommand, { id, type: 'navigate', action, request, panel }));
  });
  try {
    await wait(id, () => contents.send(desktopChannels.supportMirrorCommand, { id, type: 'start' }));
    if (shareImage) {
      const inspect = async () => {
        inspection = randomUUID();
        await wait(inspection, () => contents.send(desktopChannels.supportMirrorCommand, { id, type: 'inspect', request: inspection }));
      };
      let idle = 0;
      let lastImage = '';
      let lastRevision = -1;
      const capture = async (): Promise<void> => {
        const started = performance.now();
        try {
          if (!visibility) {return;}
          await inspect();
          if (!visibility || closed || signal.aborted) {return;}
          const currentRevision = revision;
          const image = await contents.capturePage(undefined, { stayHidden: true });
          await inspect();
          if (!visibility || currentRevision !== revision || closed || signal.aborted || image.isEmpty()) {return;}
          let width = Math.min(image.getSize().width, 960);
          while (width >= 320) {
            const data = image.resize({ width, quality: 'good' }).toJPEG(55).toString('base64');
            if (data.length < 62000) {
              if (lastRevision === revision && lastImage === data && idle < 9) {idle++; break;}
              idle = 0;
              lastImage = data;
              lastRevision = revision;
              const frame = ++frameNumber;
              frames.set(frame, { panel: visibility, revision, at: Date.now() });
              frames.delete(frame - 18);
              publish({ image: 'data:image/jpeg;base64,' + data, frame });
              break;
            }
            width = Math.floor(width * 0.75);
          }
        } catch { lastImage = ''; if (!closed && !signal.aborted) {publish({ clearImage: true });} }
        finally {
          if (!closed && !signal.aborted) {
            // Budget capture and encoding inside the frame interval. Never queue captures.
            const interval = !visibility ? 500 : idle > 2 ? 120 : 1000 / 24;
            timer = setTimeout(() => { void capture(); }, Math.max(4, interval - (performance.now() - started)));
          }
        }
      };
      void capture();
    }
  } catch (error) { cancel(); throw error; }
}
