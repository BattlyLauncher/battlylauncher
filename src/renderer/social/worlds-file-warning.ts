import type { WorldsSnapshot } from '../../shared/social/battly-worlds-contract';
import { setUiText } from '../i18n/dialog-text';
import { setUserText } from '../i18n/ui-translator';
import './worlds-file-warning.css';

type Omissions = Pick<WorldsSnapshot, 'omittedFileCount' | 'omittedFileNames'>;

export function fileWarning(info: Omissions, privateMode = false) {
  const box = document.createElement('div');
  box.className = 'bw-file-warning';
  box.setAttribute('role', 'status');
  const title = document.createElement('strong');
  setUiText(title, 'Archivos sin compartir');
  const count = document.createElement('b');
  count.textContent = String(info.omittedFileCount);
  const heading = document.createElement('div');
  heading.append(title, count);
  box.append(heading);
  const reason = document.createElement('span');
  setUiText(reason, 'Battly no encontró una descarga verificada en Modrinth ni en CurseForge.');
  box.append(reason);
  if (info.omittedFileNames?.length) {
    if (!privateMode) {
      const list = document.createElement('ul');
      list.dir = 'ltr';
      for (const name of info.omittedFileNames) {
        const item = document.createElement('li');
        setUserText(item, name);
        list.append(item);
      }
      box.append(list);
    }
  } else {
    const help = document.createElement('span');
    setUiText(help, 'Pregunta al anfitrión qué archivos faltan antes de entrar.');
    box.append(help);
  }
  const risk = document.createElement('span');
  setUiText(
    risk,
    'Si falta algún archivo, el juego podría fallar o impedir la conexión. Battly no se hace responsable de los errores que esto pueda causar.',
  );
  box.append(risk);
  return box;
}

// Keep the warning, including its scroll position, across room and voice updates.
export function mountFileWarning(after: HTMLElement) {
  let node: HTMLElement | undefined;
  let key = '';
  return (room?: WorldsSnapshot) => {
    const next =
      room?.omittedFileCount && ['hosting', 'joined'].includes(room.state)
        ? room.state + room.code + room.omittedFileCount
        : '';
    if (key === next) {
      return;
    }
    key = next;
    node?.remove();
    node = undefined;
    if (next && room) {
      node = fileWarning(room);
      after.after(node);
    }
  };
}
