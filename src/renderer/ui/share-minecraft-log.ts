import { setUiText } from '../i18n/dialog-text';
import { askBattly } from './ask-modal';

export async function shareMinecraftLog(
  button: HTMLButtonElement,
  status: HTMLElement,
  readLog: () => string | Promise<string>,
  canShare: () => boolean,
): Promise<void> {
  if (button.hasAttribute('aria-busy') || !canShare()) {
    return;
  }
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    const confirmed = await askBattly({
      title: 'Subir a mclo.gs',
      text: 'Cualquiera que tenga el enlace podrá leer el registro.',
      focusCancel: true,
    });
    if (!confirmed) {
      return;
    }
    setUiText(status, 'Subiendo a mclo.gs…');
    const url = await window.battly.uploadMinecraftLog(await readLog());
    const copied = await window.battly.writeClipboardText(url).catch(() => false);
    if (copied) {
      setUiText(status, 'Enlace copiado.');
      status.append(` ${url}`);
    } else {
      status.textContent = url;
    }
  } catch {
    setUiText(status, 'No se pudo subir el registro a mclo.gs.');
  } finally {
    button.removeAttribute('aria-busy');
    button.disabled = !canShare();
  }
}
