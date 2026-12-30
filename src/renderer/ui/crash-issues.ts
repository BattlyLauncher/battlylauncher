import type {
  MinecraftCrashIssue,
  MinecraftCrashRepair,
} from '../../shared/minecraft/crash-report-contract';
import { button, el, option, paragraph } from './crash-components';
import { affectedMods, mixinOptions } from './duplicate-mod-issue';
import { launchFacts } from './launch-guidance';
import { driverLink, sodiumOptions } from './sodium-driver-issue';

interface IssueActions {
  select: (repair: MinecraftCrashRepair) => void;
  applyMixin: (repair: MinecraftCrashRepair) => void;
  retry?: () => void;
  settings?: (page: 'java' | 'ram' | 'accounts') => void;
}

export function solutions(issue: MinecraftCrashIssue, actions: IssueActions, primary: boolean) {
  if (issue.driver) {
    return sodiumOptions(issue, actions.select);
  }
  if (issue.id === 'mixin-conflict' && issue.mixinConflict) {
    return mixinOptions(issue, issue.mixinConflict, actions.applyMixin, primary);
  }
  const options = el('div', 'cr-options');
  const mods = affectedMods(issue, actions.select);
  const duplicate =
    issue.id === 'duplicate-mods' && issue.repairs.some((r) => r.kind === 'disable-mod');
  const repairs = issue.repairs.filter((r) => r.kind !== 'disable-mod');
  const suggested =
    repairs.find((r) => r.kind === 'install-mod-dependency') ??
    repairs.find((r) => r.kind === 'resolve-mod-conflict') ??
    repairs[0];
  const manual = el('div', 'cr-advice');
  if (duplicate) {
    manual.append(
      paragraph(
        'Minecraft solo puede usar una copia de cada mod. Desactiva las que no quieras usar.',
      ),
    );
  } else if (issue.description && issue.description !== issue.title) {
    manual.append(paragraph(issue.description));
  }
  const facts = launchFacts(issue);
  if (facts.childElementCount) {
    manual.append(facts);
  }
  if (manual.childElementCount) {
    options.append(manual);
  }

  if (
    [
      'vulkan-loader',
      'vulkan-device',
      'opengl-driver',
      'opengl-gpu-fence',
      'gpu-native-crash',
    ].includes(issue.id)
  ) {
    const links = el('div', 'cr-links');
    for (const vendor of ['intel', 'nvidia', 'amd'] as const) {
      links.append(driverLink({ vendor, installed: null, required: null }));
    }
    options.append(links);
  }

  const renderRepair = (repair: MinecraftCrashRepair) => {
    const apply = button(
      'Reparar con Battly',
      () => actions.select(repair),
      repair === suggested && primary ? 'cr-btn cr-primary' : 'cr-btn',
    );
    apply.dataset.crashRepair = repair.id;
    return option('wrench', repair.label, repair.description, apply);
  };
  if (suggested) {
    options.append(renderRepair(suggested));
  }
  if (mods.childElementCount) {
    options.append(mods);
  }
  if (repairs.length > 1) {
    const more = el('details', 'cr-more');
    more.append(el('summary', '', 'Ver otras soluciones'));
    for (const repair of repairs) {
      if (repair !== suggested) {
        more.append(renderRepair(repair));
      }
    }
    options.append(more);
  }
  if (!issue.repairs.length) {
    const links = el('div', 'cr-links');
    if (actions.settings) {
      if (
        [
          'wrong-java',
          'java-spawn-missing',
          'invalid-heap-size',
          'bad-jvm-argument',
          'java-spawn-denied',
          'native-architecture',
          'legacy-launchwrapper',
          'forge-java-module',
          'optifine-windows-exit-126',
        ].includes(issue.id)
      ) {
        links.append(button('Ajustes de Java', () => actions.settings?.('java')));
      }
      if (
        [
          'java-heap',
          'native-memory',
          'jvm-reservation',
          'metaspace',
          'invalid-heap-size',
        ].includes(issue.id)
      ) {
        links.append(button('Configuración de RAM', () => actions.settings?.('ram')));
      }
      if (issue.id === 'session-expired') {
        links.append(button('Cuentas', () => actions.settings?.('accounts')));
      }
    }
    if (actions.retry && primary) {
      const retry = button('Volver a intentarlo', actions.retry, 'cr-btn cr-primary', 'play');
      retry.dataset.crashRetry = '';
      links.append(retry);
    }
    if (links.childElementCount) {
      options.append(links);
    }
  }
  return options;
}
