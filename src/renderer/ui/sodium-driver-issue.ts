import type {
  MinecraftCrashIssue,
  MinecraftCrashRepair,
} from '../../shared/minecraft/crash-report-contract';
import {
  driverDownloadPage,
  driverVendors,
  type SodiumDriverFailure,
} from '../../shared/minecraft/sodium-driver';
import { translateUiText } from '../i18n/dialog-text';
import { setUserText } from '../i18n/ui-translator';
import { button, el, icon, option } from './crash-components';

export function driverLink(driver: SodiumDriverFailure, primary = false) {
  const vendor = driverVendors[driver.vendor];
  const link = el('a', primary ? 'cr-btn cr-primary' : 'cr-btn');
  link.href = driverDownloadPage(driver, document.documentElement.lang.startsWith('es'));
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const label = el('span');
  if (primary) {
    link.append(el('span', '', `Abrir web de ${vendor}`));
  } else {
    setUserText(label, vendor);
    link.append(label);
  }
  link.append(icon('arrow'));
  return link;
}

export function driverSummary(driver: SodiumDriverFailure) {
  const p = el('p');
  const message = translateUiText(
    `Sodium necesita una versión más reciente del controlador gráfico de ${driverVendors[driver.vendor]}.`,
  );
  const pos = message.indexOf('Sodium');
  if (pos < 0) {
    setUserText(p, message);
  } else {
    p.translate = false;
    p.append(message.slice(0, pos), el('strong', '', 'Sodium'), message.slice(pos + 6));
  }
  return p;
}

export function sodiumOptions(
  issue: MinecraftCrashIssue,
  select: (repair: MinecraftCrashRepair) => void,
) {
  const options = el('div', 'cr-options');
  if (!issue.driver) {
    return options;
  }
  options.append(
    option(
      'display',
      'Actualizar el controlador',
      'Instala la nueva versión y reinicia el equipo para seguir jugando con Sodium.',
      driverLink(issue.driver, true),
    ),
  );
  const disable = issue.repairs.find((repair) => repair.kind === 'disable-mod');
  const mod = issue.mods?.find((item) => item.id === 'sodium');
  const glyph = el('img', 'cr-mod-icon');
  if (mod?.icon) {
    glyph.src = mod.icon;
    glyph.alt = '';
    glyph.onerror = () => glyph.replaceWith(icon('cube'));
  }
  options.append(
    option(
      mod?.icon ? glyph : 'cube',
      'Jugar sin Sodium',
      disable
        ? 'El juego podría ir más lento. Podrás volver a activar el mod cuando quieras.'
        : 'Battly no ha podido identificar un único archivo de Sodium en la carpeta de mods.',
      disable ? button('Desactivar Sodium', () => select(disable)) : undefined,
    ),
  );
  return options;
}
