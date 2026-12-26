import { worldsIcon } from './worlds-icons';

export const directConnectHelp =
  'Si Minecraft se queda en el menú, copia esta dirección y pégala en Multijugador → Conexión directa.';

/** Some Forge warnings interrupt quick play. The local tunnel is still open. */
export function mountWorldsAddress(
  root: HTMLElement,
  copy: (text: string) => Promise<boolean>,
  notice: (message: string) => void,
) {
  root.classList.add('bw-direct-connect');
  root.innerHTML = `
    <code dir="ltr"></code>
    <button type="button" class="bw-secondary" data-copy-address>
      ${worldsIcon('copy')} Copiar dirección
    </button>
  `;
  const label = root.querySelector('code')!;
  const button = root.querySelector('button')!;
  let address = '';
  button.onclick = async () => {
    const text = address;
    if (!text || button.disabled) {
      return;
    }
    button.disabled = true;
    try {
      const copied = await copy(text).catch(() => false);
      if (address === text) {
        notice(copied ? 'Copiado al portapapeles.' : 'No se pudo copiar. Reintentar');
      }
    } finally {
      button.disabled = !address;
    }
  };
  return (value: string) => {
    const port = Number(/^127\.0\.0\.1:(\d{1,5})$/.exec(value)?.[1]);
    const next = port > 0 && port <= 65535 ? value : '';
    if (address !== next) {
      address = next;
      label.textContent = address;
      button.disabled = !address;
    }
    root.hidden = !address;
    return !!address;
  };
}
