import { setTimeout as delay } from 'node:timers/promises';
import { BrowserWindow, desktopCapturer, session } from 'electron';
import { GameWindowInput } from './remote-game-input';

const liveInput = new Map<AbortSignal, { pid: number; input: GameWindowInput }>();
const sourceUrl = 'https://capture.invalid/minecraft';

export async function remoteGameFrame(pid: number, signal: AbortSignal): Promise<{ image: string }> {
  const input = new GameWindowInput(pid, signal);
  try {
    const handle = await input.handle();
    const sources = await desktopCapturer.getSources({
      types: ['window'], thumbnailSize: { width: 640, height: 360 }, fetchWindowIcons: false,
    });
    const thumbnail = sources.find(item => item.id.startsWith('window:' + handle + ':'))?.thumbnail;
    if (!thumbnail || thumbnail.isEmpty() || await input.handle() !== handle) {throw new Error('remote_game_unavailable');}
    signal.throwIfAborted();
    return { image: 'data:image/jpeg;base64,' + thumbnail.toJPEG(48).toString('base64') };
  } finally { input.close(); }
}

export async function remoteGameTap(pid: number, action: unknown, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const live = liveInput.get(signal);
  if (!live || live.pid !== pid) {throw new Error('remote_stream_inactive');}
  await live.input.tap(action);
}

async function startVideo(): Promise<void> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ audio: false, video: { frameRate: 12 } });
  const video = document.querySelector('video')!;
  video.srcObject = stream;
  await video.play();
}

// This runs inside a sandboxed renderer that receives one window-only video track.
function nextFrame(): string {
  const video = document.querySelector('video')!;
  const track = (video.srcObject as MediaStream).getVideoTracks()[0];
  if (!track || track.readyState !== 'live') {throw Error('remote_game_unavailable');}
  // The track keeps decoding in a hidden Electron window while rVFC is throttled
  // to around 1 Hz. Sample only newly decoded frames from the main-process clock.
  const frame = String(video.getVideoPlaybackQuality().totalVideoFrames);
  if (frame === '0' || frame === video.dataset.lastFrame) {return '';}
  video.dataset.lastFrame = frame;
  const canvas = document.querySelector('canvas')!;
  const scale = Math.min(1, 960 / video.videoWidth, 540 / video.videoHeight);
  let width = Math.round(video.videoWidth * scale), height = Math.round(video.videoHeight * scale);
  if (!width || !height) {return '';}
  for (let attempt = 0; attempt < 3; attempt++) {
    canvas.width = width; canvas.height = height;
    canvas.getContext('2d', { alpha: false })!.drawImage(video, 0, 0, width, height);
    const jpeg = canvas.toDataURL('image/jpeg', 0.62);
    if (jpeg.length < 63000) {return jpeg;}
    width = Math.floor(width * 0.72); height = Math.floor(height * 0.72);
  }
  return '';
}

export async function streamMinecraft(
  pid: number, stillRunning: () => boolean, signal: AbortSignal, publish: (data: unknown) => void,
): Promise<void> {
  if (liveInput.size) {throw new Error('remote_stream_busy');}
  const input = new GameWindowInput(pid, signal);
  liveInput.set(signal, { pid, input });
  const partition = session.fromPartition('battly-game-support');
  let recorder: BrowserWindow | undefined, prepared = false, disposed = false;
  const close = (): void => {
    if (disposed) {return;}
    disposed = true;
    signal.removeEventListener('abort', close);
    if (recorder && !recorder.isDestroyed()) {recorder.destroy();}
    if (prepared) {
      partition.setDisplayMediaRequestHandler(null);
      partition.protocol.unhandle('https');
    }
    input.close();
    liveInput.delete(signal);
  };
  signal.addEventListener('abort', close, { once: true });
  const startup = setTimeout(close, 12000);
  try {
    const handle = await input.handle();
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
    const source = sources.find(item => item.id.startsWith('window:' + handle + ':'));
    if (!source || !stillRunning() || disposed || await input.handle() !== handle) {throw Error('remote_game_unavailable');}
    signal.throwIfAborted();
    partition.protocol.handle('https', request => request.url === sourceUrl
      ? new Response('<!doctype html><meta charset=utf-8><video muted autoplay></video><canvas></canvas>', {
          headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; media-src blob:" },
        }) : new Response(null, { status: 404 }));
    prepared = true;
    recorder = new BrowserWindow({ show: false, skipTaskbar: true, focusable: false, width: 960, height: 540,
      webPreferences: { session: partition, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    recorder.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    recorder.webContents.on('will-navigate', event => event.preventDefault());
    partition.setDisplayMediaRequestHandler((request, accept) => {
      if (!disposed && !signal.aborted && stillRunning() && request.frame === recorder?.webContents.mainFrame &&
          request.frame.url === sourceUrl && request.videoRequested && !request.audioRequested) {accept({ video: source });}
      else {accept({});}
    });
    const contents = recorder.webContents;
    await recorder.loadURL(sourceUrl);
    await contents.executeJavaScript('(' + startVideo.toString() + ')()', true);
    const pump = async (): Promise<void> => {
      try {
        while (!disposed && stillRunning()) {
          const sampledAt = performance.now();
          const image: unknown = await contents.executeJavaScript('(' + nextFrame.toString() + ')()');
          if (disposed || !stillRunning()) {break;}
          if (typeof image === 'string' && image && image.length < 63000) {publish({ image });}
          await delay(Math.max(1, 84 - (performance.now() - sampledAt)), undefined, { signal });
        }
      } catch { /* Closing or losing the selected game ends this capture. */ }
      finally {
        if (!disposed) {publish({ ended: true });}
        close();
      }
    };
    void pump();
  } catch (error) {
    close();
    if (signal.aborted) {throw error;}
    throw new Error('remote_game_unavailable', { cause: error });
  } finally { clearTimeout(startup); }
}
