import { worldsIcon, type WorldsIcon } from '../social/worlds-icons';
import { attempt, closeChoices, node } from './ui';
import './worlds-modal.css';

let dismiss: ((restoreFocus: boolean) => void) | undefined;

export function closeWorldsModal(restoreFocus = true): boolean {
  if (!dismiss) {
    return false;
  }
  dismiss(restoreFocus);
  return true;
}

export function worldsModalOpen(): boolean {
  return !!dismiss;
}

// The same DOM is painted into Minecraft's texture and the desktop fallback.
// Closing is synchronous so a previous session can't close a newly opened layer.
export function openWorldsModal(
  title: string,
  icon: WorldsIcon,
  kind: 'friends' | 'report' | 'confirm',
) {
  if (dismiss) {
    return;
  }
  closeChoices();
  const opener = document.activeElement;
  const layer = node('div', 'worlds-layer');
  const dialog = node('section', 'worlds-modal');
  dialog.dataset.worldsModal = kind;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'worlds-modal-title');
  const heading = node('h2', '', title);
  heading.id = 'worlds-modal-title';
  const mark = node('span', 'worlds-modal-icon');
  mark.innerHTML = worldsIcon(icon);
  const x = node('button', 'worlds-modal-close');
  x.type = 'button';
  x.setAttribute('aria-label', 'Cerrar');
  x.innerHTML = worldsIcon('close');
  dialog.append(node('header', 'worlds-modal-header', mark, heading, x));
  layer.append(dialog);
  const background = Array.from(document.body.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && !child.inert,
  );
  for (const child of background) {
    child.inert = true;
  }
  document.body.append(layer);
  dismiss = (restore) => {
    dismiss = undefined;
    closeChoices();
    layer.remove();
    for (const child of background) {
      child.inert = false;
    }
    if (restore && opener instanceof HTMLElement && opener.isConnected) {
      opener.focus({ preventScroll: true });
    }
  };
  const close = () => {
    if (layer.isConnected) {
      closeWorldsModal();
    }
  };
  x.onclick = close;
  layer.onclick = (event) => {
    if (event.target === layer) {
      close();
    }
  };
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') {
      return;
    }
    const items = Array.from(
      dialog.querySelectorAll<HTMLElement>('button, input, textarea, select, [tabindex]'),
    ).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.checkVisibility());
    const first = items.at(0),
      last = items.at(-1);
    if (first && last && document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  });
  return { dialog, close };
}

export function confirmWorlds(
  title: string,
  detail: string,
  action: () => Promise<unknown>,
  danger = false,
) {
  const modal = openWorldsModal(title, danger ? 'leave' : 'room', 'confirm');
  if (!modal) {
    return;
  }
  const { dialog, close } = modal;
  const cancel = node('button', '', 'Cancelar');
  const ok = node('button', danger ? 'danger' : 'primary', 'Confirmar');
  cancel.onclick = close;
  ok.onclick = () => {
    if (!dialog.isConnected) {
      return;
    }
    close();
    attempt(action);
  };
  const text = node('p', 'worlds-modal-detail', detail);
  text.id = 'worlds-modal-detail';
  dialog.setAttribute('aria-describedby', text.id);
  dialog.append(text, node('div', 'worlds-modal-actions', cancel, ok));
  cancel.focus({ preventScroll: true });
}

export function confirmLeaveWorld(hosting: boolean, leave: () => Promise<unknown>) {
  confirmWorlds(
    hosting ? 'Cerrar la sala' : 'Salir de la sala',
    hosting ? 'Se desconectarán los invitados.' : '¿Salir de este mundo?',
    leave,
    true,
  );
}
