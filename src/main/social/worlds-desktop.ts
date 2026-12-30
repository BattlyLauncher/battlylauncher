import type { OverlayPackage } from './overlay-release';
import { NativeSurface } from '../overlay/native-surface';
import { record } from '../overlay/profile';
import { VoiceStrip } from '../overlay/voice-strip';
import type { StudioEvent, OverlayProfile } from '../../shared/social/play-overlay';
import { scrollbarStyle } from '../scrollbar-style';
import {
  BrowserWindow,
  Notification,
  globalShortcut,
  screen,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  defaultWorldsPreferences,
  type WorldsPreferences,
} from '../../shared/settings/game-preferences';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { readBoundedRegularFile, writeFileAtomically } from '../files/atomic-file';
import {
  defaultWorldsOverlayPreferences,
  normalizeWorldsOverlayPreferences,
  isMinimalWorldsOverlay,
  type WorldsOverlayPreferences,
} from '../../shared/social/worlds-overlay-preferences';
import { pathToFileURL } from 'node:url';
import type { WorldsEvent, WorldsSnapshot } from '../../shared/social/battly-worlds-contract';
import { desktopChannels } from '../../shared/desktop-api';
import { worldsShortcutConflict, type WorldsShortcuts } from '../../shared/social/worlds-shortcuts';

export interface WorldsDesktopPresentation {
  avatar?: (name: string) => Promise<string>;
  prepare?: (window: BrowserWindow) => void;
  studio?: boolean;
  action?: (key: keyof OverlayProfile['shortcuts'], held?: boolean) => void;
  focusLost?: () => void;
  sample?: (data: {
    gameMiB?: number;
    cpu?: number;
    gpu?: number;
    hwnd?: string;
    ptt?: boolean;
  }) => void;
  privateMode?: () => boolean;
  /** Resolves against the current account language at notification time. */
  readonly translate?: (source: string) => string;
}

export class WorldsDesktop {
  #surface?: NativeSurface;
  #strip?: VoiceStrip;
  #idleSince = 0;
  #access?: Extract<StudioEvent, { type: 'relay' }>;
  currentSurface(pid: number) {
    return pid === this.#gamePid && this.#nativeClient() ? this.#surface : undefined;
  }
  #dropSurface() {
    const surface = this.#surface;
    if (!surface) {
      return;
    }
    if (this.#strip) {
      this.#strip.hidden = surface.hidden;
    }
    this.#idleSince = 0;
    this.#surface = undefined;
    surface.close();
    this.#talk(false);
    this.#tracker?.kill();
    this.#tracker = undefined;
    const overlay = this.#overlay;
    this.#overlay = undefined;
    this.#overlayReady = false;
    this.#meter = false;
    this.#expanded = false;
    this.#live = false;
    this.#frame = undefined;
    this.#syncLanKeys();
    clearTimeout(this.#rescueTimer);
    clearTimeout(this.#trackerWatchdog);
    overlay?.destroy();
  }
  #activity?: Extract<WorldsEvent, { type: 'voice' }>;
  #pendingStudio: Array<StudioEvent | WorldsEvent> = [];
  #queueEvent(event: StudioEvent | WorldsEvent) {
    if (!this.#currentPid || !this.presentation.studio) {
      return;
    }
    if (this.#pendingStudio.length >= 64) {
      this.#pendingStudio.shift();
    }
    this.#pendingStudio.push(event);
  }
  surfaceKeys() {
    const { menu, visibility } = this.#settings.shortcuts;
    const keys: Record<string, string> = { menu, visibility, ...this.#profile?.shortcuts };
    if (!this.#profile?.ptt) {
      delete keys.talk;
    }
    return keys;
  }
  pollSurface(pid: number, data: Record<string, unknown>) {
    if (!this.presentation.studio || pid !== this.#gamePid || !this.#nativeClient()) {
      throw new Error('Partida cerrada.');
    }
    const events = Array.isArray(data.events) ? data.events.slice(0, 48).map(record) : [];
    this.#nativeActive = data.active === true;
    if (this.#lanPrompt && this.#surface) {
      this.#syncLanKeys(data.active === true);
    }
    if (data.resetInput === true) {
      this.#talk(false);
    } else if (this.#held && data.sample) {
      // Only a new sample proves that the game thread is still running.
      // The HTTP worker can keep polling while Minecraft is suspended.
      this.#renewTalk();
    }
    // Drop the heavy renderer only when the game can draw the voice HUD
    // itself and the renderer has confirmed there is no transient state.
    // On Alt+Tab the game can report its new viewport one poll before the
    // matching reopen event. Keep the existing renderer for that round trip.
    if (
      this.#surface &&
      data.strip === true &&
      data.active === true &&
      data.resetInput !== true &&
      !this.#surface.open &&
      !this.#surface.talking &&
      !this.#held &&
      !events.length &&
      !this.#lanPrompt &&
      !this.#lanSharing &&
      !this.#roomHud() &&
      !this.#snapshot?.invites?.length &&
      !this.#pendingStudio.length &&
      this.#idleSince > 0 &&
      Date.now() - this.#idleSince > 10000
    ) {
      this.#dropSurface();
    }
    if (!this.#surface) {
      // The idle game needs neither Chromium nor a Windows tracker. Minecraft
      // still wakes the local bridge immediately on a bound shortcut.
      const status = this.#voiceStatus?.event;
      if (data.active !== true) {
        this.#talk(false);
        return NativeSurface.asleep();
      }
      const voice =
        status?.type === 'status' && status.status.connected ? status.status : undefined;
      const pending = this.#pendingStudio.some(
        (e) =>
          e.type !== 'relay' ||
          !['access', 'room-info', 'position', 'progress', 'progress-end'].includes(
            e.message.data.type,
          ),
      );
      const rich =
        pending ||
        this.#snapshot?.invites?.length ||
        this.#lanPrompt ||
        this.#lanSharing ||
        this.#roomHud() ||
        this.#profile?.layouts.metrics?.pinned ||
        (this.#profile?.proximity && this.#snapshot?.code);
      if (
        !rich &&
        data.strip === true &&
        this.#strip &&
        events.every(
          (e) =>
            e?.type === 'hide' ||
            (e?.type === 'shortcut' &&
              this.#profile?.ptt &&
              e.key === this.#profile.shortcuts.talk),
        )
      ) {
        for (const e of events) {
          if (e.type === 'hide') {
            this.#strip.hidden = !this.#strip.hidden;
          } else {
            this.#talk(e.held === true);
          }
        }
        if (!voice || !this.#settings.overlayEnabled) {
          return NativeSurface.asleep();
        }
        const hud = (data.sample as { hud?: unknown } | undefined)?.hud;
        return Promise.resolve(
          this.#strip.render(hud, this.#snapshot, voice, this.#profile, (source) =>
            this.#text(source),
          ),
        );
      }
      if (!rich && !events.length && !voice) {
        return NativeSurface.asleep();
      }
      this.#talk(false);
      this.#startGameUi(pid, true);
    }
    if (!this.#surface) {
      throw new Error('No se pudo abrir el overlay.');
    }
    return this.#surface.poll(data);
  }
  #live = false;
  #profile?: OverlayProfile;
  #playKeys = new Map<string, string>();
  #held = false;
  #talkTimer?: ReturnType<typeof setTimeout>;
  #meter = false;
  setMeter(enabled: boolean) {
    if (this.#meter === enabled) {
      return;
    }
    this.#meter = enabled;
    this.#pushTalk();
  }
  #rescue = 0;
  #rescueTimer?: ReturnType<typeof setTimeout>;
  #resuming?: { timer: ReturnType<typeof setTimeout>; reopen: boolean };
  #hasFocus = false;
  #currentPid = 0;
  sendStudio(event: StudioEvent) {
    if (event.type === 'relay' && event.message.data.type === 'access') {
      this.#access = event;
      if (!this.#overlayReady) {
        return;
      }
    }
    if (
      this.#idleSince &&
      (event.type === 'hotkey' ||
        event.type === 'notice' ||
        event.type === 'voice-warning' ||
        (event.type === 'relay' &&
          !['access', 'room-info', 'position', 'progress', 'progress-end'].includes(
            event.message.data.type,
          )))
    ) {
      this.#idleSince = Date.now();
    }
    if (this.#overlayReady && this.#overlay && !this.#overlay.isDestroyed()) {
      this.#overlay.webContents.send('play:event', event);
    } else if (event.type === 'relay' && event.message.data.type === 'room-info') {
      return;
    } else if (
      ['hotkey', 'relay', 'notice', 'voice-warning'].includes(event.type) ||
      (event.type === 'playback' && event.state.playing && this.#profile?.layouts.music?.pinned)
    ) {
      this.#queueEvent(event);
    }
  }
  setLive(live: boolean, idle = false) {
    this.#idleSince = idle ? this.#idleSince || Date.now() : 0;
    if (this.#live === live) {
      return;
    }
    this.#live = live;
    this.#place();
  }
  applyProfile(profile: OverlayProfile) {
    const changed = JSON.stringify(this.#profile?.shortcuts) !== JSON.stringify(profile.shortcuts);
    if (changed || profile.ptt !== this.#profile?.ptt) {
      this.#talk(false);
      if (this.#surface?.talking) {
        this.#surface.release();
      }
    }
    if (changed) {
      this.#playKeysOff();
    }
    this.#profile = profile;
    this.#setShortcut(this.#shortcutsActive);
    this.#pushTalk();
  }
  #renewTalk() {
    clearTimeout(this.#talkTimer);
    this.#talkTimer = setTimeout(() => {
      this.#talk(false);
      if (this.#surface?.talking) {
        this.#surface.release();
      }
    }, 2500);
    this.#talkTimer.unref();
  }
  #talk(held: boolean) {
    if (this.#held === held) {
      return;
    }
    this.#held = held;
    clearTimeout(this.#talkTimer);
    if (held && this.#nativeClient()) {
      this.#renewTalk();
    }
    this.presentation.action?.('talk', held);
  }
  #pushTalk() {
    const key = !this.#surface && this.#profile?.ptt ? this.#profile.shortcuts.talk : '';
    const input = this.#tracker?.stdin;
    if (process.platform === 'win32' && input?.writable) {
      input.write('talk ' + (/^[A-Z0-9]$/.test(key) ? key.charCodeAt(0) : 0) + '\n');
      input.write('meter ' + (this.#meter ? '1' : '0') + '\n');
    }
  }
  #playKeysOff() {
    for (const key of this.#playKeys.values()) {
      if (key) {
        globalShortcut.unregister(key);
      }
    }
    this.#playKeys.clear();
    this.#talk(false);
  }
  #playKeysOn() {
    if (!this.#profile || this.#companion || !this.presentation.studio) {
      return;
    }
    for (const action of ['mute', 'deafen', 'shot', 'clip'] as const) {
      const key = this.#profile.shortcuts[action];
      if (!key || this.#playKeys.has(action)) {
        continue;
      }
      if (
        globalShortcut.register(key, () => {
          if (!this.#frame?.visible || this.#nativeClient() || this.#blocksOverlay()) {
            return;
          }
          this.presentation.action?.(action);
        })
      ) {
        this.#playKeys.set(action, key);
      } else {
        this.#playKeys.set(action, '');
      }
    }
  }
  #suspend() {
    const resuming = this.#resuming;
    this.#cancelResume();
    this.#talk(false);
    if (this.#hasFocus || this.#expanded) {
      this.presentation.focusLost?.();
      this.sendStudio({ type: 'release' });
    }
    this.#hasFocus = false;
    this.#focusOnReveal = false;
    this.#mouseInteractive = false;
    if (this.#surface) {
      this.#surface.setOpen(false);
      this.#surface.release();
      return;
    }
    const overlay = this.#overlay;
    if (!overlay || overlay.isDestroyed()) {
      return;
    }
    if (overlay.isVisible()) {
      overlay.setIgnoreMouseEvents(true);
    }
    if (this.presentation.studio && (this.#expanded || resuming)) {
      this.#expanded = false;
      overlay.setFocusable(false);
      if (this.#overlayReady && !resuming) {
        overlay.webContents.send('worlds:overlay-expanded', false);
      }
    }
  }
  #nativeClients = new Set<number>();
  setNativeClient(pid: number, enabled: boolean): void {
    if (!enabled) {
      if (this.#gamePid === pid) {
        this.#dropSurface();
      }
      if (this.#gamePid !== pid) {
        this.#nativeClients.delete(pid);
      }
      return;
    }
    if (this.#nativeClients.has(pid)) {
      return;
    }
    this.#nativeClients.add(pid);
    if (this.#gamePid !== pid) {
      return;
    }
    if (enabled) {
      clearInterval(this.#mouseTimer);
      this.#mouseTimer = undefined;
      clearInterval(this.#boundsTimer);
      this.#boundsTimer = undefined;
      this.#syncLanKeys(false);
      this.#suspend();
      this.#overlay?.destroy();
      this.#overlay = undefined;
      this.#overlayReady = false;
      this.#tracker?.kill();
      this.#tracker = undefined;
      this.#frame = undefined;
      this.#setShortcut(false);
    }
  }
  #nativeClient(): boolean {
    return this.#nativeClients.has(this.#gamePid);
  }

  #settings = { ...defaultWorldsPreferences };
  checkShortcuts(value: WorldsShortcuts): void {
    // Registering a probe through the Wayland portal can open its shortcut setup dialog.
    if (
      process.platform === 'linux' &&
      (process.env.XDG_SESSION_TYPE === 'wayland' || process.env.WAYLAND_DISPLAY)
    ) {
      return;
    }
    const previous = new Set(Object.values(this.#settings.shortcuts));
    const checked: string[] = [];
    try {
      for (const key of Object.values(value)) {
        if (previous.has(key)) {
          continue;
        }
        if (!globalShortcut.register(key, () => {})) {
          throw new Error(worldsShortcutConflict);
        }
        checked.push(key);
      }
    } finally {
      for (const key of checked) {
        globalShortcut.unregister(key);
      }
    }
  }
  async applySettings(value: WorldsPreferences): Promise<void> {
    const changed = Object.keys(value.shortcuts).some(
      (key) =>
        value.shortcuts[key as keyof WorldsShortcuts] !==
        this.#settings.shortcuts[key as keyof WorldsShortcuts],
    );
    const active = this.#shortcutsActive;
    if (changed) {
      this.#setShortcut(false);
      for (const key of this.#lanKeys) {
        globalShortcut.unregister(key);
      }
      this.#lanKeys.clear();
    }
    this.#settings = value;
    if (!value.autoLanDetection) {
      clearTimeout(this.#lanTimer);
      this.#lanPrompt = false;
      this.#syncLanKeys();
      this.#overlay?.webContents.send('worlds:lan-prompt', false);
    }
    if (changed) {
      this.#setShortcut(active);
      this.#syncLanKeys();
      this.#overlay?.webContents.send('worlds:shortcuts', value.shortcuts);
    }
    await this.configure({
      ...this.#preferences,
      showVoice: value.overlayEnabled,
      opacity: value.overlayOpacity,
    });
  }
  #overlay: BrowserWindow | undefined;
  #tracker: ChildProcess | undefined;
  #trackerWatchdog: ReturnType<typeof setTimeout> | undefined;
  #gamePid = 0;
  #lanOpen = false;
  #lanOffered = false;
  #lanPrompt = false;
  #lanSharing = false;
  #nativeActive = false;
  #lanTimer: ReturnType<typeof setTimeout> | undefined;
  #lanKeys = new Set<string>();
  #expanded = false;
  #focusOnReveal = false;
  #overlayReady = false;
  #activateLinuxPanel = false;
  #fullscreenNoticeShown = false;
  #animateBounds = false;
  #boundsTimer: ReturnType<typeof setInterval> | undefined;
  #boundsTarget = '';
  #snapshot: WorldsSnapshot | undefined;
  #voiceStatus: Extract<WorldsEvent, { type: 'voice' }> | undefined;
  #voiceChannel: Extract<WorldsEvent, { type: 'voice' }> | undefined;
  #gameVersion = '';
  #intent = false;
  #compactHeight = 64;
  #shortcutsActive = false;
  #shortcut: string | undefined;
  #hideShortcut: string | undefined;
  #hiddenByUser = false;
  #frame:
    | {
        visible: boolean;
        fullscreen?: boolean;
        exclusiveFullscreen?: boolean;
        x: number;
        y: number;
        width: number;
        height: number;
      }
    | undefined;
  #unfocusedFrames = 0;
  #preferences = { ...defaultWorldsOverlayPreferences };
  #writes: Promise<unknown> = Promise.resolve();
  #notifications = new Set<Notification>();
  #overlayUrl: string;
  #trackerPath: string;
  #assetsReady = true;
  #mouseTimer: ReturnType<typeof setInterval> | undefined;
  #mouseInteractive = false;
  #startRevision = 0;
  #companion =
    process.platform === 'linux' &&
    (process.env?.XDG_SESSION_TYPE === 'wayland' ||
      !!process.env?.WAYLAND_DISPLAY ||
      !process.env?.DISPLAY);
  constructor(
    private readonly root: () => BrowserWindow | null,
    private readonly resources: string,
    private readonly dist: string,
    private readonly preferencesPath?: string,
    private readonly shareLan?: (version: string) => Promise<void>,
    private readonly prepareOverlay?: () => Promise<OverlayPackage>,
    private readonly presentation: WorldsDesktopPresentation = {},
  ) {
    this.#overlayUrl = pathToFileURL(join(dist, 'renderer', 'worlds-overlay.html')).href;
    this.#trackerPath = join(
      resources,
      process.platform === 'win32' ? 'WindowTracker.exe' : 'WindowTracker',
    );
    this.#assetsReady = !prepareOverlay;
    if (preferencesPath) {
      void readBoundedRegularFile(preferencesPath, 1024 * 1024)
        .then((bytes) => bytes.toString('utf8'))
        .then((raw) => {
          this.#preferences = normalizeWorldsOverlayPreferences(JSON.parse(raw));
          this.#overlay?.webContents.send('worlds:overlay-preferences', this.#preferences);
          this.#place();
        })
        .catch(() => undefined);
    }
  }
  #text(source: string): string {
    return this.presentation.translate?.(source) ?? source;
  }
  trusted(event: IpcMainInvokeEvent): boolean {
    return (
      !!this.#overlay &&
      !this.#overlay.isDestroyed() &&
      (!this.presentation.studio || event.senderFrame === this.#overlay.webContents.mainFrame) &&
      event.sender === this.#overlay.webContents &&
      event.senderFrame?.url === this.#overlayUrl
    );
  }
  emit(event: WorldsEvent): void {
    if (event.type === 'invite' && !this.#settings.invitations) {
      return;
    }
    if (event.type === 'notice' && !this.#settings.connectionAlerts) {
      return;
    }
    const root = this.root();
    if (root && !root.isDestroyed()) {
      root.webContents.send(desktopChannels.worldsEvent, event);
    }
    if (event.type === 'voice' && event.event.type === 'ready') {
      this.emit({ type: 'voice', event: { type: 'channel', channel: event.event.channel } });
    }
    if (event.type === 'voice' && event.event.type === 'status') {
      this.#voiceStatus = event;
      if (!event.event.status.connected) {
        this.#activity = undefined;
        this.#strip?.activity([]);
      }
    }
    if (event.type === 'voice' && event.event.type === 'activity') {
      this.#activity = event;
      this.#strip?.activity(event.event.speakers);
    }
    if (event.type === 'voice' && event.event.type === 'channel') {
      this.#voiceChannel = event;
    }
    if (
      this.presentation.studio &&
      !this.#overlayReady &&
      (['invite', 'open', 'notice', 'closed', 'content-manual'].includes(event.type) ||
        (event.type === 'voice' && event.event.type === 'party'))
    ) {
      this.#queueEvent(event);
    } else if (
      this.#overlay &&
      !this.#overlay.isDestroyed() &&
      (event.type !== 'voice' ||
        ['status', 'channel', 'party', 'activity'].includes(event.event.type))
    ) {
      this.#overlay.webContents.send(desktopChannels.worldsEvent, event);
    }
    if (event.type === 'snapshot') {
      const previous = this.#snapshot?.state;
      if (this.#snapshot?.code !== event.snapshot.code) {
        this.#access = undefined;
      }
      this.#snapshot = event.snapshot;
      if (this.#lanPrompt && !['idle', 'error'].includes(event.snapshot.state)) {
        this.#lanPrompt = false;
        this.#syncLanKeys();
        this.#overlay?.webContents.send('worlds:lan-prompt', false);
      }
      if (event.snapshot.state === 'idle' && previous && !['idle', 'error'].includes(previous)) {
        this.#intent = false;
      }
      this.#place();
    }
    if (event.type === 'invite') {
      if (this.presentation.studio && (this.#gamePid || this.presentation.privateMode?.())) {
        return;
      }
      if (this.#nativeClient()) {
        return;
      }
      if (Notification.isSupported()) {
        const notice = new Notification({
          title: this.#text('Invitación a BattlyWorlds'),
          body: `${this.#text('{0} te invita a jugar').replace('{0}', () => event.invite.fromUsername)}${event.invite.version ? ' · ' + event.invite.version : ''}`,
          silent: false,
        });
        this.#notifications.add(notice);
        notice.on('click', () => {
          this.open();
        });
        const expiry = setTimeout(() => notice.close(), 15000);
        expiry.unref();
        notice.on('close', () => {
          clearTimeout(expiry);
          this.#notifications.delete(notice);
        });
        notice.show();
      }
      if (this.#gamePid && this.#eligible() && !this.#hiddenByUser) {
        this.#ensureOverlay();
        this.expand(true);
      }
    }
    if (
      event.type === 'closed' &&
      !(this.presentation.studio && this.#gamePid) &&
      !this.#nativeClient() &&
      !this.presentation.privateMode?.() &&
      Notification.isSupported()
    ) {
      const notice = new Notification({
        title: 'Battly Worlds',
        body: this.#text(event.message),
        silent: false,
      });
      this.#notifications.add(notice);
      notice.on('click', () => this.open());
      const expiry = setTimeout(() => notice.close(), 15000);
      expiry.unref();
      notice.on('close', () => {
        clearTimeout(expiry);
        this.#notifications.delete(notice);
      });
      notice.show();
    }
  }
  openGamePanel(activate = true): void {
    if (this.#nativeClient()) {
      return;
    }
    this.#activateLinuxPanel = activate;
    if (!this.#gamePid) {
      throw new Error('Abre Minecraft desde Battly antes de abrir este panel.');
    }
    this.#intent = true;
    this.#hiddenByUser = false;
    this.#lanPrompt = false;
    this.#ensureOverlay();
    this.#overlay?.webContents.send('worlds:lan-prompt', false);
    this.expand(true);
    if (process.platform !== 'win32' && this.#companion && activate && this.#overlayReady) {
      this.#overlay?.focus();
    }
  }
  open(): void {
    if (this.#nativeClient()) {
      return;
    }
    if (this.#companion && this.#gamePid) {
      this.openGamePanel();
      return;
    }
    if (this.#gamePid && this.#eligible() && this.#frame?.visible) {
      if (this.#blocksOverlay()) {
        this.#explainFullscreen();
        return;
      }
      this.#hiddenByUser = false;
      this.#syncLanKeys();
      this.#ensureOverlay();
      this.expand(true);
      this.#overlay?.showInactive();
    } else if (!this.#gamePid) {
      const root = this.root();
      root?.show();
      root?.focus();
      root?.webContents.send(desktopChannels.worldsEvent, { type: 'open' } satisfies WorldsEvent);
    }
  }
  expand(expanded: boolean): void {
    if (this.#surface) {
      this.#surface.setOpen(expanded);
      return;
    }
    if (
      this.presentation.studio &&
      expanded &&
      !this.#companion &&
      (!this.#frame?.visible || this.#blocksOverlay())
    ) {
      return;
    }
    if (this.#resuming) {
      // The tracker is still giving the foreground window back to Minecraft.
      // Let that blur finish before activating the menu again.
      this.#resuming.reopen = expanded;
      return;
    }
    if (expanded) {
      this.#intent = true;
    }
    if (this.#lanPrompt && expanded && !this.presentation.studio) {
      return;
    }
    this.#animateBounds =
      !this.presentation.studio && this.#expanded !== expanded && this.#preferences.animations;
    if (!expanded && this.#expanded) {
      this.#expanded = false;
      this.#releaseOverlayFocus();
    }
    this.#expanded = expanded;
    this.#focusOnReveal = expanded;
    this.#syncLanKeys();
    // Keep gameplay click-through while collapsed. The deliberately opened
    // panel must be activatable: Chromium on Windows otherwise drops input
    // after focus transitions, and report fields cannot receive keyboard input.
    if (!this.#resuming && (expanded || !this.presentation.studio)) {
      this.#overlay?.setFocusable(expanded);
    }
    this.#place();
    this.#overlay?.webContents.send('worlds:overlay-expanded', expanded);
  }
  #cancelResume() {
    clearTimeout(this.#resuming?.timer);
    this.#resuming = undefined;
  }
  #finishResume(overlay: BrowserWindow) {
    if (!this.#resuming || overlay !== this.#overlay || overlay.isDestroyed() || this.#expanded) {
      return;
    }
    const { reopen } = this.#resuming;
    this.#cancelResume();
    if (
      reopen &&
      !this.#hiddenByUser &&
      !this.#unfocusedFrames &&
      this.#frame?.visible &&
      !this.#blocksOverlay()
    ) {
      this.expand(true);
      return;
    }
    if (overlay.isFocused?.()) {
      overlay.blur?.();
    }
    overlay.setFocusable(false);
    this.#place();
  }
  #releaseOverlayFocus(): void {
    const overlay = this.#overlay;
    if (!overlay || overlay.isDestroyed()) {
      return;
    }
    const focused = overlay.isFocused?.() === true;
    this.#mouseInteractive = false;
    overlay.setIgnoreMouseEvents(true);
    if (focused && this.presentation.studio && !this.#companion && process.platform === 'win32') {
      // The tracker can hand focus back only while this HWND is foreground.
      // Keep the HUD painted and click-through until Minecraft takes focus.
      this.#cancelResume();
      this.#resuming = {
        timer: setTimeout(() => this.#finishResume(overlay), 240),
        reopen: false,
      };
      const input = this.#tracker?.stdin;
      if (input?.writable) {
        input.write('resume\n');
      }
      return;
    }
    overlay.blur?.();
    overlay.setFocusable(false);
    if (focused && !this.presentation.studio && !this.#companion && overlay.isVisible()) {
      // Deactivate the HWND before restoring the non-activating HUD. Merely
      // changing focusable can leave Minecraft behind the active overlay.
      overlay.hide();
      overlay.showInactive();
    }
  }
  hostingVersion(): string {
    if (!this.#gamePid || !this.#lanOpen) {
      throw new Error('Abre tu mundo de Minecraft en LAN antes de crear la sala.');
    }
    return this.#gameVersion;
  }
  gameRunning(): boolean {
    return this.#gamePid > 0;
  }
  lanOpened(): void {
    if (!this.#gamePid) {
      return;
    }
    this.#lanOpen = true;
    if (!this.#settings.autoLanDetection) {
      return;
    }
    if (this.#lanOffered || (this.#snapshot && !['idle', 'error'].includes(this.#snapshot.state))) {
      return;
    }
    this.#lanOffered = true;
    const pid = this.#gamePid;
    this.#lanTimer = setTimeout(() => {
      this.#lanTimer = undefined;
      if (
        this.#gamePid !== pid ||
        !this.#lanOpen ||
        (this.#snapshot && !['idle', 'error'].includes(this.#snapshot.state))
      ) {
        return;
      }
      this.#offerLan();
    }, 3500);
  }
  #offerLan(): void {
    this.#lanPrompt = true;
    this.#intent = true;
    this.#compactHeight = 310;
    this.#overlay?.webContents.send('worlds:lan-prompt', true);
    if (!this.presentation.studio) {
      this.expand(false);
    } else {
      this.#place();
    }
    this.#syncLanKeys();
  }
  async respondLan(accept: boolean): Promise<void> {
    if (!this.#lanPrompt || !this.#gamePid) {
      return;
    }
    this.#lanPrompt = false;
    this.#intent = accept;
    this.#lanSharing = accept;
    this.#overlay?.webContents.send('worlds:lan-prompt', false, accept);
    this.#syncLanKeys();
    if (this.#expanded) {
      this.expand(false);
    } else {
      this.#place();
    }
    if (accept) {
      const pid = this.#gamePid;
      try {
        await this.shareLan?.(this.hostingVersion());
      } catch (error) {
        if (pid !== this.#gamePid) {
          return;
        }
        this.emit({
          type: 'notice',
          message:
            error instanceof Error
              ? error.message
              : 'No se pudo compartir el mundo. Abre Battly Worlds para reintentarlo.',
        });
      } finally {
        if (pid === this.#gamePid) {
          this.#lanSharing = false;
          this.#overlay?.webContents.send('worlds:lan-prompt', false, false);
          this.#place();
        }
      }
    }
  }
  #syncLanKeys(active = true): void {
    const enabled =
      active &&
      this.#lanPrompt &&
      !this.#expanded &&
      !this.#unfocusedFrames &&
      this.#overlayReady &&
      !!this.#frame?.visible &&
      (!this.#nativeClient() || (this.#nativeActive && !!this.#surface && !this.#surface.hidden)) &&
      (this.#nativeClient() || !this.#blocksOverlay()) &&
      !this.#hiddenByUser;
    const { acceptLan, dismissLan } = this.#settings.shortcuts;
    for (const key of [acceptLan, dismissLan]) {
      if (enabled && !this.#lanKeys.has(key)) {
        if (
          globalShortcut.register(key, () => {
            void this.respondLan(key === acceptLan);
          })
        ) {
          this.#lanKeys.add(key);
        }
      } else if (!enabled && this.#lanKeys.delete(key)) {
        globalShortcut.unregister(key);
      }
    }
  }
  gameStarted(pid: number, version: string): void {
    this.#cancelResume();
    if (this.#surface) {
      if (this.#gamePid === pid) {
        return;
      }
      this.#dropSurface();
    }
    clearTimeout(this.#rescueTimer);
    this.#rescue = 0;
    if (this.#currentPid !== pid) {
      this.#pendingStudio = [];
      this.#idleSince = 0;
      this.#strip = new VoiceStrip(this.presentation.avatar);
      if (this.#activity?.event.type === 'activity') {
        this.#strip.activity(this.#activity.event.speakers);
      }
    }
    this.#currentPid = pid;
    this.#unfocusedFrames = 0;
    this.#nativeActive = false;
    this.#live = false;
    if (this.presentation.studio && this.#overlay && this.#gamePid !== pid) {
      this.#overlay.destroy();
      this.#overlay = undefined;
    }
    const companion =
      process.platform === 'linux' &&
      (process.env?.XDG_SESSION_TYPE === 'wayland' ||
        !!process.env?.WAYLAND_DISPLAY ||
        !process.env?.DISPLAY);
    if (this.#companion !== companion) {
      this.#overlay?.destroy();
      this.#overlay = undefined;
    }
    this.#companion = companion;
    clearTimeout(this.#trackerWatchdog);
    clearTimeout(this.#lanTimer);
    this.#lanTimer = undefined;
    this.#setShortcut(false);
    this.#hiddenByUser = false;
    this.#fullscreenNoticeShown = false;
    this.#gamePid = pid;
    this.#lanOpen = false;
    this.#lanOffered = false;
    this.#lanPrompt = false;
    this.#lanSharing = false;
    this.#syncLanKeys();
    if (this.#nativeClient()) {
      ++this.#startRevision;
      this.#gameVersion = version;
      this.#overlay?.destroy();
      this.#overlay = undefined;
      this.#tracker?.kill();
      this.#tracker = undefined;
      return;
    }
    this.#overlay?.webContents.send('worlds:lan-prompt', false);
    this.#intent = false;
    this.#frame = undefined;
    this.#gameVersion = version;
    this.#expanded = false;
    this.#focusOnReveal = false;
    this.#mouseInteractive = false;
    if (this.#overlay && !this.#overlay.isDestroyed()) {
      this.#overlay.setIgnoreMouseEvents(true);
      this.#overlay.setFocusable(false);
      this.#overlay.hide();
      this.#overlay.webContents.send('worlds:overlay-expanded', false);
    }
    const revision = ++this.#startRevision;
    this.#tracker?.kill();
    this.#tracker = undefined;
    if (this.prepareOverlay) {
      this.#assetsReady = false;
      this.#overlay?.hide();
      void this.prepareOverlay()
        .then((assets) => {
          if (revision !== this.#startRevision || this.#gamePid !== pid) {
            return;
          }
          // The new UI and its narrow preload are shipped together. The release owns the native tracker.
          const url = this.presentation.studio
            ? pathToFileURL(join(this.dist, 'renderer', 'worlds-overlay.html')).href
            : pathToFileURL(assets.renderer).href;
          if (this.#overlayUrl !== url) {
            this.#overlay?.destroy();
            this.#overlay = undefined;
          }
          this.#overlayUrl = url;
          this.#trackerPath = assets.tracker;
          this.#assetsReady = true;
          this.#startGameUi(pid);
        })
        .catch((error) => {
          if (revision !== this.#startRevision) {
            return;
          }
          console.error('[Battly Overlay] Could not prepare release', error);
          if (this.presentation.studio && this.#gamePid === pid && !this.#nativeClient()) {
            this.#assetsReady = true;
            this.#useCompanion();
            return;
          }
          this.emit({
            type: 'notice',
            message:
              'No se pudo descargar Battly Overlay. Puedes gestionar la sala desde Battly Worlds y reintentarlo al abrir otra partida.',
          });
        });
      return;
    }
    this.#startGameUi(pid);
  }
  #startGameUi(pid: number, surface = false): void {
    if (this.#nativeClient() && !surface) {
      return;
    }
    this.#ensureOverlay(surface);
    this.#overlay?.webContents.send('worlds:game-version', this.#gameVersion);
    this.#tracker?.kill();
    if (surface && process.platform !== 'win32') {
      return;
    }
    if (this.#companion) {
      this.#expanded = false;
      this.#overlay?.webContents.send('worlds:overlay-expanded', false);
      // Wayland deliberately does not expose other clients' window geometry.
      // Keep controls available where native window tracking is unavailable.
      this.#setShortcut(true);
      return;
    }
    if (!this.#overlay) {
      return;
    }
    if (surface && this.prepareOverlay && !this.#assetsReady) {
      // The bundled UI can open immediately. Only window capture and
      // process metrics need the signed companion on Windows.
      const owner = this.#surface;
      const revision = this.#startRevision;
      void this.prepareOverlay()
        .then((assets) => {
          if (
            this.#gamePid !== pid ||
            revision !== this.#startRevision ||
            this.#surface !== owner
          ) {
            return;
          }
          this.#trackerPath = assets.tracker;
          this.#assetsReady = true;
          this.#startTracker(pid, true);
        })
        .catch((error) => {
          if (owner === this.#surface) {
            console.warn('[Battly Overlay] Native metrics unavailable', error);
          }
        });
      return;
    }
    this.#startTracker(pid, surface);
  }
  #startTracker(pid: number, surface: boolean) {
    if (!this.#overlay || this.#overlay.isDestroyed()) {
      return;
    }
    const nativeHandle = this.#overlay.getNativeWindowHandle();
    const handle =
      process.platform === 'darwin'
        ? this.#overlay.getMediaSourceId().split(':')[1]
        : (nativeHandle.length === 4
            ? nativeHandle.readUInt32LE()
            : nativeHandle.readBigUInt64LE()
          ).toString();
    const child = (this.#tracker = spawn(
      this.#trackerPath,
      [String(pid), handle, String(process.pid)],
      {
        windowsHide: true,
        stdio: [
          process.platform === 'win32' && this.presentation.studio ? 'pipe' : 'ignore',
          'pipe',
          'ignore',
        ],
      },
    ));
    child.stdin?.on('error', () => this.#talk(false));
    this.#pushTalk();
    if (!surface) {
      this.#trackerWatchdog = setTimeout(() => {
        if (this.#tracker === child && !this.#frame) {
          this.#useCompanion();
        }
      }, 20000);
    }
    this.#trackerWatchdog?.unref();
    child.on('error', (error) => {
      if (this.#tracker !== child) {
        return;
      }
      console.error('[Battly Worlds] Window tracker could not start', error);
      if (surface) {
        return;
      }
      this.#useCompanion();
    });
    child.on('exit', (code, signal) => {
      if (this.#tracker === child) {
        if (code !== 0 && signal === null) {
          console.error('[Battly Worlds] Window tracker exited', { code });
        }
        this.#tracker = undefined;
        this.#frame = undefined;
        this.#talk(false);
        this.#syncLanKeys();
        if (surface) {
          return;
        }
        this.#setShortcut(false);
        this.#overlay?.hide();
        // On Windows a clean tracker exit means the game or its parent has
        // already exited. Don't flash a new companion while the game closes.
        if (this.#gamePid && !(process.platform === 'win32' && code === 0 && signal === null)) {
          this.#useCompanion();
        }
      }
    });
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', (line) => {
      if (
        child !== this.#tracker ||
        !this.#overlay ||
        this.#overlay.isDestroyed() ||
        line.length > 512
      ) {
        return;
      }
      try {
        const frame = JSON.parse(line) as {
          held?: boolean;
          gameMiB?: number;
          cpu?: number;
          gpu?: number;
          hwnd?: string;
          ptt?: boolean;
          mode?: string;
          visible: boolean;
          gameFocused?: boolean;
          overlayFocused?: boolean;
          fullscreen?: boolean;
          exclusiveFullscreen?: boolean;
          x: number;
          y: number;
          width: number;
          height: number;
        };
        if (frame.mode === 'companion') {
          if (!surface) {
            this.#useCompanion();
          }
          return;
        }
        if (!surface && typeof frame.held === 'boolean' && this.#profile?.ptt) {
          this.#talk(frame.held && !!this.#frame?.visible && !this.#expanded);
        }
        if (typeof frame.visible !== 'boolean') {
          return;
        }
        if (surface) {
          this.#frame = frame;
          this.#syncLanKeys();
          if (!frame.visible) {
            this.#talk(false);
            if (this.#surface?.talking) {
              this.#surface.release();
            }
          }
          if (frame.gameMiB !== undefined || frame.hwnd) {
            this.presentation.sample?.(frame);
          }
          return;
        }
        // An invisible frame during Java startup still proves the tracker is alive.
        // Do not fall back to a companion just because Minecraft loads slowly.
        clearTimeout(this.#trackerWatchdog);
        if (this.presentation.studio && (!frame.visible || frame.exclusiveFullscreen)) {
          // A single missing HWND is common on F11 and during the focus handoff.
          // Release shortcuts and input immediately, debounce only the pixels.
          this.#setShortcut(false);
          this.#syncLanKeys(false);
          this.#talk(false);
          if (this.#mouseInteractive) {
            this.#mouseInteractive = false;
            this.#overlay.setIgnoreMouseEvents(true);
          }
          if (!frame.exclusiveFullscreen && this.#frame?.visible && ++this.#unfocusedFrames < 2) {
            return;
          }
          if (this.#hasFocus || this.#expanded || this.#mouseInteractive || this.#held) {
            this.#suspend();
          }
          if (this.#overlay.isVisible()) {
            this.#overlay.hide();
          }
        }
        if (frame.visible && !frame.exclusiveFullscreen) {
          this.#hasFocus = true;
        }
        if (frame.gameMiB !== undefined || frame.hwnd) {
          this.presentation.sample?.(frame);
        }
        if (
          ![frame.x, frame.y, frame.width, frame.height].every(Number.isFinite) &&
          frame.visible
        ) {
          return;
        }
        if (
          [frame.x, frame.y, frame.width, frame.height].every(Number.isFinite) &&
          frame.width > 0 &&
          frame.width <= 32768 &&
          frame.height > 0 &&
          frame.height <= 32768 &&
          Math.abs(frame.x) <= 131072 &&
          Math.abs(frame.y) <= 131072
        ) {
          // Foreground transitions can briefly return another/null HWND while
          // the game window still exists. Require two samples before hiding.
          if (frame.visible) {
            this.#unfocusedFrames = 0;
          } else {
            // Even a brief Alt+Tab can invalidate Chromium's input target before
            // the visibility debounce hides the HUD. Force the next hover to rebind.
            this.#mouseInteractive = false;
            if (!this.presentation.studio) {
              this.#overlay?.setIgnoreMouseEvents(true);
            }
            if (!this.presentation.studio && this.#frame?.visible && ++this.#unfocusedFrames < 2) {
              return;
            }
          }
          this.#frame = frame;
          if (frame.visible && frame.gameFocused && this.#resuming && !this.#blocksOverlay()) {
            this.#finishResume(this.#overlay);
          }
          clearTimeout(this.#trackerWatchdog);
        } else if (this.#frame) {
          // F11 can temporarily destroy/recreate the render window. Apply the
          // same grace period to missing geometry as to a foreground transition.
          if (!this.presentation.studio && this.#frame.visible && ++this.#unfocusedFrames < 2) {
            return;
          }
          this.#frame.visible = false;
        }
        // Keep the menu shortcut available to explain exclusive fullscreen.
        // A blocked surface must not intercept any gameplay bindings.
        this.#setShortcut(frame.visible);
        this.#syncLanKeys();
        this.#place();
      } catch {
        /* Ignore incomplete native frames. */
      }
    });
  }
  #useCompanion(): void {
    clearTimeout(this.#trackerWatchdog);
    const tracker = this.#tracker;
    this.#tracker = undefined;
    tracker?.kill();
    this.#companion = true;
    this.#frame = undefined;
    this.#syncLanKeys();
    this.#overlay?.destroy();
    this.#overlay = undefined;
    this.#ensureOverlay();
    this.#setShortcut(true);
    if (this.#lanPrompt) {
      this.#place();
    }
  }
  #roomHud(): boolean {
    const state = this.#snapshot?.state;
    if (!state || state === 'idle' || state === 'error') {
      return false;
    }
    return (
      this.#settings.overlayEnabled &&
      (this.#profile?.layouts.world?.pinned ?? this.#profile?.mode !== 'competitive')
    );
  }
  #eligible(): boolean {
    if (this.presentation.studio) {
      return this.#live || this.#lanPrompt || this.#lanSharing || this.#roomHud() || this.#expanded;
    }
    return (
      this.#intent ||
      (!!this.#snapshot &&
        ['starting', 'scanning', 'connecting', 'hosting', 'joined'].includes(this.#snapshot.state))
    );
  }
  #setShortcut(active: boolean): void {
    if (this.#nativeClient()) {
      active = false;
    }
    this.#shortcutsActive = active;
    if (active && !this.#blocksOverlay()) {
      this.#playKeysOn();
    } else {
      this.#playKeysOff();
    }
    const { menu, visibility } = this.#settings.shortcuts;
    if (active && !this.#shortcut) {
      if (
        globalShortcut.register(menu, () => {
          if (!this.#shortcutsActive) {
            return;
          }
          if (this.#companion) {
            if (this.#overlay?.isVisible()) {
              this.expand(false);
            } else {
              this.openGamePanel(false);
            }
            return;
          }
          if (this.#blocksOverlay()) {
            this.#explainFullscreen();
            return;
          }
          const wasHidden = this.#hiddenByUser;
          this.#hiddenByUser = false;
          this.#intent = true;
          this.#syncLanKeys();
          this.expand(
            this.#lanPrompt && !this.presentation.studio
              ? false
              : wasHidden || !(this.#resuming?.reopen ?? this.#expanded),
          );
        })
      ) {
        this.#shortcut = menu;
      }
    } else if (!active && this.#shortcut) {
      globalShortcut.unregister(this.#shortcut);
      this.#shortcut = undefined;
    }
    if (active && !this.#hideShortcut) {
      if (
        globalShortcut.register(visibility, () => {
          if (!this.#shortcutsActive || (!this.#eligible() && !this.#resuming)) {
            return;
          }
          this.#hiddenByUser = !this.#hiddenByUser;
          if (this.#hiddenByUser && this.presentation.studio) {
            if (this.#expanded || this.#resuming) {
              this.expand(false);
            } else {
              this.#suspend();
            }
          }
          this.#syncLanKeys();
          this.#place();
        })
      ) {
        this.#hideShortcut = visibility;
      }
    } else if (!active && this.#hideShortcut) {
      globalShortcut.unregister(this.#hideShortcut);
      this.#hideShortcut = undefined;
    }
  }
  #blocksOverlay(): boolean {
    // Older trackers only report geometry: retain their conservative behavior.
    return this.#frame?.exclusiveFullscreen ?? this.#frame?.fullscreen ?? false;
  }
  #explainFullscreen(): void {
    if (this.#fullscreenNoticeShown) {
      return;
    }
    this.#fullscreenNoticeShown = true;
    const message =
      'Battly Worlds sigue conectado. Pulsa F11 para usar el panel en modo ventana; se oculta en pantalla completa para no bloquear los clics del juego.';
    this.emit({ type: 'notice', message });
    if (Notification.isSupported()) {
      const notice = new Notification({
        title: 'Battly Worlds',
        body: this.#text(message),
        silent: true,
      });
      this.#notifications.add(notice);
      notice.on('close', () => this.#notifications.delete(notice));
      notice.show();
    }
  }
  #place(): void {
    if (this.#surface) {
      this.#surface.update();
      return;
    }
    if (this.#nativeClient()) {
      this.#overlay?.hide();
      return;
    }
    const frame = this.#frame,
      overlay = this.#overlay;
    if (!overlay || overlay.isDestroyed() || this.#resuming) {
      return;
    }
    if (this.#companion) {
      if (
        !this.#overlayReady ||
        !this.#gamePid ||
        (!this.#expanded && !this.#lanPrompt) ||
        this.#hiddenByUser
      ) {
        if (overlay.isVisible()) {
          overlay.hide();
        }
        return;
      }
      overlay.setIgnoreMouseEvents(false);
      if (!overlay.isVisible()) {
        if (this.#activateLinuxPanel) {
          overlay.show();
        } else {
          overlay.showInactive();
        }
        overlay.webContents.send('worlds:overlay-reveal');
      }
      return;
    }
    if (
      !this.#overlayReady ||
      !frame?.visible ||
      !this.#eligible() ||
      this.#hiddenByUser ||
      this.#blocksOverlay() ||
      (!this.#settings.overlayEnabled && !this.#expanded && !this.#lanPrompt)
    ) {
      clearInterval(this.#boundsTimer);
      this.#boundsTimer = undefined;
      this.#boundsTarget = '';
      this.#mouseInteractive = false;
      if (overlay.isVisible()) {
        overlay.setIgnoreMouseEvents(true);
        overlay.hide();
      }
      if (frame?.visible && this.#blocksOverlay() && this.#eligible() && !this.#hiddenByUser) {
        this.#explainFullscreen();
      }
      return;
    }
    // Keep gameplay click-through except when the cursor is over the HUD controls.
    const physical = {
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
    };
    const rect = process.platform === 'win32' ? screen.screenToDipRect(null, physical) : physical;
    const width = Math.min(
      this.#expanded ? 406 : this.#lanPrompt ? 340 : this.#preferences.width,
      Math.max(200, rect.width - 24),
    );
    const height = Math.min(
      this.#expanded
        ? 704
        : this.#lanPrompt
          ? this.#compactHeight
          : isMinimalWorldsOverlay(this.#preferences)
            ? 82
            : this.#preferences.height || this.#compactHeight,
      Math.max(64, rect.height - 32),
    );
    this.#moveOverlay(
      overlay,
      this.presentation.studio
        ? rect
        : {
            x:
              rect.x +
              12 +
              Math.round(
                Math.max(0, rect.width - width - 24) *
                  (this.#preferences.offsetX ??
                    (this.#preferences.position.endsWith('right') ? 1 : 0)),
              ),
            y:
              rect.y +
              12 +
              Math.round(
                Math.max(0, rect.height - height - 24) *
                  (this.#preferences.offsetY ??
                    (this.#preferences.position.startsWith('bottom') ? 1 : 0)),
              ),
            width,
            height,
          },
    );
    if (!overlay.isVisible()) {
      // Reassert stacking and hit testing after Alt+Tab/F11. Windows can leave
      // a non-activating HUD behind the restored game's input surface.
      this.#mouseInteractive = false;
      overlay.setIgnoreMouseEvents(true);
      overlay.setAlwaysOnTop(true, 'screen-saver');
      overlay.showInactive();
      if (!this.presentation.studio) {
        overlay.moveTop();
      }
      overlay.webContents.send('worlds:overlay-reveal');
    }
    if (this.#focusOnReveal) {
      this.#focusOnReveal = false;
      overlay.focus();
      overlay.webContents.focus();
      if (
        this.presentation.studio &&
        process.platform === 'win32' &&
        this.#tracker?.stdin?.writable
      ) {
        this.#tracker.stdin.write('open\n');
      }
    }
    this.#syncMouse();
  }
  #moveOverlay(overlay: BrowserWindow, target: Electron.Rectangle): void {
    const key = JSON.stringify(target);
    if (this.#boundsTarget === key) {
      return;
    }
    clearInterval(this.#boundsTimer);
    this.#boundsTimer = undefined;
    this.#boundsTarget = key;
    const animate = this.#animateBounds && overlay.isVisible();
    this.#animateBounds = false;
    if (!animate) {
      overlay.setBounds(target, false);
      return;
    }
    const from = overlay.getBounds();
    const start = Date.now();
    this.#boundsTimer = setInterval(() => {
      if (overlay.isDestroyed()) {
        clearInterval(this.#boundsTimer);
        this.#boundsTimer = undefined;
        return;
      }
      const progress = Math.min(1, (Date.now() - start) / 180);
      const eased = 1 - Math.pow(1 - progress, 3);
      const lerp = (key: keyof Electron.Rectangle) =>
        Math.round(from[key] + (target[key] - from[key]) * eased);
      overlay.setBounds(
        { x: lerp('x'), y: lerp('y'), width: lerp('width'), height: lerp('height') },
        false,
      );
      if (progress === 1) {
        clearInterval(this.#boundsTimer);
        this.#boundsTimer = undefined;
      }
    }, 16);
  }
  #syncMouse(): void {
    const overlay = this.#overlay;
    if (!overlay || overlay.isDestroyed() || !overlay.isVisible() || this.#companion) {
      return;
    }
    if (this.presentation.studio) {
      const active =
        this.#expanded &&
        !this.#unfocusedFrames &&
        !!this.#frame?.visible &&
        !this.#blocksOverlay() &&
        !this.#hiddenByUser;
      if (active !== this.#mouseInteractive) {
        this.#mouseInteractive = active;
        overlay.setIgnoreMouseEvents(!active);
      }
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    const bounds = overlay.getBounds();
    const hovering =
      cursor.x >= bounds.x &&
      cursor.x < bounds.x + bounds.width &&
      cursor.y >= bounds.y &&
      cursor.y < bounds.y + bounds.height;
    if (hovering === this.#mouseInteractive) {
      return;
    }
    this.#mouseInteractive = hovering;
    overlay.setIgnoreMouseEvents(!hovering);
    // Restore Chromium's input target after native hide/show without activating
    // the BrowserWindow or taking keyboard focus away from Minecraft.
    if (hovering) {
      overlay.webContents.focus();
    }
  }
  compactHeight(value: number): void {
    if (this.presentation.studio) {
      return;
    }
    this.#compactHeight = Math.max(64, Math.min(420, Math.ceil(value)));
    if (!this.#expanded) {
      this.#place();
    }
  }
  preferences(): WorldsOverlayPreferences {
    return { ...this.#preferences };
  }
  configure(value: unknown): Promise<void> {
    this.#preferences = normalizeWorldsOverlayPreferences(value);
    this.#place();
    this.#overlay?.webContents.send('worlds:overlay-preferences', this.#preferences);
    const serialized = JSON.stringify(this.#preferences);
    const save = async (): Promise<void> => {
      if (!this.preferencesPath) {
        return;
      }
      await writeFileAtomically(this.preferencesPath, serialized);
    };
    const next = this.#writes.then(save, save);
    this.#writes = next.catch(() => undefined);
    return next;
  }
  #ensureOverlay(surface = false): void {
    if (this.#nativeClient() && !surface) {
      return;
    }
    if ((!surface && !this.#assetsReady) || (this.#overlay && !this.#overlay.isDestroyed())) {
      return;
    }
    this.#overlayReady = false;
    const linuxPanel = !surface && this.#companion;
    const overlay = (this.#overlay = new BrowserWindow({
      title: this.presentation.studio ? 'Battly Overlay' : 'Battly Worlds',
      width: linuxPanel ? 430 : 238,
      height: linuxPanel ? 740 : 62,
      show: false,
      focusable: false,
      frame: linuxPanel,
      transparent: !linuxPanel,
      backgroundColor: linuxPanel ? '#0f1724' : '#00000000',
      resizable: linuxPanel,
      skipTaskbar: !linuxPanel,
      alwaysOnTop: !surface && !linuxPanel,
      hasShadow: false,
      webPreferences: {
        preload: join(this.dist, 'preload', 'worlds-overlay.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        ...(this.presentation.studio ? { partition: 'play-ui' } : {}),
        offscreen: surface,
        backgroundThrottling: !surface && !!this.presentation.studio,
      },
    }));
    overlay.setMenu(null);
    if (surface) {
      this.#surface = new NativeSurface(
        overlay,
        {
          expanded: (opened) => {
            this.#expanded = opened;
            this.#syncLanKeys();
            this.#talk(false);
            if (!opened) {
              this.sendStudio({ type: 'release' });
            }
            if (this.#overlayReady) {
              overlay.webContents.send('worlds:overlay-expanded', opened);
            }
          },
          visibility: () =>
            (this.#live && this.#settings.overlayEnabled) ||
            this.#lanPrompt ||
            this.#lanSharing ||
            this.#roomHud(),
          shortcut: (key, held) => {
            if (key === 'talk') {
              this.#talk(held === true && !!this.#profile?.ptt);
            } else {
              this.presentation.action?.(key, held);
            }
          },
          sample: (value) => this.presentation.sample?.({ ...value, ptt: true }),
          shortcuts: () => this.#profile?.shortcuts,
        },
        this.#strip?.hidden,
      );
    }
    this.presentation.prepare?.(overlay);
    if (!surface && !linuxPanel) {
      overlay.setAlwaysOnTop(true, 'screen-saver');
    }
    if (!surface && !linuxPanel && process.platform === 'darwin') {
      overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    if (linuxPanel) {
      overlay.on('close', (event) => {
        event.preventDefault();
        this.expand(false);
      });
    }
    this.#mouseInteractive = false;
    if (!surface) {
      overlay.setIgnoreMouseEvents(true);
    }
    if (this.presentation.studio && !surface) {
      overlay.on('blur', () => {
        if (
          overlay !== this.#overlay ||
          this.#companion ||
          !this.#expanded ||
          !overlay.isVisible() ||
          overlay.isFocused()
        ) {
          return;
        }
        this.#suspend();
        this.#place();
      });
    }
    overlay.webContents.on('render-process-gone', () => {
      if (this.#overlay !== overlay || overlay.isDestroyed()) {
        return;
      }
      this.#overlayReady = false;
      this.#mouseInteractive = false;
      overlay.setIgnoreMouseEvents(true);
      overlay.hide();
      if (this.presentation.studio) {
        this.#suspend();
        clearTimeout(this.#rescueTimer);
        if (this.#rescue++ < 2) {
          this.#rescueTimer = setTimeout(() => {
            if (
              this.#overlay === overlay &&
              !overlay.isDestroyed() &&
              this.#currentPid &&
              this.#gamePid === this.#currentPid
            ) {
              overlay.webContents.reload();
            }
          }, 500 * this.#rescue);
        }
      }
    });
    overlay.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    overlay.webContents.on('will-navigate', (event) => event.preventDefault());
    const loaded = () => {
      if (this.#overlay !== overlay || overlay.isDestroyed()) {
        return;
      }
      void overlay.webContents.insertCSS?.(scrollbarStyle).catch(() => undefined);
      this.#overlayReady = true;
      clearInterval(this.#mouseTimer);
      if (!this.presentation.studio) {
        this.#mouseTimer = setInterval(() => this.#syncMouse(), 50);
        this.#mouseTimer.unref();
      }
      if (this.#snapshot) {
        overlay.webContents.send(desktopChannels.worldsEvent, {
          type: 'snapshot',
          snapshot: this.#snapshot,
        });
      }
      overlay.webContents.send('worlds:game-version', this.#gameVersion);
      overlay.webContents.send('worlds:lan-prompt', this.#lanPrompt, this.#lanSharing);
      overlay.webContents.send('worlds:overlay-preferences', this.#preferences);
      overlay.webContents.send('worlds:shortcuts', this.#settings.shortcuts);
      if (this.#voiceStatus) {
        overlay.webContents.send(desktopChannels.worldsEvent, this.#voiceStatus);
      }
      if (this.#activity) {
        overlay.webContents.send(desktopChannels.worldsEvent, this.#activity);
      }
      if (this.#voiceChannel) {
        overlay.webContents.send(desktopChannels.worldsEvent, this.#voiceChannel);
      }
      if (surface) {
        overlay.webContents.send('worlds:overlay-expanded', this.#expanded);
        this.#surface?.update();
      } else {
        this.expand(this.#expanded);
      }
      if (this.#access) {
        overlay.webContents.send('play:event', this.#access);
      }
      for (const event of this.#pendingStudio.splice(0)) {
        const worlds = ['invite', 'open', 'closed', 'content-manual', 'voice'].includes(event.type);
        overlay.webContents.send(worlds ? desktopChannels.worldsEvent : 'play:event', event);
      }
      this.#syncLanKeys();
    };
    if (this.presentation.studio) {
      overlay.webContents.on('did-finish-load', loaded);
    } else {
      overlay.webContents.once('did-finish-load', loaded);
    }
    void overlay.loadURL(this.#overlayUrl).catch((error) => {
      if (this.#overlay !== overlay || overlay.isDestroyed()) {
        return;
      }
      this.#overlayReady = false;
      overlay.hide();
      console.error('[Battly Worlds] Overlay page could not load', error);
    });
  }
  gameStopped(): void {
    this.#cancelResume();
    this.#pendingStudio = [];
    this.#access = undefined;
    this.#idleSince = 0;
    this.#strip = undefined;
    this.#activity = undefined;
    this.#surface?.close();
    this.#surface = undefined;
    this.#meter = false;
    this.#currentPid = 0;
    this.#live = false;
    clearTimeout(this.#rescueTimer);
    if (this.presentation.studio) {
      this.#suspend();
      this.#overlay?.destroy();
      this.#overlay = undefined;
      this.#overlayReady = false;
    }
    this.#nativeClients.delete(this.#gamePid);
    this.#nativeActive = false;
    clearInterval(this.#mouseTimer);
    this.#mouseTimer = undefined;
    clearTimeout(this.#trackerWatchdog);
    this.#startRevision++;
    clearInterval(this.#boundsTimer);
    this.#boundsTimer = undefined;
    clearTimeout(this.#lanTimer);
    this.#lanTimer = undefined;
    this.#hiddenByUser = false;
    this.#expanded = false;
    this.#focusOnReveal = false;
    this.#mouseInteractive = false;
    this.#gamePid = 0;
    this.#lanSharing = false;
    this.#lanOpen = false;
    this.#lanOffered = false;
    this.#lanPrompt = false;
    this.#syncLanKeys();
    const overlay = this.#overlay;
    if (overlay && !overlay.isDestroyed()) {
      overlay.setIgnoreMouseEvents(true);
      overlay.setFocusable(false);
      if (!overlay.webContents.isDestroyed?.()) {
        overlay.webContents.send('worlds:lan-prompt', false);
        overlay.webContents.send('worlds:overlay-expanded', false);
      }
      overlay.hide();
    }
    const tracker = this.#tracker;
    this.#tracker = undefined;
    tracker?.kill();
    this.#setShortcut(false);
    this.#frame = undefined;
    this.#intent = false;
  }
  stop(): void {
    const overlay = this.#overlay;
    this.#overlay = undefined;
    this.#overlayReady = false;
    this.gameStopped();
    if (overlay && !overlay.isDestroyed()) {
      overlay.destroy();
    }
    for (const notice of this.#notifications) {
      notice.close();
    }
    this.#notifications.clear();
  }
}
