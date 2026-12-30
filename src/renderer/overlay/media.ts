import { phrase } from './ui';
import type { ClipEntry, VoiceSignalData } from '../../shared/social/play-overlay';
import { ClipBuffer } from './webm';
import {
  node,
  button,
  iconButton,
  label,
  hint,
  note,
  line,
  wrap,
  section,
  raw,
  ic,
  report,
  attempt,
  type Surface,
  type Widget,
} from './ui';

export function mediaPanels(ui: Surface) {
  let gallery: HTMLElement, streamBody: HTMLElement;
  let list: ClipEntry[] | undefined,
    request = 0,
    source: MediaStream | undefined,
    acquiring = false;
  let recording: MediaRecorder | undefined,
    writer = Promise.resolve(),
    generation = 0;
  let thumbnails: IntersectionObserver | undefined;
  let watching = '',
    room = '',
    confirming = '',
    elapsed: HTMLElement | undefined,
    preview: HTMLVideoElement | undefined;
  const status = ui.info.media,
    buffer = new ClipBuffer();
  const peers = new Map<
    string,
    { pc: RTCPeerConnection; pending: RTCIceCandidateInit[]; publishing: boolean }
  >();
  const broadcasters = new Map<string, string>();
  const viewer = node('video', 'video');
  viewer.autoplay = true;
  viewer.muted = true;
  viewer.playsInline = true;
  viewer.disablePictureInPicture = true;
  const noCapture =
    'No se ha podido identificar la ventana de Minecraft. Vuelve a abrir la partida en modo ventana.';
  const send = (to: string, signal: VoiceSignalData) =>
    ui.relay({ type: 'screen-signal', signal }, to);
  function drop(id: string) {
    const peer = peers.get(id);
    if (peer) {
      peer.pc.onconnectionstatechange = null;
      peer.pc.close();
      peers.delete(id);
    }
    if (id === watching) {
      watching = '';
      viewer.srcObject = null;
    }
  }
  function stopWatching() {
    if (!watching) {
      return;
    }
    void ui.relay({ type: 'watch', watching: false }, watching).catch(() => {});
    drop(watching);
  }
  function peerFor(id: string, publishing: boolean) {
    const existing = peers.get(id);
    if (existing) {
      return existing;
    }
    const pc = new RTCPeerConnection({ iceServers: ui.info.roomIce ?? [] });
    const peer = { pc, pending: [] as RTCIceCandidateInit[], publishing };
    peers.set(id, peer);
    pc.onicecandidate = (event) => {
      if (!event.candidate || peers.get(id) !== peer) {
        return;
      }
      const c = event.candidate;
      void send(id, {
        type: 'candidate',
        candidate: c.candidate,
        sdpMid: c.sdpMid,
        sdpMLineIndex: c.sdpMLineIndex,
        usernameFragment: c.usernameFragment ?? undefined,
      }).catch(() => drop(id));
    };
    pc.onconnectionstatechange = () => {
      if (peers.get(id) !== peer) {
        return;
      }
      if (['failed', 'closed'].includes(pc.connectionState)) {
        drop(id);
        ui.toast('La conexión de vídeo se ha cerrado.');
      }
      if (ui.visible('stream')) {
        renderStream();
      }
    };
    pc.ontrack = (event) => {
      if (watching !== id || publishing || event.track.kind !== 'video') {
        event.track.stop();
        return;
      }
      viewer.srcObject = new MediaStream([event.track]);
      void viewer.play().catch(() => {});
    };
    return peer;
  }
  async function publish(to: string) {
    if (!status.sharing || !source || peers.has(to)) {
      return;
    }
    const { pc } = peerFor(to, true);
    const track = source.getVideoTracks()[0];
    pc.addTransceiver(track, {
      direction: 'sendonly',
      streams: [source],
      sendEncodings: [{ maxBitrate: 2200000, maxFramerate: 24 }],
    });
    await pc.setLocalDescription(await pc.createOffer());
    if (status.sharing) {
      await send(to, { type: 'offer', sdp: pc.localDescription!.sdp });
    }
  }
  async function signal(from: string, s: VoiceSignalData) {
    const peer = peers.get(from);
    if (!peer || (peer.publishing && !status.sharing) || (!peer.publishing && watching !== from)) {
      return;
    }
    const { pc, pending } = peer;
    if (s.type === 'candidate') {
      const c: RTCIceCandidateInit = {
        candidate: s.candidate,
        sdpMLineIndex: s.sdpMLineIndex,
        sdpMid: s.sdpMid,
        usernameFragment: s.usernameFragment,
      };
      if (!pc.remoteDescription) {
        if (pending.length < 48) {
          pending.push(c);
        }
        return;
      }
      await pc.addIceCandidate(c);
      return;
    }
    if (!s.sdp || s.type !== (peer.publishing ? 'answer' : 'offer')) {
      return;
    }
    await pc.setRemoteDescription({ type: peer.publishing ? 'answer' : 'offer', sdp: s.sdp });
    for (const c of pending.splice(0)) {
      await pc.addIceCandidate(c);
    }
    if (!peer.publishing) {
      await pc.setLocalDescription(await pc.createAnswer());
      await send(from, { type: 'answer', sdp: pc.localDescription!.sdp });
    }
  }
  async function acquire(kind: 'record' | 'screenshot' | 'share') {
    if (acquiring) {
      throw new Error('Hay otra captura en curso.');
    }
    acquiring = true;
    try {
      if (!ui.info.canCapture) {
        throw new Error(noCapture);
      }
      if (!(await ui.call('authorize', { kind, reuse: !!source?.active }))) {
        return;
      }
      if (source?.active) {
        return source;
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 24, max: 30 },
          width: { ideal: 1280, max: 1920 },
          height: { ideal: 720, max: 1080 },
        },
        audio: false,
      });
      source = stream;
      stream.getVideoTracks()[0].addEventListener(
        'ended',
        () => {
          if (source === stream) {
            stopShare();
            stopRecording();
            release();
            ui.toast('La ventana de Minecraft ha dejado de estar disponible.', true);
          }
        },
        { once: true },
      );
      return stream;
    } catch (error) {
      if (error instanceof DOMException) {
        throw new Error(
          'No se pudo capturar Minecraft. Comprueba los permisos y vuelve a intentarlo en modo ventana.',
          { cause: error },
        );
      }
      throw error;
    } finally {
      acquiring = false;
    }
  }
  function release() {
    if (status.recording || status.sharing) {
      return;
    }
    const old = source;
    source = undefined;
    old?.getTracks().forEach((t) => t.stop());
    if (preview) {
      preview.srcObject = null;
    }
  }
  async function reload() {
    const token = ++request;
    const entries = await ui.call('gallery');
    if (request !== token) {
      return;
    }
    list = entries;
    if (ui.visible('gallery')) {
      renderGallery();
    }
  }
  async function save(data: Uint8Array, movie: boolean) {
    await ui.call('saveMedia', { data, movie });
    ui.toast(movie ? 'Clip guardado.' : 'Captura guardada.', true);
    if (ui.visible('gallery')) {
      await reload();
    }
  }
  async function screenshot() {
    const stream = await acquire('screenshot');
    if (!stream) {
      return;
    }
    const video = node('video');
    video.muted = true;
    video.srcObject = stream;
    try {
      await Promise.race([
        video.play(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(noCapture)), 4800)),
      ]);
      if (!video.videoWidth) {
        throw new Error(noCapture);
      }
      const canvas = node('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d')!.drawImage(video, 0, 0);
      const image = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error(noCapture))), 'image/png'),
      );
      await save(new Uint8Array(await image.arrayBuffer()), false);
    } finally {
      video.srcObject = null;
      release();
    }
  }
  async function record() {
    if (status.recording) {
      return;
    }
    const stream = await acquire('record');
    if (!stream) {
      return;
    }
    const epoch = ++generation;
    try {
      const recorder = (recording = new MediaRecorder(stream, {
        mimeType: 'video/webm;codecs=vp8',
        videoBitsPerSecond: 3600000,
        videoKeyFrameIntervalDuration: 1000,
      } as MediaRecorderOptions));
      recorder.ondataavailable = ({ data }) => {
        if (!data.size || epoch !== generation) {
          return;
        }
        writer = writer
          .then(async () => {
            const bytes = await data.arrayBuffer();
            if (generation !== epoch) {
              return;
            }
            buffer.append(new Uint8Array(bytes));
            status.seconds = buffer.seconds;
          })
          .catch((e) => {
            stopRecording();
            report(e);
          });
      };
      recorder.onerror = () => {
        stopRecording();
        ui.toast('No se pudo grabar la partida.', true);
      };
      recorder.start(1000);
      status.recording = true;
      renderGallery();
      ui.toast('Clips activados. Solo se graba Minecraft, sin audio.', true);
    } catch (error) {
      release();
      throw error;
    }
  }
  function stopRecording() {
    generation++;
    if (recording && recording.state !== 'inactive') {
      recording.stop();
    }
    recording = undefined;
    buffer.reset();
    status.seconds = 0;
    status.recording = false;
    release();
    if (ui.visible('gallery')) {
      renderGallery();
    }
  }
  async function saveClip() {
    if (!status.recording) {
      throw new Error('Activa los clips en Capturas para guardar los últimos 30 segundos.');
    }
    await writer;
    await save(buffer.bytes(), true);
  }
  function stopShare() {
    if (status.sharing) {
      void ui.relay({ type: 'screen', available: false }).catch(() => {});
    }
    status.sharing = false;
    for (const [id, p] of peers) {
      if (p.publishing) {
        drop(id);
      }
    }
    release();
    if (ui.visible('stream')) {
      renderStream();
    }
  }
  async function startShare() {
    const active = ui.snapshot?.code;
    if (!active || ui.privateMode) {
      throw new Error('Para compartir, entra en una sala y desactiva el modo streamer.');
    }
    if (!(await acquire('share'))) {
      return;
    }
    try {
      if (active !== ui.snapshot?.code || ui.privateMode) {
        throw new Error('La sala ha cambiado.');
      }
      status.sharing = true;
      await ui.relay({ type: 'screen', available: true });
      ui.toast('Compartiendo solo la ventana de Minecraft.', true);
    } catch (e) {
      stopShare();
      throw e;
    }
    renderStream();
  }
  function renderStream() {
    const box = node('div', 'pad');
    streamBody.replaceChildren(box);
    if (!ui.snapshot?.code) {
      box.append(
        hint('Entra en una sala de Battly Worlds para compartir tu partida.'),
        button('Battly Worlds', () => ui.open('world'), 'f57d'),
      );
      return;
    }
    if (status.sharing) {
      preview ??= node('video', 'video');
      preview.srcObject = source ?? null;
      preview.muted = true;
      preview.autoplay = true;
      preview.disablePictureInPicture = true;
      box.append(
        preview,
        line(
          hint(
            phrase(
              'Compartiendo · {0} viendo',
              Array.from(peers.values()).filter(
                (p) => p.publishing && p.pc.connectionState === 'connected',
              ).length,
            ),
          ),
          button('Dejar de compartir', stopShare, 'f04d', 'danger'),
        ),
      );
    } else if (!watching) {
      if (ui.privateMode) {
        box.append(hint('Desactiva el modo streamer para compartir la partida.'));
      } else if (!ui.info.canCapture) {
        box.append(hint(noCapture));
      } else if (confirming === 'share') {
        box.append(
          note(
            'Los miembros de la sala podrán ver Minecraft, incluido el chat del juego. El audio y el escritorio quedan fuera.',
          ),
          wrap(
            button('Cancelar', () => {
              confirming = '';
              renderStream();
            }),
            button(
              'Compartir ahora',
              async () => {
                confirming = '';
                try {
                  await startShare();
                } finally {
                  if (!status.sharing && ui.visible('stream')) {
                    renderStream();
                  }
                }
              },
              'f03d',
              'accent',
            ),
          ),
        );
      } else {
        box.append(
          button(
            'Compartir ventana de Minecraft',
            () => {
              confirming = 'share';
              renderStream();
            },
            'f03d',
            'accent',
          ),
        );
      }
    }
    if (watching) {
      box.append(
        viewer,
        button(
          'Dejar de ver',
          () => {
            stopWatching();
            renderStream();
          },
          'f04d',
        ),
      );
    }
    if (!watching && !status.sharing) {
      const users = section(node('h3', '', 'En directo'));
      for (const [id, name] of broadcasters) {
        users.append(
          line(
            ui.face(name),
            label(ui.display(name)),
            button(
              'Ver partida',
              async () => {
                watching = id;
                peerFor(id, false);
                try {
                  await ui.relay({ type: 'watch', watching: true }, id);
                } catch (e) {
                  drop(id);
                  throw e;
                }
                renderStream();
              },
              'f04b',
            ),
          ),
        );
      }
      if (!broadcasters.size) {
        users.append(hint('Nadie comparte su partida ahora mismo.'));
      }
      box.append(users);
    }
  }
  function renderGallery() {
    thumbnails?.disconnect();
    const box = node('div', 'pad');
    gallery.replaceChildren(box);
    if (ui.info.canCapture) {
      box.append(button('Hacer captura', screenshot, 'f030', 'accent'));
      if (status.recording) {
        elapsed = raw(phrase('{0} s', status.seconds));
        box.append(
          line('Últimos segundos', elapsed),
          wrap(
            button('Guardar clip', saveClip, 'f0c7'),
            button('Parar', stopRecording, 'f04d', 'danger'),
          ),
        );
      } else if (confirming === 'record') {
        box.append(
          note(
            'Battly mantendrá hasta 30 segundos de vídeo de Minecraft en memoria mientras juegas. Solo se guarda el clip cuando lo pidas. No se graba audio.',
          ),
          wrap(
            button('Cancelar', () => {
              confirming = '';
              renderGallery();
            }),
            button(
              'Activar clips',
              async () => {
                confirming = '';
                try {
                  await record();
                } finally {
                  if (!status.recording && ui.visible('gallery')) {
                    renderGallery();
                  }
                }
              },
              'f03d',
              'accent',
            ),
          ),
        );
      } else {
        box.append(
          button(
            'Activar clips de 30 s',
            () => {
              confirming = 'record';
              renderGallery();
            },
            'f03d',
          ),
        );
      }
    } else {
      box.append(hint(noCapture));
    }
    box.append(
      section(line(node('h3', '', 'Galería local'), iconButton('Actualizar', 'f2f1', reload))),
    );
    if (ui.privateMode) {
      box.append(hint('Miniaturas ocultas en modo streamer.'));
      return;
    }
    if (!list) {
      box.append(hint('Cargando capturas…'));
      return;
    }
    if (!list.length) {
      box.append(hint('Las capturas y los clips guardados aparecerán aquí.'));
      return;
    }
    const obs = (thumbnails = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) {
            continue;
          }
          const el = e.target as HTMLImageElement;
          obs.unobserve(el);
          void ui
            .call('thumbnail', el.dataset.id!)
            .then((url) => {
              if (url) {
                el.src = url;
              }
            })
            .catch(() => {});
        }
      },
      { root: gallery, rootMargin: '85px' },
    ));
    for (const file of list) {
      const thumb = node('img', 'thumb');
      thumb.alt = '';
      thumb.dataset.id = file.name;
      const title = new Date(file.at).toLocaleString(language(), {
        dateStyle: 'short',
        timeStyle: 'short',
      });
      const item = button(title, () => ui.call('view', file.name), '', 'line');
      const size =
        file.bytes < 1048576
          ? Math.ceil(file.bytes / 1024) + ' KiB'
          : (file.bytes / 1048576).toFixed(1) + ' MiB';
      item.replaceChildren(file.movie ? ic('f03d') : thumb, label(title, size, true), ic('f35d'));
      box.append(item);
      if (!file.movie) {
        obs.observe(thumb);
      }
    }
    function language() {
      return document.documentElement.lang || 'es';
    }
  }
  function clearPeers() {
    stopWatching();
    broadcasters.clear();
    stopShare();
  }
  const stream: Widget = {
    retain: () =>
      !!(acquiring || source || watching || broadcasters.size || peers.size || recording),
    mount(el) {
      streamBody = el;
    },
    render: renderStream,
    world(ev) {
      if (ev.type === 'snapshot') {
        const code = ev.snapshot.code;
        if (code !== room) {
          room = code;
          clearPeers();
        }
        const present = new Set(ev.snapshot.participants.map((p) => p.userId));
        for (const id of peers.keys()) {
          if (!present.has(id)) {
            drop(id);
          }
        }
        for (const id of broadcasters.keys()) {
          if (!present.has(id)) {
            broadcasters.delete(id);
          }
        }
      }
      if (ev.type === 'closed') {
        clearPeers();
      }
    },
    message({ from, data }) {
      if (data.type === 'screen') {
        if (!data.available) {
          broadcasters.delete(from.userId);
          drop(from.userId);
        } else {
          broadcasters.set(from.userId, from.username);
          ui.toast(phrase('{0} comparte su partida.', ui.display(from.username)));
        }
        if (ui.visible('stream')) {
          renderStream();
        }
      }
      if (data.type === 'watch') {
        if (data.watching) {
          attempt(() => publish(from.userId));
        } else {
          drop(from.userId);
        }
      }
      if (data.type === 'screen-signal') {
        void signal(from.userId, data.signal).catch(() => drop(from.userId));
      }
    },
    receive(ev) {
      if (ev.type === 'connected' && !ev.value) {
        clearPeers();
      }
    },
    tick() {
      if (ui.privateMode && status.sharing) {
        stopShare();
      }
      if (elapsed) {
        elapsed.textContent = phrase('{0} s', status.seconds);
      }
    },
    dispose() {
      clearPeers();
      stopRecording();
    },
  };
  const captures: Widget = {
    mount(el) {
      gallery = el;
    },
    render: renderGallery,
    onOpen(show) {
      if (show) {
        void reload().catch(report);
      } else {
        confirming = '';
        thumbnails?.disconnect();
      }
    },
    dispose() {
      thumbnails?.disconnect();
    },
    receive(ev) {
      if (ev.type === 'hotkey' && ev.key === 'shot') {
        attempt(screenshot);
      }
      if (ev.type === 'hotkey' && ev.key === 'clip') {
        attempt(saveClip);
      }
    },
  };
  return { gallery: captures, stream };
}
