import type { MinecraftCrashReport } from '../../shared/minecraft/crash-report-contract';
import { driverVendors } from '../../shared/minecraft/sodium-driver';
import { formatCrashLog } from '../crash-log-format';
import { translateUiText } from '../i18n/dialog-text';
import { button, el, fact, literal } from './crash-components';
import { renderLogLines } from './log-lines';

function highlight(log: HTMLElement, report: MinecraftCrashReport) {
  const evidence = new Set(
    report.issues
      .flatMap((issue) => issue.evidence.map((entry) => formatCrashLog(entry.line).trim()))
      .filter(Boolean),
  );
  const fragments = [...evidence].filter((line) => line.length >= 10).slice(0, 40);
  const matches: HTMLElement[] = [];
  let error: HTMLElement | null = null;
  for (const line of log.querySelectorAll<HTMLElement>('.b-log-line')) {
    const value = line.textContent.trim();
    if (!error && line.classList.contains('b-log-error')) {
      error = line;
    }
    if (evidence.has(value) || fragments.some((fragment) => value.includes(fragment))) {
      line.classList.add('cr-evidence');
      matches.push(line);
    }
  }
  if (!matches.length && error) {
    error.classList.add('cr-evidence');
    matches.push(error);
  }
  return matches;
}

export function technicalLog(
  host: HTMLElement,
  report: MinecraftCrashReport,
  text: string,
  share: (() => void) | undefined,
  notify: (message: string) => void,
) {
  const facts = el('dl', 'cr-versions');
  for (const { driver } of report.issues) {
    if (!driver) {
      continue;
    }
    fact(facts, 'Controlador', driverVendors[driver.vendor]);
    fact(facts, 'Versión instalada', driver.installed);
    fact(facts, 'Versión mínima', driver.required);
  }
  if (report.exitCode !== null) {
    fact(facts, 'Código de salida', String(report.exitCode));
  }
  if (facts.childElementCount) {
    host.append(facts);
  }

  const log = el('pre');
  log.setAttribute('aria-label', translateUiText('Registro de Minecraft'));
  log.dir = 'ltr';
  log.tabIndex = 0;
  log.translate = false;
  log.dataset.crashReportLog = '';
  const block = el('div', 'cr-log');
  const bar = el('div', 'cr-loghead');
  const copy = button(
    'Copiar',
    async () => {
      const ok = await window.battly.writeClipboardText(text).catch(() => false);
      notify(ok ? 'Registro copiado.' : 'No se pudo copiar el diagnóstico.');
    },
    'cr-quiet',
    'copy',
  );
  const source =
    report.sources.length === 1 && !text.includes('===== battly-launch-error.txt =====')
      ? report.sources[0].name
      : '';
  bar.append(source ? literal(source) : el('span', '', 'Registro de Minecraft'), copy);
  block.append(bar, log);
  const tools = el('div', 'cr-tools');
  const save = button(
    'Guardar registro',
    async () => {
      save.disabled = true;
      try {
        if (await window.battly.saveCrashLog(report.id)) {
          notify('Registro guardado.');
        }
      } catch {
        notify('No se pudo guardar el archivo.');
      } finally {
        save.disabled = false;
      }
    },
    'cr-btn',
    'save',
  );
  save.dataset.crashSaveLogs = '';
  const folder = button(
    'Abrir carpeta',
    () =>
      void window.battly
        .openLaunchLogs()
        .catch(() => notify('No se pudo abrir la carpeta de registros.')),
    'cr-quiet',
  );
  tools.append(save);
  if (share) {
    tools.append(button('Crear enlace en mclo.gs', share, 'cr-btn', 'upload'));
  }
  tools.append(folder);
  host.append(block, tools);
  renderLogLines(log, text);
  const matches = highlight(log, report);
  if (!matches.length) {
    return;
  }
  let selected = 0;
  const counter = literal('');
  const locate = () => {
    const line = matches[selected];
    log.scrollTop = line.offsetTop - log.clientHeight / 3;
    counter.textContent = `${selected + 1}/${matches.length}`;
  };
  if (matches.length > 1) {
    const next = button(
      'Ver en el registro',
      () => {
        selected = (selected + 1) % matches.length;
        locate();
      },
      'cr-quiet',
      'next',
    );
    counter.setAttribute('aria-live', 'polite');
    next.append(counter);
    copy.before(next);
  }
  locate();
}
