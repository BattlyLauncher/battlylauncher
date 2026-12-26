import { setTimeout as delay } from 'node:timers/promises';
import {
  isMinecraftClientReadyMessage,
  type MinecraftLaunchEvent,
} from '../../shared/minecraft/launch-contract';
import { detectSodiumDriverFailure } from '../../shared/minecraft/sodium-driver';

/**
 * Sodium logs the failure before opening a blocking native dialog. Waiting for
 * Java to exit would leave the launcher showing the progress bar indefinitely.
 */
export class SodiumDriverMonitor {
  #block = '';
  #ended = false;
  #timer?: ReturnType<typeof setTimeout>;
  #report?: Promise<boolean>;

  constructor(private readonly show: (log: string) => Promise<boolean>) {}

  get blocked(): boolean {
    return !!this.#report || !!this.#timer;
  }

  observe(event: MinecraftLaunchEvent): void {
    if (this.#ended || event.type !== 'log') {
      return;
    }
    // A visible GLFW window can precede the scanner. Actual rendering ends
    // this check so messages from a server cannot trigger a startup repair.
    if (isMinecraftClientReadyMessage(event.message)) {
      this.#stop();
      return;
    }
    if (!this.#timer && /\bSodium-EarlyDriverScanner\b/i.test(event.message)) {
      this.#block = '';
    } else if (!this.#block) {
      return;
    }
    this.#block = (this.#block + event.message + '\n').slice(0, 4096);
    const failure = detectSodiumDriverFailure(this.#block);
    if (failure?.required) {
      this.#publish();
    } else if (failure && !this.#timer) {
      // Some builds omit the version lines. Give separate stdout events time to arrive.
      this.#timer = setTimeout(() => this.#publish(), 300);
    } else if (!failure && (this.#block.length >= 4096 || this.#block.includes('</log4j:Event>'))) {
      this.#block = '';
    }
  }

  #publish(): void {
    const log = this.#block;
    this.#stop();
    this.#report = this.show(log);
  }

  #stop(): void {
    this.#ended = true;
    this.#block = '';
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Skip a second report on exit only if the live report was delivered. */
  finish(): Promise<boolean> | boolean {
    this.#stop();
    return this.#report ?? false;
  }
}

export interface SodiumRepairTarget {
  readonly launchId: symbol;
  readonly pid: number;
  readonly reportId: string;
  readonly repairId: string;
  readonly senderId: number;
}

function hasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Called only after the user confirms the specific live report's disable action. */
export async function stopForSodiumRepair(
  target: SodiumRepairTarget,
  active: ReadonlyMap<symbol, unknown>,
  games: ReadonlyMap<symbol, { pid: number }>,
  cancel: (id: symbol) => boolean,
): Promise<boolean> {
  const { launchId, pid } = target;
  if ([...active.keys(), ...games.keys()].some((id) => id !== launchId)) {
    return false;
  }
  if (games.has(launchId) && !hasExited(pid)) {
    if (!active.has(launchId) || games.get(launchId)?.pid !== pid || !cancel(launchId)) {
      return false;
    }
  }
  // The isolated core can resolve its cancellation before Windows releases the JAR.
  const deadline = Date.now() + 10_000;
  while (active.has(launchId) || games.has(launchId) || !hasExited(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(100);
  }
  return true;
}
