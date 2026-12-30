import type { PartyInfo } from '../../shared/social/play-overlay';
import { privateStorage } from '../private-storage';
import {
  worldsPreferences,
  onWorldsPreferences,
  loadWorldsPreferences,
  saveWorldsVoicePreferences,
} from './worlds-preferences';
import voiceConnectSoundUrl from '../assets/audio/worlds-voice-connect.mp3';
import voiceDisconnectSoundUrl from '../assets/audio/worlds-voice-disconnect.mp3';
import { WorldsVoiceMeter } from './worlds-voice-meter';
import { WorldsVoicePlayback } from './worlds-voice-playback';
import type {
  WorldsMember,
  WorldsVoiceCommand,
  WorldsVoiceEvent,
  WorldsVoiceStatus,
} from '../../shared/social/battly-worlds-contract';

/** The launcher owns the microphone. Closing the overlay never ends an ongoing call. */
export function bindWorldsVoice(): void {
  const preferencesReady = loadWorldsPreferences().catch(() => undefined);
  const cues = {
    connect: new Audio(voiceConnectSoundUrl),
    disconnect: new Audio(voiceDisconnectSoundUrl),
  };
  cues.connect.volume = cues.disconnect.volume = 0.25;
  const playCue = (kind: keyof typeof cues) => {
    if (!worldsPreferences().voiceSounds || deafened) {
      return;
    }
    const cue = cues[kind];
    cue.currentTime = 0;
    void cue.play().catch(() => undefined);
  };
  let context: Extract<WorldsVoiceEvent, { type: 'ready' }> | undefined;
  let members: WorldsMember[] = [];
  let stream: MediaStream | undefined;
  let desired: boolean | undefined,
    muted = false,
    deafened = false,
    generation = 0,
    captureRequest = 0,
    openingMic = false,
    deviceId = '';
  try {
    const raw: unknown = JSON.parse(privateStorage.getItem('battly.worlds.voice') || '{}');
    const saved = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    muted = saved.muted === true;
    deafened = saved.deafened === true;
  } catch {
    /* Missing preferences use the default microphone state. */
  }
  const savePreferences = () => {
    saveWorldsVoicePreferences(muted, deafened);
    try {
      privateStorage.setItem('battly.worlds.voice', JSON.stringify({ muted, deafened }));
    } catch {
      status('No se pudo guardar el estado del micrófono.');
    }
  };
  let pushToTalk = false,
    held = false,
    warnMuted = false,
    proximity = false,
    echo = true,
    suppression = true;
  let localOnly: MediaStream | undefined;
  let party = '';
  let roomContext: typeof context;
  let roomMembers: WorldsMember[] = [];
  let outputs: { deviceId: string; label: string }[] = [];
  let outputDeviceId = '';
  const distance = new Map<string, number>();
  const canSend = () => !!context && !deafened && !muted && (!pushToTalk || held);
  const meter = new WorldsVoiceMeter(() => {
    if (warnMuted && muted && !deafened) {
      void window.battly.mutedVoiceWarning().catch(() => {});
    }
  });
  const clearPrivateMeter = () => {
    localOnly?.getTracks().forEach((t) => t.stop());
    localOnly = undefined;
    meter.remove(WorldsVoiceMeter.localOnly);
  };
  function applyGate() {
    stream?.getAudioTracks().forEach((track) => {
      track.enabled = canSend();
    });
    if (!stream || !warnMuted || !muted || deafened) {
      clearPrivateMeter();
      return;
    }
    if (!localOnly) {
      // This track is attached only to a silent analyser. Peer connections use stream.
      localOnly = stream.clone();
      localOnly.getAudioTracks().forEach((track) => {
        track.enabled = true;
      });
      meter.add(WorldsVoiceMeter.localOnly, localOnly);
    }
  }
  const playback = new WorldsVoicePlayback();
  let currentRoom = '';
  let devices: { deviceId: string; label: string }[] = [];
  type Peer = {
    pc: RTCPeerConnection;
    audio: HTMLAudioElement;
    pending: RTCIceCandidateInit[];
    queue: Promise<void>;
    makingOffer: boolean;
    recoveryTimer?: ReturnType<typeof setTimeout>;
    playTimer?: ReturnType<typeof setTimeout>;
    remoteTrack?: MediaStreamTrack;
  };
  const peers = new Map<string, Peer>();
  const volumes = new Map<string, number>();
  const gain = (id: string) => (volumes.get(id) ?? 1) * (proximity ? (distance.get(id) ?? 1) : 1);
  async function setOutput(el: HTMLMediaElement, id: string) {
    if (typeof el.setSinkId === 'function') {
      await el.setSinkId(id);
    } else if (id) {
      throw new Error('Salida no compatible');
    }
  }
  const retries = new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>();
  let early: { from: string; signal: Record<string, unknown>; at: number }[] = [];
  function pruneEarly(previous?: WorldsMember[]) {
    if (!early.length) {
      return;
    }
    const now = Date.now();
    early = early.filter((entry) => {
      const member = members.find((m) => m.userId === entry.from);
      if (now - entry.at >= 30000 || (member && member.voiceChannel !== context?.channel)) {
        return false;
      }
      return (
        member?.voiceConnected ||
        !previous?.some((m) => m.userId === entry.from && m.voiceConnected)
      );
    });
  }
  const restartSignals = new Map<string, number>();
  function clearRetry(id: string) {
    clearTimeout(retries.get(id)?.timer);
    retries.delete(id);
  }
  const clearRetries = (): void => {
    for (const id of retries.keys()) {
      clearRetry(id);
    }
    restartSignals.clear();
    early.length = 0;
  };
  function inChannel(id: string): boolean {
    return (
      !!context &&
      context.userId !== id &&
      members.some(
        (m) => m.userId === id && m.voiceConnected && m.voiceChannel === context!.channel,
      )
    );
  }

  const status = (error = '', voiceFailed = false): void => {
    void window.battly
      .worldsVoiceState({
        devices,
        volumes: members
          .filter(({ userId }) => volumes.has(userId))
          .map(({ userId }) => ({ userId, volume: volumes.get(userId) ?? 1 })),
        outputs,
        outputDeviceId,
        echo,
        suppression,
        transmitting: !!stream && canSend(),
        inputDeviceId: deviceId,
        connected: !!stream && !!context,
        muted,
        deafened,
        error,
        ...(voiceFailed ? { voiceFailed: true } : {}),
      } satisfies WorldsVoiceStatus)
      .catch(() => undefined);
  };
  const closePeer = (id: string): void => {
    const peer = peers.get(id);
    if (!peer) {
      return;
    }
    meter.remove(id);
    playback.remove(id);
    clearTimeout(peer.recoveryTimer);
    clearTimeout(peer.playTimer);
    if (peer.remoteTrack) {
      peer.remoteTrack.onended = peer.remoteTrack.onunmute = null;
    }
    peer.pc.onconnectionstatechange = null;
    peer.pc.onicecandidate = null;
    peer.pc.ontrack = null;
    peer.pc.close();
    peer.audio.srcObject = null;
    peer.audio.remove();
    peers.delete(id);
  };
  const resetPeers = (): void => {
    for (const id of peers.keys()) {
      closePeer(id);
    }
  };
  const release = (): void => {
    if (stream) {
      playCue('disconnect');
    }
    generation++;
    captureRequest++;
    openingMic = false;
    held = false;
    clearPrivateMeter();
    distance.clear();
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    meter.close();
    resetPeers();
    playback.close();
    clearRetries();
    status();
  };
  const send = (to: string, signal: Record<string, unknown>): void => {
    const owner = peers.get(to);
    void window.battly.worldsVoiceSignal(to, signal).catch(() => {
      if (owner && peers.get(to) === owner) {
        status('No se pudo enviar la señal de voz. Comprueba la conexión con Battly.', true);
      }
    });
  };

  // The participant with the higher ID normally waits for the other side.
  // A missed leave/join, a lost offer or ICE arriving first must not leave
  // them waiting forever. Only renegotiate this pair, with bounded backoff.
  function scheduleRestart(id: string, waitingForOffer = false) {
    const retry = retries.get(id) ?? { attempts: 0, timer: undefined };
    if (retry.timer !== undefined) {
      return;
    }
    const delay =
      waitingForOffer && !retry.attempts ? 3500 : Math.min(30000, 3000 * (retry.attempts + 1));
    retries.set(id, retry);
    retry.timer = setTimeout(() => {
      if (retries.get(id) !== retry) {
        return;
      }
      retry.timer = undefined;
      if (!stream || !inChannel(id)) {
        clearRetry(id);
        return;
      }
      if (waitingForOffer && peers.get(id)?.pc.remoteDescription) {
        clearRetry(id);
        return;
      }
      retry.attempts++;
      closePeer(id);
      send(id, { type: 'restart' });
      sync();
    }, delay);
  }

  function playReceived(id: string, peer: Peer, attempt = 0) {
    const { audio } = peer;
    const source = audio.srcObject;
    if (!source || peers.get(id) !== peer) {
      return;
    }
    clearTimeout(peer.playTimer);
    void audio.play().catch(() => {
      if (peers.get(id) !== peer || audio.srcObject !== source || deafened) {
        return;
      }
      if (attempt < 2) {
        peer.playTimer = setTimeout(() => playReceived(id, peer, attempt + 1), 500 * (attempt + 1));
      } else {
        status('Pulsa Escuchar para permitir la reproducción del audio.');
      }
    });
  }
  function resumePlayback() {
    if (!stream || deafened) {
      return;
    }
    playback.resume();
    for (const [id, peer] of peers) {
      if (peer.audio.paused) {
        playReceived(id, peer);
      }
    }
  }
  window.addEventListener('focus', resumePlayback);
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    if (stream) {
      resumePlayback();
      void refreshDevices(stream);
    }
  });
  function peerFor(id: string) {
    const existing = peers.get(id);
    if (existing) {
      return existing;
    }
    if (!context || !stream) {
      throw new Error('Voz desconectada');
    }
    const pc = new RTCPeerConnection({ iceServers: context.iceServers });
    const audio = document.createElement('audio');
    audio.autoplay = true;
    audio.volume = gain(id);
    if (outputDeviceId) {
      void setOutput(audio, outputDeviceId).catch(() =>
        status('Revisa el dispositivo de salida.', true),
      );
    }
    audio.muted = deafened;
    document.body.append(audio);
    const peer: Peer = {
      pc,
      audio,
      pending: [],
      queue: Promise.resolve(),
      makingOffer: false,
    };
    peers.set(id, peer);
    for (const track of stream.getAudioTracks()) {
      pc.addTrack(track, stream);
    }
    pc.onicecandidate = (event) => {
      if (event.candidate && peers.get(id) === peer) {
        send(id, { type: 'candidate', ...event.candidate.toJSON() });
      }
    };
    pc.ontrack = (event) => {
      if (peers.get(id) !== peer || !context || !stream) {
        return;
      }
      const remote = event.streams[0] || new MediaStream([event.track]);
      if (peer.remoteTrack) {
        peer.remoteTrack.onended = peer.remoteTrack.onunmute = null;
      }
      peer.remoteTrack = event.track;
      event.track.onended = recover;
      event.track.onunmute = () => {
        if (audio.paused) {
          playReceived(id, peer);
        }
      };
      meter.add(id, remote);
      void playback.add(id, remote).then((filtered) => {
        if (
          !filtered ||
          peers.get(id) !== peer ||
          peer.remoteTrack !== event.track ||
          !context ||
          !stream
        ) {
          return;
        }
        audio.srcObject = filtered;
        playReceived(id, peer);
      });
    };
    pc.onconnectionstatechange = () => {
      if (peers.get(id) !== peer) {
        return;
      }
      if (pc.connectionState === 'connected') {
        status();
        clearTimeout(peer.recoveryTimer);
        peer.recoveryTimer = undefined;
        clearRetry(id);
      }
      if (pc.connectionState === 'disconnected') {
        if (!peer.recoveryTimer) {
          peer.recoveryTimer = setTimeout(() => {
            peer.recoveryTimer = undefined;
            if (peers.get(id) === peer && pc.connectionState === 'disconnected') {
              recover();
            }
          }, 8000);
        }
      }
      if (pc.connectionState === 'failed') {
        recover();
      }
    };
    function recover(): void {
      if (peers.get(id) !== peer) {
        return;
      }
      console.warn(
        '[Battly Worlds] Voice recovery ' +
          JSON.stringify({
            connectionState: pc.connectionState,
            iceConnectionState: pc.iceConnectionState,
            signalingState: pc.signalingState,
            microphoneEnabled: stream?.getAudioTracks().some((track) => track.enabled) ?? false,
          }),
      );
      closePeer(id);
      status('Reconectando el audio de un participante…');
      scheduleRestart(id);
    }
    // ICE/signaling can stall in "new" or "connecting" without ever reporting
    // "failed" (for example when the first offer is lost during a reconnect).
    peer.recoveryTimer = setTimeout(() => {
      peer.recoveryTimer = undefined;
      if (peers.get(id) === peer && pc.connectionState !== 'connected') {
        recover();
      }
    }, 25000);
    return peer;
  }
  async function offer(id: string): Promise<void> {
    if (!stream || !context) {
      return;
    }
    if (retries.get(id)?.timer !== undefined) {
      return;
    }
    const epoch = generation,
      peer = peerFor(id);
    if (peer.makingOffer || peer.pc.signalingState !== 'stable') {
      return;
    }
    peer.makingOffer = true;
    try {
      const description = await peer.pc.createOffer();
      if (epoch !== generation || peers.get(id) !== peer) {
        return;
      }
      await peer.pc.setLocalDescription(description);
      if (epoch !== generation || peers.get(id) !== peer) {
        return;
      }
      send(id, { type: 'offer', sdp: description.sdp });
    } catch {
      if (epoch === generation && peers.get(id) === peer) {
        closePeer(id);
        scheduleRestart(id);
        status('No se pudo negociar la voz con un participante.', true);
      }
    } finally {
      peer.makingOffer = false;
    }
  }
  function sync(): void {
    if (!context || !stream) {
      return;
    }
    const active = members.filter(
      (m) =>
        m.voiceConnected && m.voiceChannel === context!.channel && m.userId !== context!.userId,
    );
    const ids = new Set(active.map((m) => m.userId));
    for (const id of new Set([...peers.keys(), ...retries.keys(), ...restartSignals.keys()])) {
      if (!ids.has(id)) {
        closePeer(id);
        clearRetry(id);
        restartSignals.delete(id);
        distance.delete(id);
      }
    }
    for (const id of ids) {
      if (!peers.has(id) && context.userId < id) {
        void offer(id);
      } else if (context.userId > id && !peers.get(id)?.pc.remoteDescription) {
        scheduleRestart(id, true);
      }
    }
    pruneEarly();
    for (const entry of early.splice(0)) {
      if (ids.has(entry.from)) {
        signal(entry.from, entry.signal);
      } else {
        early.push(entry);
      }
    }
  }
  async function refreshDevices(media: MediaStream) {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      if (stream !== media) {
        return;
      }
      outputs = all
        .filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default')
        .slice(0, 32)
        .map((d) => ({ deviceId: d.deviceId, label: d.label || 'Altavoces' }));
      devices = all
        .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default')
        .slice(0, 32)
        .map((d) => ({ deviceId: d.deviceId, label: d.label || 'Micrófono' }));
      status();
    } catch {
      // Device labels are optional. Never delay or rebuild the call for this.
    }
  }

  async function connect(input = deviceId): Promise<void> {
    desired = true;
    if (!context) {
      status('Conectando el canal de voz…');
      return;
    }
    const request = ++captureRequest;
    openingMic = true;
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: {
          echoCancellation: echo,
          noiseSuppression: suppression,
          autoGainControl: false,
          channelCount: { ideal: 1 },
          ...(input ? { deviceId: { exact: input } } : {}),
        },
      });
    } catch (error) {
      if (request !== captureRequest) {
        return;
      }
      openingMic = false;
      if (!stream) {
        desired = false;
        release();
      }
      console.warn(
        '[Battly Worlds] Microphone capture failed',
        error instanceof Error ? error.name : 'Error',
      );
      status(
        error instanceof DOMException && error.name === 'NotAllowedError'
          ? 'Permite el acceso al micrófono en Windows para activar la voz.'
          : 'No se pudo abrir el micrófono. Comprueba el dispositivo seleccionado.',
        true,
      );
      return;
    }
    if (request !== captureRequest || !desired || !context) {
      media.getTracks().forEach((t) => t.stop());
      return;
    }
    openingMic = false;
    const previous = stream;
    deviceId = input;
    clearPrivateMeter();
    stream = media;
    applyGate();
    meter.add(context.userId, media);
    const track = media.getAudioTracks()[0];
    track.onended = () => {
      if (stream !== media) {
        return;
      }
      desired = false;
      release();
      status('Se ha desconectado el micrófono. Selecciona otro dispositivo.', true);
    };
    if (previous) {
      // Changing the microphone does not require either side to rejoin voice.
      for (const [id, peer] of [...peers]) {
        const sender = peer.pc.getSenders().find((s) => s.track?.kind === 'audio');
        const reconnect = () => {
          if (stream !== media || peers.get(id) !== peer) {
            return;
          }
          closePeer(id);
          clearRetry(id);
          send(id, { type: 'restart' });
          sync();
        };
        if (sender) {
          void sender.replaceTrack(track).catch(reconnect);
        } else {
          reconnect();
        }
      }
      previous.getTracks().forEach((t) => t.stop());
    } else {
      playCue('connect');
    }
    status();
    sync();
    void refreshDevices(media);
  }
  async function command(value: WorldsVoiceCommand): Promise<void> {
    switch (value.type) {
      case 'connect':
        if (!stream && !openingMic) {
          await connect();
        } else if (stream) {
          resumePlayback();
          status();
        }
        break;
      case 'disconnect':
        desired = false;
        release();
        break;
      case 'mute':
        muted = value.value;
        savePreferences();
        applyGate();
        status();
        break;
      case 'deafen':
        deafened = value.value;
        savePreferences();
        applyGate();
        for (const peer of peers.values()) {
          peer.audio.muted = deafened;
        }
        resumePlayback();
        status();
        break;
      case 'input':
        if (stream || openingMic) {
          await connect(value.deviceId);
        } else {
          deviceId = value.deviceId;
        }
        break;
      case 'output': {
        const all = [...Array.from(peers.values(), (p) => p.audio), cues.connect, cues.disconnect];
        try {
          await Promise.all(all.map((el) => setOutput(el, value.deviceId)));
          outputDeviceId = value.deviceId;
          resumePlayback();
          status();
        } catch {
          await Promise.allSettled(all.map((el) => setOutput(el, outputDeviceId)));
          status('No se pudo cambiar la salida del audio.', true);
        }
        break;
      }
      case 'suppression':
      case 'echo': {
        const settings = {
          noiseSuppression: value.type === 'suppression' ? value.value : suppression,
          echoCancellation: value.type === 'echo' ? value.value : echo,
        };
        try {
          await stream
            ?.getAudioTracks()[0]
            ?.applyConstraints({ ...settings, autoGainControl: false });
          echo = settings.echoCancellation;
          suppression = settings.noiseSuppression;
          status();
        } catch {
          status('El micrófono no admite este ajuste.');
        }
        break;
      }
      case 'volume':
        if (value.volume === 1) {
          volumes.delete(value.userId);
        } else {
          volumes.set(value.userId, value.volume);
        }
        {
          const peer = peers.get(value.userId);
          if (peer) {
            peer.audio.volume = gain(value.userId);
          }
        }
        status();
        break;
    }
  }
  function signal(from: string, signal: Record<string, unknown>): void {
    if (!context || !desired || context.userId === from) {
      return;
    }
    if (!stream || !inChannel(from)) {
      // The room event and microphone permission can both arrive after signaling.
      const member = members.find((m) => m.userId === from);
      if (early.length >= 64) {
        pruneEarly();
      }
      if (
        early.length < 64 &&
        signal.type !== 'answer' &&
        (!member || member.voiceChannel === context.channel)
      ) {
        early.push({ from, signal, at: Date.now() });
      }
      return;
    }
    if (signal.type === 'restart') {
      const last = restartSignals.get(from);
      if (last !== undefined && Date.now() - last < 2000) {
        return;
      }
      restartSignals.set(from, Date.now());
      clearRetry(from);
      closePeer(from);
      sync();
      return;
    }
    if (signal.type === 'answer' && !peers.has(from)) {
      return;
    }
    if (signal.type === 'offer') {
      // A quick rejoin can replace the sender without a change in the member list.
      const origin = /^o=\S+ (\d+) /m;
      const before = peers.get(from)?.pc.remoteDescription?.sdp.match(origin)?.[1];
      const after = String(signal.sdp).match(origin)?.[1];
      if (before && after && before !== after) {
        closePeer(from);
      }
    }
    const peer = peerFor(from),
      epoch = generation;
    const current = () => epoch === generation && peers.get(from) === peer;
    peer.queue = peer.queue
      .then(async () => {
        if (epoch !== generation || peers.get(from) !== peer) {
          return;
        }
        if (signal.type === 'candidate') {
          const candidate = {
            candidate: String(signal.candidate),
            ...(typeof signal.usernameFragment === 'string'
              ? { usernameFragment: signal.usernameFragment }
              : {}),
            sdpMid: signal.sdpMid as string | null,
            sdpMLineIndex: signal.sdpMLineIndex as number | null,
          };
          if (peer.pc.remoteDescription) {
            await addCandidate(peer.pc, candidate);
          } else if (peer.pending.length < 128) {
            peer.pending.push(candidate);
          }
        } else if (signal.type === 'offer' || signal.type === 'answer') {
          if (signal.type === 'answer' && peer.pc.signalingState !== 'have-local-offer') {
            return;
          }
          if (
            signal.type === 'offer' &&
            (peer.makingOffer || peer.pc.signalingState !== 'stable')
          ) {
            if (context!.userId < from) {
              return;
            }
            await peer.pc.setLocalDescription({ type: 'rollback' });
          }
          await peer.pc.setRemoteDescription({ type: signal.type, sdp: String(signal.sdp) });
          if (!current()) {
            return;
          }
          clearRetry(from);
          for (const candidate of peer.pending.splice(0)) {
            await addCandidate(peer.pc, candidate);
            if (!current()) {
              return;
            }
          }
          if (signal.type === 'offer') {
            const answer = await peer.pc.createAnswer();
            await peer.pc.setLocalDescription(answer);
            if (current()) {
              send(from, { type: 'answer', sdp: answer.sdp });
            }
          }
        }
      })
      .catch((error: unknown) => {
        if (!current()) {
          return;
        }
        console.warn('[Battly Worlds] Voice negotiation failed', {
          operation: signal.type,
          name: error instanceof Error ? error.name : 'Error',
          signalingState: peer.pc.signalingState,
          connectionState: peer.pc.connectionState,
          iceConnectionState: peer.pc.iceConnectionState,
        });
        closePeer(from);
        scheduleRestart(from);
        status('Reconectando el audio de un participante…');
      });
  }
  async function addCandidate(pc: RTCPeerConnection, candidate: RTCIceCandidateInit) {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // Late ICE from an earlier connection must not block the rest or the answer.
    }
  }
  onWorldsPreferences((value) => {
    muted = value.voiceMuted;
    deafened = value.voiceDeafened;
    applyGate();
    for (const peer of peers.values()) {
      peer.audio.muted = deafened;
    }
    status();
  });
  const applyParty = (group: PartyInfo | null) => {
    if (group?.code !== party) {
      if (!group && !party) {
        return;
      }
      desired = false;
      release();
      party = group?.code ?? '';
      context = group
        ? {
            type: 'ready',
            roomCode: party,
            userId: group.self,
            channel: party,
            iceServers: group.iceServers ?? [],
          }
        : roomContext;
      currentRoom = context?.roomCode ?? '';
    }
    members = group
      ? group.users.map((u) => ({
          ...u,
          voiceChannel: party,
          voiceConnected: u.voiceConnected === true,
          muted: u.muted === true,
        }))
      : roomMembers;
    sync();
  };
  window.battly.onPlayHost?.((event) => {
    if (event.type === 'party') {
      applyParty(event.group);
      return;
    }
    if (event.type === 'signal' && party && event.data.type === 'party-signal') {
      signal(event.from.userId, { ...event.data.signal });
      return;
    }
    if (event.type === 'stop') {
      if (party) {
        applyParty(null);
      }
      if (pushToTalk && stream && !muted) {
        muted = true;
        savePreferences();
      }
      pushToTalk = held = warnMuted = proximity = false;
      distance.clear();
    } else if (event.type === 'hold') {
      if (!pushToTalk || held === event.held) {
        return;
      }
      held = event.held;
    } else if (event.type === 'settings') {
      if (event.settings.ptt !== pushToTalk) {
        held = false;
      }
      pushToTalk = event.settings.ptt;
      warnMuted = event.settings.warnMuted;
      proximity = event.settings.proximity;
      if (!proximity) {
        distance.clear();
      }
    } else if (event.type === 'peerDistance') {
      if (!proximity) {
        return;
      }
      distance.set(event.userId, event.gain);
      const peer = peers.get(event.userId);
      if (peer) {
        peer.audio.volume = gain(event.userId);
      }
      return;
    } else {
      return;
    }
    applyGate();
    for (const [id, p] of peers) {
      p.audio.volume = gain(id);
    }
    status();
  });
  window.battly.onWorldsEvent((event) => {
    if (
      event.type === 'snapshot' &&
      (!event.snapshot.code || ['idle', 'error'].includes(event.snapshot.state))
    ) {
      roomContext = undefined;
      roomMembers = [];
      if (party) {
        return;
      }
      currentRoom = '';
      context = undefined;
      members = [];
      desired = undefined;
      if (stream || openingMic) {
        release();
      } else {
        clearRetries();
      }
      return;
    }
    if (event.type !== 'voice') {
      return;
    }
    const value = event.event;
    if (value.type === 'ready') {
      roomContext = value;
    }
    if (value.type === 'members') {
      roomMembers = value.members;
    }
    if (value.type === 'channel' && roomContext) {
      roomContext = { ...roomContext, channel: value.channel };
    }
    if (party && value.type !== 'command') {
      return;
    }
    switch (value.type) {
      case 'ready': {
        const newRoom = currentRoom !== value.roomCode;
        const sameSession =
          !newRoom && context?.userId === value.userId && context?.channel === value.channel;
        if (currentRoom && (newRoom || (context && context.userId !== value.userId))) {
          desired = undefined;
          release();
        }
        if (!sameSession) {
          distance.clear();
          clearRetries();
        }
        const autoJoin = newRoom && desired === undefined;
        if (autoJoin) {
          desired = worldsPreferences().voiceAutoJoin;
        }
        currentRoom = value.roomCode;
        context = value;
        if (stream) {
          meter.add(value.userId, stream);
          applyGate();
          if (!sameSession) {
            resetPeers();
          } else {
            for (const peer of peers.values()) {
              peer.pc.setConfiguration({ iceServers: value.iceServers });
            }
          }
          status();
          sync();
        } else {
          const request = captureRequest;
          void preferencesReady.then(() => {
            if (
              context?.roomCode !== value.roomCode ||
              request !== captureRequest ||
              openingMic ||
              stream
            ) {
              return;
            }
            if (autoJoin) {
              desired = worldsPreferences().voiceAutoJoin;
            }
            if (desired) {
              void connect();
            }
          });
        }
        break;
      }
      case 'lost':
        if (value.message) {
          roomContext = undefined;
          roomMembers = [];
          members = [];
          context = undefined;
          desired = false;
          release();
          status(value.message);
          break;
        }
        // The signaling socket is independent from established WebRTC audio.
        // Keep the call alive while Socket.IO reconnects.
        if (stream || desired) {
          status('Reconectando con Battly; manteniendo el audio activo…');
        }
        break;
      case 'members': {
        if (context && stream) {
          const inChannel = (member: WorldsMember) =>
            member.voiceConnected &&
            member.voiceChannel === context!.channel &&
            member.userId !== context!.userId;
          const previous = new Set(members.filter(inChannel).map((member) => member.userId));
          const next = new Set(value.members.filter(inChannel).map((member) => member.userId));
          if ([...previous].some((id) => !next.has(id))) {
            playCue('disconnect');
          }
          if ([...next].some((id) => !previous.has(id))) {
            playCue('connect');
          }
        }
        const before = members;
        members = value.members;
        pruneEarly(before);
        sync();
        break;
      }
      case 'channel':
        if (context && context.channel !== value.channel) {
          context = { ...context, channel: value.channel };
          resetPeers();
          clearRetries();
          distance.clear();
          status();
          sync();
        }
        break;
      case 'command':
        void command(value.command);
        break;
      case 'signal':
        signal(value.from, value.signal);
        break;
    }
  });
  window.addEventListener('beforeunload', () => {
    desired = false;
    release();
  });
}
