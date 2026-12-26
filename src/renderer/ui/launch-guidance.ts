import type { MinecraftCrashIssue } from '../../shared/minecraft/crash-report-contract';
import type { MinecraftLaunchEvent } from '../../shared/minecraft/launch-contract';
import { el, fact, paragraph } from './crash-components';
import { setUiText } from '../i18n/dialog-text';
import { setUserText } from '../i18n/ui-translator';

export function renderDownloadRetry(
  status: HTMLElement,
  event: Extract<MinecraftLaunchEvent, { type: 'download-retry' }>,
): void {
  const message =
    event.reason === 'locked'
      ? `Reintento ${event.attempt}. Esperando a que se libere el archivo…`
      : event.reason === 'integrity'
        ? `Reintento ${event.attempt}. Descargando y verificando otra copia…`
        : `Reintento ${event.attempt} con más tiempo de espera…`;
  // Keep the translator's source on the temporary label. The next progress
  // event replaces it, even on surfaces which write directly to textContent.
  delete status.dataset.uiSource;
  status.removeAttribute('title');
  const label = document.createElement('span');
  setUiText(label, message);
  status.replaceChildren(label);
  if (event.reason === 'locked' && event.holders?.length) {
    const names = document.createElement('bdi');
    names.className = 'launch-file-holders';
    setUserText(names, event.holders.join(', '));
    status.append(names);
  }
}

export function launchFacts(issue: MinecraftCrashIssue) {
  const facts = el('div', 'cr-guidance');
  const hint = issue.guidance;
  if (!hint) {
    return facts;
  }
  const list = el('dl', 'cr-versions');
  fact(list, 'Archivo afectado', hint.file);
  if (hint.inactivityMs) {
    fact(list, 'Tiempo sin recibir datos', `${hint.inactivityMs / 1000} s`);
  }
  if (hint.windows) {
    fact(list, 'Programas que tienen abierto el archivo', hint.windows.holders.join(', '));
    fact(list, 'Bloqueo registrado por Windows', hint.windows.policy);
    if (!hint.windows.policy && !hint.windows.holders.length) {
      facts.append(paragraph('Windows no ha identificado el programa responsable.'));
    }
  }
  if (list.childElementCount) {
    facts.prepend(list);
  }
  return facts;
}
