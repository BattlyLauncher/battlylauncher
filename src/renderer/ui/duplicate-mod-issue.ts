import type {
  MinecraftCrashIssue,
  MinecraftCrashMod,
  MinecraftCrashRepair,
} from '../../shared/minecraft/crash-report-contract';
import { button, el, icon, literal } from './crash-components';
import { translateUiText } from '../i18n/dialog-text';

function modRow(
  mod: MinecraftCrashMod,
  repair: MinecraftCrashRepair | undefined,
  duplicate: boolean,
  select: (repair: MinecraftCrashRepair) => void,
) {
  const row = el('div', 'cr-row cr-mod');
  const copy = el('div');
  if (mod.icon) {
    const image = el('img', 'cr-mod-icon');
    image.alt = '';
    image.onerror = () => image.replaceWith(icon('cube'));
    image.src = mod.icon;
    row.append(image);
  } else {
    row.append(icon('cube'));
  }
  const name = el('h2');
  name.append(literal(mod.name));
  if (mod.version) {
    name.append(' ', literal(mod.version));
  }
  const game = repair?.mod?.gameVersion;
  const detail = el('p');
  if (mod.missing) {
    detail.append(el('span', '', 'Falta este mod'));
  }
  const note = [mod.file, game ? 'Minecraft ' + game : ''].filter(Boolean).join(' · ');
  if (note) {
    detail.append(literal(note));
  }
  copy.append(name);
  if (detail.childElementCount) {
    copy.append(detail);
  }
  row.append(copy);
  if (repair) {
    const action = button(duplicate ? 'Desactivar esta copia' : 'Desactivar', () => select(repair));
    action.setAttribute('aria-label', translateUiText(repair.label));
    action.dataset.crashRepair = repair.id;
    row.append(action);
  }
  return row;
}

export function affectedMods(
  issue: MinecraftCrashIssue,
  select: (repair: MinecraftCrashRepair) => void,
) {
  const list = el('div', 'cr-mods');
  const duplicate = issue.id === 'duplicate-mods';
  const remaining = new Map(
    issue.repairs.filter((r) => r.kind === 'disable-mod').map((r) => [r.id, r]),
  );
  for (const mod of issue.mods ?? []) {
    const repair = mod.repairId ? remaining.get(mod.repairId) : undefined;
    list.append(modRow(mod, repair, duplicate, select));
    if (repair) {
      remaining.delete(repair.id);
    }
  }
  // Old reports can have valid per-file actions without any parsed JAR metadata.
  for (const repair of remaining.values()) {
    const file = repair.label.replace(/^Desactivar\s+/u, '');
    list.append(
      modRow(
        {
          id: repair.id,
          name: repair.mod?.name || file,
          version: repair.mod?.version ?? undefined,
          file: repair.mod?.name ? file : undefined,
        },
        repair,
        duplicate,
        select,
      ),
    );
  }
  return list;
}
