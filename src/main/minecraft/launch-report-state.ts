import type { MinecraftLaunchEvent } from '../../shared/minecraft/launch-contract';
import { LaunchMemoryCancelledError } from './launch-memory-preflight';
import type { SodiumDriverMonitor } from './sodium-driver-monitor';

/** One state per launch, independent of the currently selected game and other running JVMs. */
export class LaunchReportState {
  #clientReady = false;
  #cancelled = false;
  #terminal = false;
  #finalized = false;

  get clientReady(): boolean {
    return this.#clientReady;
  }

  get finalized(): boolean {
    return this.#finalized;
  }

  get cancelled(): boolean {
    return this.#cancelled;
  }

  observe(event: MinecraftLaunchEvent): void {
    if (this.#terminal) {
      return;
    }
    if (event.type === 'client-ready') {
      this.#clientReady = true;
    } else if (
      event.type === 'exit' ||
      (event.type === 'state' && (event.state === 'failed' || event.state === 'exited'))
    ) {
      this.#terminal = true;
    }
  }

  cancel(request: () => boolean): boolean {
    if (this.#terminal || this.#cancelled) {
      return false;
    }
    // Both an external shutdown and a user cancellation can result in SIGTERM.
    this.#cancelled = request();
    return this.#cancelled;
  }

  beginFinalization(): boolean {
    if (this.#finalized) {
      return false;
    }
    this.#terminal = true;
    this.#finalized = true;
    return true;
  }

  async shouldAnalyze(error: unknown, monitor?: SodiumDriverMonitor): Promise<boolean> {
    // Always settle the live monitor, even when the user has cancelled the launch.
    const alreadyShown = await monitor?.finish();
    return !alreadyShown && !this.#cancelled && !(error instanceof LaunchMemoryCancelledError);
  }
}
