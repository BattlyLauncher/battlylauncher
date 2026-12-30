import type {
  MinecraftCrashIssue,
  MinecraftCrashMod,
  MinecraftCrashRepair,
} from '../../shared/minecraft/crash-report-contract';
import { button, el, icon, literal, paragraph } from './crash-components';
import { translateUiText } from '../i18n/dialog-text';

function modRow(
  mod: MinecraftCrashMod,
  repair: MinecraftCrashRepair | undefined,
  duplicate: boolean,
  select: (repair: MinecraftCrashRepair) => void,
  mixin?: { target?: string; primary: boolean },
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
  const note = [mod.file, mixin?.target ?? (game ? 'Minecraft ' + game : '')]
    .filter(Boolean)
    .join(' · ');
  if (note) {
    detail.append(literal(note));
  }
  copy.append(name);
  if (detail.childElementCount) {
    copy.append(detail);
  }
  row.append(copy);
  if (mixin && repair) {
    const action = button(
      `Desactivar ${mod.name || mod.id}`,
      () => select(repair),
      mixin.primary ? 'cr-btn cr-primary' : 'cr-btn',
    );
    action.dataset.crashRepair = repair.id;
    const backup = paragraph('Battly guardará una copia para que puedas deshacer el cambio.');
    backup.id = 'cr-mixin-' + repair.id;
    action.setAttribute('aria-describedby', backup.id);
    copy.append(backup);
    row.append(action);
  } else if (repair) {
    const action = button(duplicate ? 'Desactivar esta copia' : 'Desactivar', () => select(repair));
    action.setAttribute('aria-label', translateUiText(repair.label));
    action.dataset.crashRepair = repair.id;
    row.append(action);
  }
  return row;
}

// Only the failed injection can have a one-click action. Other participants may
// have changed the same code without causing the crash.
export function mixinOptions(
  issue: MinecraftCrashIssue,
  conflict: NonNullable<MinecraftCrashIssue['mixinConflict']>,
  apply: (repair: MinecraftCrashRepair) => void,
  primary: boolean,
) {
  const options = el('div', 'cr-options cr-mixin');
  const advice = el('div', 'cr-advice');
  const list = el('div', 'cr-mods');
  const { failed, participants, disable, target } = conflict;
  const mods = issue.mods ?? [];
  const owner = mods.find((mod) => mod.id === failed);
  const [repair] = issue.repairs;
  const verified =
    issue.confidence === 'high' &&
    issue.repairs.length === 1 &&
    !repair.requiresFileSelection &&
    (repair.kind === 'disable-mod' || repair.kind === 'resolve-mod-conflict') &&
    disable.length === 1 &&
    disable[0] === failed &&
    !!owner?.repairId &&
    owner.repairId === repair.id &&
    participants.includes(failed) &&
    participants.length === mods.length &&
    new Set(mods.map((mod) => mod.id)).size === mods.length &&
    new Set(mods.map((mod) => mod.file?.toLowerCase())).size === mods.length &&
    mods.every(
      (mod) =>
        participants.includes(mod.id) &&
        mod.file &&
        !mod.missing &&
        (mod === owner || !mod.repairId),
    );
  const name = owner?.name || failed;
  const summary = el('p');
  if (participants.length > 1) {
    summary.append(el('span', '', 'Varios mods intentan modificar el mismo código.'), ' ');
  }
  summary.append(el('span', '', `Minecraft no pudo aplicar el cambio de ${name}.`));
  if (!verified) {
    summary.append(' ', el('span', '', 'Battly no sabe con certeza qué archivo desactivar.'));
  }
  advice.append(summary);
  options.append(advice, list);

  if (owner) {
    list.append(modRow(owner, verified ? repair : undefined, false, apply, { target, primary }));
  }
  for (const mod of mods) {
    if (mod !== owner) {
      list.append(modRow(mod, undefined, false, apply));
    }
  }
  return options;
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
