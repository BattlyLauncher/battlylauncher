export interface SodiumDriverFailure {
  readonly vendor: 'intel' | 'nvidia' | 'amd';
  readonly installed: string | null;
  readonly required: string | null;
}

export const driverVendors = { intel: 'Intel', nvidia: 'NVIDIA', amd: 'AMD' } as const;

/** Match Sodium's fatal scanner message, never its routine workarounds or LWJGL check. */
export function detectSodiumDriverFailure(text: string): SodiumDriverFailure | null {
  for (const match of text.matchAll(/\bSodium-EarlyDriverScanner\b/gi)) {
    const start = match.index;
    const prefix =
      text
        .slice(Math.max(0, start - 256), start)
        .split('\n')
        .pop() ?? '';
    if (/\[CHAT\]|\/(?:INFO|WARN)\]/i.test(prefix)) {
      continue;
    }
    // Both log4j XML and exported logs can wrap each line with a timestamp.
    const block = text
      .slice(start, start + 2048)
      .split(
        /<\/?log4j:Event\b|\[CHAT\]|\[[^\]\n]{1,60}\/(?:INFO|WARN|ERROR|DEBUG|FATAL)\]/i,
        1,
      )[0];
    const message =
      /The game failed to start because the currently installed (Intel|NVIDIA|AMD) Graphics Driver is not compatible\./i.exec(
        block,
      );
    if (!message || message.index > 512) {
      continue;
    }
    const versions = block.slice(message.index + message[0].length);
    return {
      vendor: message[1].toLowerCase() as SodiumDriverFailure['vendor'],
      installed: /Installed version:\s*(\d{1,6}(?:\.\d{1,6}){1,5})\b/i.exec(versions)?.[1] ?? null,
      required: /Required version:\s*(\d{1,6}(?:\.\d{1,6}){1,5})\b/i.exec(versions)?.[1] ?? null,
    };
  }
  return null;
}

export function sodiumDriverDescription(driver: SodiumDriverFailure): string {
  return `Sodium no puede iniciar Minecraft con el controlador de ${driverVendors[driver.vendor]}.`;
}

/** The log is untrusted. Only open manufacturer pages chosen by Battly. */
export function driverDownloadPage(driver: SodiumDriverFailure, spanish: boolean): string {
  switch (driver.vendor) {
    case 'intel':
      // The Windows driver and the installer expose two names for the same legacy package.
      if (driver.required === '10.18.10.5161' || driver.required === '15.33.53.5161') {
        return spanish
          ? 'https://www.intel.la/content/www/xl/es/download/18606/intel-graphics-driver-for-windows-15-33.html'
          : 'https://www.intel.com/content/www/us/en/download/18606/intel-graphics-driver-for-windows-15-33.html';
      }
      return spanish
        ? 'https://www.intel.la/content/www/xl/es/download-center/home.html'
        : 'https://www.intel.com/content/www/us/en/download-center/home.html';
    case 'nvidia':
      return spanish
        ? 'https://www.nvidia.com/es-es/drivers/'
        : 'https://www.nvidia.com/en-us/drivers/';
    case 'amd':
      return spanish
        ? 'https://www.amd.com/es/support/download/drivers.html'
        : 'https://www.amd.com/en/support/download/drivers.html';
  }
}
