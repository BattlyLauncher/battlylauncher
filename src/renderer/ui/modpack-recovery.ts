import { stripElectronErrorPrefix } from '../../shared/ipc-errors';
import {
  curseForgeMissingDownload,
  curseForgeProjectId,
  curseForgeRestricted,
  modpackTimeout,
  type ModInstallRequest,
} from '../../shared/mods/mod-contract';
import { setUiText } from '../i18n/dialog-text';
import { userErrorMessage } from './user-error';

export interface ModpackCatalogAttempt {
  request: ModInstallRequest;
  retry: () => void;
}

const transferError = /^Se (?:agotó el tiempo de espera|interrumpió la conexión) al /;
const transientHttpError = /^No se pudo .+ \(HTTP (?:408|429|500|502|503|504)\)/;
const unsafeDetail = /[\\\r\n]|:\/\/|\b[A-Z]:\/|(?:^|[\s"'«(])\/[\w.]/i;

export function modpackFailure(message: string) {
  const raw = stripElectronErrorPrefix(message);
  const timedOut = raw === modpackTimeout || /\btimeout(?:error)?\b|\btimed out\b/i.test(raw);
  const transfer = transferError.test(raw) || transientHttpError.test(raw);
  const detail = raw.length < 350 && !unsafeDetail.test(raw) ? raw : '';
  let description = userErrorMessage(detail, 'No se pudo instalar el ModPack');
  if (transfer) {
    description = detail || 'Se interrumpió la conexión. Vuelve a intentarlo.';
  } else if (timedOut) {
    description = modpackTimeout;
  }
  return {
    description,
    detail: detail || description,
    retryable: timedOut || transfer,
    restricted: raw === curseForgeRestricted || raw === curseForgeMissingDownload,
  };
}

export function showModpackRecovery(
  dialog: HTMLDialogElement,
  failure: ReturnType<typeof modpackFailure>,
  chooseFile: () => void,
  catalog?: ModpackCatalogAttempt,
): void {
  const actions = dialog.querySelector<HTMLElement>('[data-modpack-recovery]')!;
  actions.replaceChildren();
  const add = (label: string, run: () => void | Promise<void>): HTMLButtonElement => {
    const button = document.createElement('button');
    button.className = actions.childElementCount ? 'button is-outlined is-info' : 'button is-info';
    button.type = 'button';
    setUiText(button, label);
    button.onclick = () => void run();
    actions.append(button);
    return button;
  };
  const request = catalog?.request;
  const restricted = failure.restricted && request && curseForgeProjectId(request.projectId);
  if (restricted) {
    const open = add('Abrir en CurseForge', async () => {
      open.disabled = true;
      try {
        await window.battly.openModrinthProject(request.projectId, request.projectType);
      } catch (error) {
        if (actions.contains(open)) {
          setUiText(
            dialog.querySelector<HTMLElement>('[data-modpack-install-item]')!,
            userErrorMessage(error),
          );
        }
      } finally {
        open.disabled = false;
      }
    });
  }
  if (failure.retryable && catalog) {
    add('Reintentar', catalog.retry);
  } else if ((failure.retryable && !catalog) || (restricted && !request.destinationServerId)) {
    add('Elegir archivo', () => {
      dialog.close();
      chooseFile();
    });
  }
}
