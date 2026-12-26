import type { MinecraftCrashRepair } from '../../shared/minecraft/crash-report-contract';
import { setUiText } from '../i18n/dialog-text';
import { setUserText } from '../i18n/ui-translator';
import { el } from './crash-components';

export function showCrashRepairProgress(
  host: HTMLElement,
  reportId: string,
  repair: MinecraftCrashRepair,
) {
  const status = el('div', 'cr-step');
  status.setAttribute('role', 'status');
  const title = el(
    'h2',
    '',
    repair.kind === 'install-mod-dependency'
      ? 'Buscando una solución compatible…'
      : 'Aplicando solución…',
  );
  const detail = el('p');
  const progress = el('progress');
  status.append(title, detail, progress);
  host.replaceChildren(status);
  return window.battly.onCrashRepairProgress((event) => {
    if (event.reportId !== reportId || event.repairId !== repair.id) {
      return;
    }
    setUiText(
      title,
      event.phase === 'searching'
        ? 'Buscando una solución compatible…'
        : event.phase === 'installing'
          ? 'Instalando mod…'
          : 'Aplicando solución…',
    );
    setUserText(detail, event.mod ?? '');
  });
}
