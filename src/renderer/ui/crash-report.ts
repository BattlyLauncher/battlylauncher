import type {
  MinecraftCrashIssue,
  MinecraftCrashRepair,
  MinecraftCrashReport,
} from '../../shared/minecraft/crash-report-contract';
import grass from '../legacy/assets/images/icons/minecraft.png?url';
import fabric from '../legacy/assets/images/icons/fabric.png?url';
import forge from '../legacy/assets/images/icons/forge.png?url';
import neoforge from '../legacy/assets/images/icons/neoforge.png?url';
import quilt from '../legacy/assets/images/icons/quilt.png?url';
import { formatCrashLog } from '../crash-log-format';
import { setUiText } from '../i18n/dialog-text';
import { uiLocale } from '../i18n/locale';
import { crashArt } from './crash-art';
import { button, el, icon, literal, paragraph } from './crash-components';
import { solutions } from './crash-issues';
import { technicalLog } from './crash-log-view';
import { showCrashRepairProgress } from './crash-repair-progress';
import { driverSummary } from './sodium-driver-issue';

export interface CrashLaunch {
  instanceId: string | null;
  profile: {
    name?: string;
    version: string;
    loader: string | null;
    loaderVersion: string | null;
    installOnly?: boolean;
  };
  start: (allowDuplicateMods?: boolean) => void;
}

type Settings = (page: 'java' | 'ram' | 'accounts') => void;
const loaders = new Map([
  ['fabric', ['Fabric', fabric]],
  ['forge', ['Forge', forge]],
  ['neoforge', ['NeoForge', neoforge]],
  ['quilt', ['Quilt', quilt]],
]);

function launchMeta(host: HTMLElement, profile?: CrashLaunch['profile']) {
  const part = (name: string, src?: string) => {
    if (host.childElementCount) {
      host.append(el('span', 'cr-sep'));
    }
    if (src) {
      const image = el('img');
      image.src = src;
      image.alt = '';
      host.append(image);
    }
    host.append(literal(name));
  };
  if (!profile) {
    part('Battly Launcher', grass);
    return;
  }
  part(('Minecraft ' + profile.version).trim(), grass);
  const loader = profile.loader?.toLowerCase();
  if (loader && loader !== 'vanilla' && loader !== 'minecraft') {
    const info = loaders.get(loader);
    part(
      [info?.[0] ?? profile.loader, profile.loaderVersion]
        .filter((s) => s && s !== 'latest')
        .join(' '),
      info?.[1],
    );
  }
  if (profile.name) {
    part(profile.name);
  }
}

let active: CrashPanel | undefined;

export function openCrashReport(
  report: MinecraftCrashReport,
  launch: CrashLaunch | null,
  settings: Settings,
) {
  const dialog = document.querySelector<HTMLDialogElement>('[data-crash-report-dialog]');
  if (!dialog) {
    return;
  }
  active = new CrashPanel(dialog, report, launch, settings);
  active.diagnosis();
}

export function openCrashHistory() {
  const dialog = document.querySelector<HTMLDialogElement>('[data-crash-report-dialog]');
  if (!dialog || dialog.open) {
    return;
  }
  active = new CrashPanel(dialog, null, null);
  void active.history();
}

class CrashPanel {
  private readonly body: HTMLElement;
  private readonly heading: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly scene: HTMLImageElement;
  private readonly tools: HTMLElement;
  private readonly technical: HTMLElement;
  private readonly status: HTMLElement;
  private readonly close: HTMLButtonElement;
  private readonly log: string;
  private readonly applied = new Map<string, string>();
  private revision = 0;
  private busy = false;
  private sharedUrl = '';

  constructor(
    private readonly dialog: HTMLDialogElement,
    private readonly report: MinecraftCrashReport | null,
    private readonly launch: CrashLaunch | null,
    private readonly settings?: Settings,
  ) {
    const get = <T extends HTMLElement = HTMLElement>(name: string) =>
      dialog.querySelector<T>('[data-crash-' + name + ']')!;
    this.body = get('report-issues');
    this.heading = get('report-title');
    this.summary = get('report-summary');
    this.scene = get<HTMLImageElement>('scene');
    this.status = get('report-status');
    this.tools = get('tools');
    this.technical = get('log-content');
    this.close = get<HTMLButtonElement>('report-close');
    this.close.replaceChildren(icon('close'));
    this.close.onclick = () => dialog.close();
    this.close.disabled = false;
    dialog.oncancel = (event) => {
      if (this.busy) {
        event.preventDefault();
      }
    };
    dialog.onclose = () => {
      if (dialog.open || active !== this) {
        return;
      }
      active = undefined;
      this.technical.replaceChildren();
      this.body.replaceChildren();
      this.tools.replaceChildren();
      this.summary.replaceChildren();
      dialog.onclose = dialog.oncancel = this.close.onclick = null;
    };
    this.log = report && report.stage !== 'preflight' ? formatCrashLog(report.rawLog) : '';
    const meta = get('meta');
    meta.replaceChildren();
    launchMeta(meta, launch?.profile ?? report?.launchRequest);
  }

  private notify(message: string) {
    this.status.replaceChildren();
    if (message) {
      this.status.append(el('span', '', message));
      this.status.scrollIntoView({ block: 'nearest' });
    }
  }

  private page(title: string, summary: string | HTMLElement, art: string) {
    this.revision++;
    this.dialog.scrollTop = 0;
    this.technical.hidden = true;
    this.technical.replaceChildren();
    this.tools.replaceChildren();
    this.tools.hidden = true;
    this.body.replaceChildren();
    this.notify('');
    setUiText(this.heading, title);
    this.summary.replaceChildren(
      ...(typeof summary === 'string' ? paragraph(summary) : summary).childNodes,
    );
    this.scene.src = crashArt(art);
    if (!this.dialog.open) {
      this.dialog.showModal();
    }
    this.heading.focus({ preventScroll: true });
  }

  private header() {
    const issue = this.report?.issues[0];
    const title =
      this.report?.stage === 'preflight'
        ? 'Revisa los mods antes de iniciar'
        : this.launch?.profile.installOnly
          ? 'No se pudo completar la instalación'
          : this.report?.clientReady
            ? 'Minecraft se cerró inesperadamente'
            : 'Minecraft no pudo iniciarse';
    this.page(
      title,
      issue?.driver
        ? driverSummary(issue.driver)
        : issue?.title ||
            (this.log
              ? 'Battly no ha podido identificar la causa en este registro.'
              : 'Sin registro disponible'),
      issue?.id ?? 'unknown',
    );
  }

  private footer(back: () => void, mode: 'default' | 'support' | 'share' = 'default') {
    const report = this.report;
    if (!report) {
      return;
    }
    if (this.log) {
      const toggle = button(
        'Informe técnico',
        () => {
          this.technical.hidden = !this.technical.hidden;
          toggle.setAttribute('aria-expanded', String(!this.technical.hidden));
          if (!this.technical.hidden) {
            if (!this.technical.childElementCount) {
              const rev = this.revision;
              technicalLog(
                this.technical,
                report,
                this.log,
                mode === 'share' ? undefined : () => this.share(back),
                (message) => {
                  if (active === this && this.revision === rev) {
                    this.notify(message);
                  }
                },
              );
            }
            this.technical.scrollIntoView({ block: 'nearest' });
          } else {
            toggle.scrollIntoView({ block: 'nearest' });
          }
        },
        'cr-quiet',
        'next',
      );
      toggle.dataset.crashLogToggle = '';
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-controls', this.technical.id);
      this.tools.append(toggle);
    }
    if (mode === 'default') {
      this.tools.append(
        button(
          report.instanceId ? 'Restaurar instancia' : 'Historial',
          () => void this.history(),
          'cr-quiet',
          'history',
        ),
      );
      if (report.issues.length) {
        this.tools.append(button('Pedir ayuda', () => this.help(), 'cr-quiet', 'help'));
      }
    }
    this.tools.hidden = !this.tools.childElementCount;
  }

  private step(title?: string, ...copy: string[]) {
    const step = el('div', 'cr-step');
    if (title) {
      const heading = el('h2', '', title);
      heading.tabIndex = -1;
      step.append(heading);
    }
    for (const text of copy) {
      step.append(paragraph(text));
    }
    const actions = el('div', 'cr-controls');
    step.append(actions);
    this.body.append(step);
    step.querySelector('h2')?.focus({ preventScroll: true });
    return actions;
  }

  private start(bypass = false) {
    if (!this.launch || this.busy || active !== this || !this.dialog.open) {
      return;
    }
    this.dialog.close();
    this.launch.start(bypass && this.report?.stage === 'preflight');
  }

  diagnosis() {
    const report = this.report;
    if (!report) {
      return;
    }
    if (!report.issues.length) {
      return this.help();
    }
    this.header();
    const done = new Set(this.applied.values());
    report.issues.forEach((issue, index) => {
      const current = {
        ...issue,
        repairs: issue.repairs.filter((r) => !done.has(r.id)),
        mods: issue.mods?.filter((m) => !m.repairId || !done.has(m.repairId)),
      };
      const applied = issue.repairs.length > current.repairs.length;
      const content =
        applied && !current.repairs.length
          ? this.repairedIssue()
          : solutions(
              current,
              {
                select: (repair) => this.confirm(issue, repair),
                applyMixin: (repair) => void this.apply(issue, repair, false),
                retry: this.launch && report.stage !== 'preflight' ? () => this.start() : undefined,
                settings:
                  this.settings && !report.instanceId
                    ? (page) => {
                        this.dialog.close();
                        this.settings?.(page);
                      }
                    : undefined,
              },
              index === 0,
            );
      if (!index) {
        this.body.append(content);
      } else {
        const more = el('details', 'cr-secondary');
        more.append(el('summary', '', issue.title), content);
        this.body.append(more);
      }
    });
    if (this.launch && report.stage === 'preflight') {
      const controls = el('div', 'cr-links cr-bypass');
      const force = button('Iniciar de todos modos', () => this.start(true));
      force.dataset.crashForceLaunch = '';
      controls.append(force);
      if (this.applied.size) {
        controls.append(
          button('Iniciar Minecraft', () => this.start(), 'cr-btn cr-primary', 'play'),
        );
      }
      this.body.append(controls);
    }
    this.footer(() => this.diagnosis());
  }

  private repairedIssue() {
    const host = el('div', 'cr-options');
    host.append(
      el(
        'p',
        'cr-advice',
        'Se ha aplicado esta reparación. Vuelve a iniciar Minecraft para comprobar el resultado.',
      ),
    );
    if (this.launch && this.report?.stage !== 'preflight') {
      const links = el('div', 'cr-links');
      links.append(button('Volver a intentarlo', () => this.start(), 'cr-btn cr-primary', 'play'));
      host.append(links);
    }
    return host;
  }

  private confirm(issue: MinecraftCrashIssue, repair: MinecraftCrashRepair) {
    if (repair.kind === 'adjust-memory' && !repair.requiresFileSelection) {
      void this.apply(issue, repair, false);
      return;
    }
    this.header();
    const sodium = Boolean(issue.driver);
    const actions = this.step(
      sodium ? '¿Quieres desactivar Sodium?' : repair.label,
      repair.description,
      ...(sodium ? ['Los mods que dependen de Sodium podrían dejar de funcionar.'] : []),
    );
    const cancel = button('Cancelar', () => this.diagnosis());
    actions.append(cancel);
    const restart =
      this.launch &&
      !sodium &&
      this.report?.stage !== 'preflight' &&
      !this.launch.profile.installOnly;
    actions.append(
      button(
        sodium ? 'Desactivar Sodium' : 'Aplicar solución',
        () => void this.apply(issue, repair, false),
        restart ? 'cr-btn' : 'cr-btn cr-primary',
      ),
    );
    if (restart) {
      actions.append(
        button(
          'Reparar e iniciar',
          () => void this.apply(issue, repair, true),
          'cr-btn cr-primary',
          'play',
        ),
      );
    }
    cancel.focus({ preventScroll: true });
    this.footer(() => this.confirm(issue, repair), 'support');
  }

  private lock(value: boolean) {
    this.busy = value;
    this.close.disabled = value;
    this.body.setAttribute('aria-busy', String(value));
  }

  private async apply(issue: MinecraftCrashIssue, repair: MinecraftCrashRepair, restart: boolean) {
    const report = this.report;
    if (!report || this.busy || active !== this) {
      return;
    }
    this.header();
    this.lock(true);
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = showCrashRepairProgress(this.body, report.id, repair);
      const result = await window.battly.applyCrashRepair(report.id, repair.id);
      if (active !== this) {
        return;
      }
      this.lock(false);
      if (!result.ok) {
        this.diagnosis();
        this.notify(result.message);
        return;
      }
      const id = result.repairId;
      if (id) {
        this.applied.set(id, repair.id);
      }
      if (restart) {
        return this.start();
      }
      this.page(
        issue.driver ? 'Sodium desactivado' : 'Solución aplicada',
        issue.driver && id
          ? 'Puedes volver a iniciar Minecraft. Battly ha guardado una copia del mod por si quieres deshacer el cambio.'
          : result.message,
        'repaired',
      );
      const actions = this.step();
      if (id) {
        actions.append(button('Deshacer', () => void this.undo(id, false), 'cr-btn', 'undo'));
      }
      if (report.issues.length > 1 || issue.repairs.length > 1) {
        actions.append(button('Ver diagnóstico', () => this.diagnosis(), 'cr-quiet', 'back'));
      }
      if (this.launch) {
        const again = button(
          this.launch.profile.installOnly ? 'Volver a intentarlo' : 'Iniciar Minecraft',
          () => this.start(),
          'cr-btn cr-primary',
          'play',
        );
        again.dataset.crashRetry = '';
        actions.append(again);
      }
    } catch {
      if (active === this) {
        this.diagnosis();
        this.notify('No se pudo aplicar la solución de forma segura.');
      }
    } finally {
      unsubscribe?.();
      if (active === this) {
        this.lock(false);
      }
    }
  }

  private async undo(id: string, fromHistory: boolean) {
    if (this.busy || active !== this) {
      return;
    }
    this.lock(true);
    this.body.replaceChildren(el('div', 'cr-step', 'Restaurando…'));
    let message = 'No se pudo deshacer la reparación.';
    let restored = false;
    try {
      const result = await window.battly.rollbackCrashRepair(id);
      if (result.ok) {
        restored = true;
        this.applied.delete(id);
      }
      message = result.message;
    } catch {
      // Keep the repair in history when the rollback fails.
    } finally {
      if (active === this) {
        this.lock(false);
        if (fromHistory) {
          await this.history(message, restored);
        } else {
          this.diagnosis();
          this.notify(message);
        }
      }
    }
  }

  private historyHeader() {
    this.page(
      this.report?.instanceId ? 'Restaurar instancia' : 'Historial de reparaciones',
      'Consulta los cambios que ha hecho Battly y deshaz los que necesites.',
      'repaired',
    );
  }

  async history(message = '', restored = false) {
    this.historyHeader();
    const rev = this.revision;
    const list = el('div', 'cr-options cr-history');
    this.body.append(list);
    if (this.report) {
      this.tools.hidden = false;
      this.tools.append(button('Volver', () => this.diagnosis(), 'cr-quiet', 'back'));
      if (restored && this.launch && !this.launch.profile.installOnly) {
        this.tools.append(
          button('Iniciar Minecraft', () => this.start(), 'cr-btn cr-primary', 'play'),
        );
      }
    }
    const note = (text: string) => list.replaceChildren(el('p', 'cr-advice', text));
    note('Cargando…');
    try {
      const entries = await window.battly.getCrashRepairHistory();
      if (active !== this || rev !== this.revision) {
        return;
      }
      list.replaceChildren();
      const history = this.report?.instanceId
        ? entries.filter((entry) => entry.instanceId === this.report?.instanceId)
        : entries;
      if (!history.length) {
        note('Aún no has aplicado ninguna reparación.');
      }
      const date = new Intl.DateTimeFormat(uiLocale(), { dateStyle: 'medium', timeStyle: 'short' });
      for (const entry of history) {
        const { appliedAt, instanceId, label, repairId, canUndo, undoneAt } = entry;
        const restore = Boolean(this.report?.instanceId || entry.modNames?.length);
        const action = restore ? 'Restaurar' : 'Deshacer';
        const row = el('div', 'cr-row');
        const info = el('div');
        const metadata = el('p');
        metadata.append(
          literal([date.format(new Date(appliedAt)), instanceId].filter(Boolean).join(' · ')),
        );
        info.append(el('h2', '', label), metadata);
        if (entry.modNames?.length) {
          const names = el('p');
          names.append(
            literal(
              entry.modNames.slice(0, 3).join(' · ') + (entry.modNames.length > 3 ? '…' : ''),
            ),
          );
          info.append(names);
        }
        row.append(icon('history'), info);
        if (canUndo) {
          const undo = button(
            action,
            () => {
              this.historyHeader();
              const actions = restore
                ? this.step(
                    '¿Volver al estado anterior?',
                    label,
                    'Battly deshará los cambios de esta operación y conservará tus mundos.',
                  )
                : this.step('¿Deshacer esta reparación?', label);
              if (restore) {
                actions.before(metadata.cloneNode(true));
                if (entry.modNames?.length) {
                  const names = el('p');
                  names.append(literal(entry.modNames.join(' · ')));
                  actions.before(names);
                }
              }
              const cancel = button('Cancelar', () => void this.history());
              actions.append(
                cancel,
                button(action, () => void this.undo(repairId, true), 'cr-btn cr-primary', 'undo'),
              );
              cancel.focus({ preventScroll: true });
            },
            'cr-btn',
            'undo',
          );
          row.append(undo);
        } else {
          row.append(
            el('span', 'cr-unavailable', undoneAt ? 'Deshecha' : 'No se puede deshacer ahora'),
          );
        }
        list.append(row);
      }
      if (message) {
        this.notify(message);
      }
    } catch {
      note('No se pudo cargar el historial de reparaciones.');
    }
  }

  private discord() {
    const discord = button(
      'Abrir Discord',
      () =>
        void window.battly.openDiscord().catch(() => {
          if (active === this) {
            this.notify('No se pudo abrir Discord.');
          }
        }),
      this.log ? 'cr-btn' : 'cr-btn cr-primary',
    );
    discord.append(icon('arrow'));
    discord.dataset.crashDiscord = '';
    return discord;
  }

  private help() {
    this.header();
    const actions = this.step(
      'Pide ayuda en el Discord de Battly',
      this.log
        ? 'Cuéntanos qué pasó y añade el registro si quieres que lo revisemos.'
        : 'Cuéntanos qué estabas haciendo cuando ocurrió el problema.',
    );
    if (this.report?.issues.length) {
      actions.append(button('Volver', () => this.diagnosis(), 'cr-quiet', 'back'));
    }
    actions.append(this.discord());
    if (this.log) {
      actions.append(
        button(
          'Crear enlace en mclo.gs',
          () => this.share(() => this.help()),
          'cr-btn cr-primary',
          'upload',
        ),
      );
    }
    this.footer(() => this.help(), this.report?.issues.length ? 'support' : 'default');
  }

  private share(back: () => void) {
    if (!this.log) {
      return;
    }
    if (this.sharedUrl) {
      return this.showLink(back);
    }
    this.header();
    const actions = this.step(
      '¿Subir el registro a mclo.gs?',
      'Cualquiera que tenga el enlace podrá leer el registro.',
      'Revisa el informe técnico y comprueba que no contenga datos personales.',
    );
    const cancel = button('Cancelar', back);
    const submit = button(
      'Subir a mclo.gs',
      async () => {
        if (submit.disabled || active !== this) {
          return;
        }
        const rev = this.revision;
        cancel.disabled = submit.disabled = true;
        this.notify('Subiendo a mclo.gs…');
        try {
          const url = await window.battly.uploadMinecraftLog(this.log);
          if (active !== this || rev !== this.revision) {
            return;
          }
          this.sharedUrl = url;
          this.showLink(back);
        } catch {
          if (active === this && rev === this.revision) {
            this.notify('No se pudo subir el registro a mclo.gs.');
          }
          cancel.disabled = submit.disabled = false;
        }
      },
      'cr-btn cr-primary',
      'upload',
    );
    actions.append(cancel, submit);
    cancel.focus({ preventScroll: true });
    this.footer(back, 'share');
  }

  private showLink(back: () => void) {
    this.header();
    const actions = this.step('mclo.gs', 'Cualquiera que tenga el enlace podrá leer el registro.');
    const url = el('p', 'cr-url');
    url.append(literal(this.sharedUrl));
    actions.before(url);
    const copy = button(
      'Copiar enlace',
      async () => {
        const copied = await window.battly.writeClipboardText(this.sharedUrl).catch(() => false);
        if (active === this && copy.isConnected) {
          this.notify(copied ? 'Enlace copiado.' : 'No se pudo copiar el diagnóstico.');
        }
      },
      'cr-btn cr-primary',
      'copy',
    );
    actions.append(button('Volver', back, 'cr-quiet', 'back'), this.discord(), copy);
    copy.click();
  }
}
