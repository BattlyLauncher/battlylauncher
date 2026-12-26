import type { UpdateAction, UpdateSnapshot } from '../../shared/updates';
import { setUiText } from '../i18n/dialog-text';
import { setUserText } from '../i18n/ui-translator';
import './updates.css';

export function mountUpdates(root: HTMLElement): void {
  const launcher = root.querySelector<HTMLElement>('#b-settings-panel-launcher');
  if (!launcher || launcher.querySelector('[data-updates]')) {
    return;
  }
  const section = document.createElement('section');
  section.className = 'battly-updates';
  section.dataset.updates = '';
  section.innerHTML = /* HTML */ `<h3>Actualizaciones de Battly</h3>
    <p data-update-current></p>
    <div class="battly-update-preferences">
      <label
        >Canal
        <select data-update-channel>
          <option value="stable">Estable</option>
          <option value="beta">Beta</option>
        </select></label
      >
    </div>
    <p>
      Los parches siguen el canal seleccionado y descargan solo los archivos modificados. Se aplican
      al reiniciar y permiten volver a la build anterior.
    </p>
    <p data-update-config></p>
    <p
      data-update-message
      role="status"
      aria-live="polite"
    ></p>
    <progress
      data-update-progress
      max="100"
      hidden
    ></progress>
    <p data-update-bytes></p>
    <div class="battly-update-actions">
      <button
        data-update-action="check"
        hidden
      >
        Reintentar
      </button>
      <button
        data-update-action="install"
        hidden
      >
        Reiniciar</button
      ><button
        data-update-action="later"
        hidden
      >
        Recuérdamelo más tarde
      </button>
    </div>`;
  launcher.append(section);
  const find = <T extends HTMLElement>(name: string): T =>
    section.querySelector<T>(`[data-update-${name}]`)!;
  const titleProgress = document.createElement('span');
  titleProgress.className = 'battly-update-progress';
  titleProgress.hidden = true;
  titleProgress.setAttribute('role', 'progressbar');
  titleProgress.setAttribute('aria-labelledby', 'battly-update-phase');
  titleProgress.title = 'Actualizaciones de Battly';
  titleProgress.innerHTML = /* HTML */ `<i
      class="fas fa-download"
      aria-hidden="true"
    ></i>
    <span id="battly-update-phase"></span><bdi></bdi>`;
  const phaseLabel = titleProgress.querySelector('span')!;
  const percentage = titleProgress.querySelector('bdi')!;
  const phases = {
    downloading: ['startupUpdates.text15', 'Descargando'],
    verifying: ['startupUpdates.text16', 'Verificando archivos'],
    installing: ['startupUpdates.text17', 'Instalando'],
  };
  const titleRestart = document.createElement('button');
  titleRestart.type = 'button';
  titleRestart.className = 'battly-update-restart no-drag';
  titleRestart.hidden = true;
  titleRestart.title = 'Actualización lista para reiniciar Battly.';
  titleRestart.innerHTML = /* HTML */ `<i
      class="fas fa-arrows-rotate"
      aria-hidden="true"
    ></i>
    <span data-string-id="launcher.restart_now">Reiniciar ahora</span>`;
  document
    .querySelector('.titlebar .b-notice-bell, .titlebar .window-controls')
    ?.before(titleProgress, titleRestart);

  const notice = document.createElement('aside');
  notice.className = 'battly-update-notice';
  notice.hidden = true;
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');
  notice.innerHTML = /* HTML */ `<strong></strong><span data-notice-target></span
    ><span data-required-message></span
    ><button
      type="button"
      data-required-restart
    >
      Reiniciar</button
    ><button
      type="button"
      data-required-later
    >
      Recuérdamelo más tarde
    </button>`;
  document.body.append(notice);
  const message = notice.querySelector<HTMLElement>('[data-required-message]')!;
  const restart = notice.querySelector<HTMLButtonElement>('[data-required-restart]')!;
  const later = notice.querySelector<HTMLButtonElement>('[data-required-later]')!;
  let last: UpdateSnapshot | undefined;
  let shownKey = '';
  let pending = false;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  const actionsLocked = () => pending || (last?.status === 'ready' && last.phase === 'installing');
  const syncActions = (): void => {
    const ready = last?.status === 'ready';
    const locked = actionsLocked();
    titleRestart.hidden = !ready;
    titleRestart.disabled = !ready || locked;
    restart.disabled = later.disabled = locked;
    for (const button of section.querySelectorAll<HTMLButtonElement>('[data-update-action]')) {
      button.hidden = button.dataset.updateAction === 'check' ? last?.status !== 'error' : !ready;
      button.disabled = locked;
    }
  };
  const showNotice = (feedback?: string): void => {
    if (!last) {
      return;
    }
    const ready = last.status === 'ready';
    setUiText(
      notice.querySelector('strong')!,
      ready ? 'Actualización lista para reiniciar Battly.' : 'No se pudo actualizar Battly',
    );
    restart.hidden = later.hidden = !ready;
    notice.hidden = false;
    setUserText(notice.querySelector<HTMLElement>('[data-notice-target]')!, last.target);
    message.textContent = feedback ?? last.message;
    if (hideTimer) {
      clearTimeout(hideTimer);
    }
    hideTimer = setTimeout(() => {
      notice.hidden = true;
    }, 10_000);
  };
  const render = (s: UpdateSnapshot, force = false): void => {
    const previous = last;
    last = s;
    const busy = s.status === 'checking' || s.status === 'downloading';
    const percent = Number.isFinite(s.percent) ? Math.min(100, Math.max(0, s.percent)) : 0;
    titleProgress.hidden = s.status !== 'downloading';
    if (!titleProgress.hidden) {
      // Patch preparation and verification each report their own percentage.
      const [key, label] = phases[s.phase ?? 'downloading'];
      if (phaseLabel.dataset.stringId !== key) {
        phaseLabel.dataset.stringId = key;
        phaseLabel.textContent = label;
      }
      const value = String(Math.floor(percent));
      if (titleProgress.getAttribute('aria-valuenow') !== value) {
        titleProgress.setAttribute('aria-valuenow', value);
        titleProgress.style.setProperty('--update-progress', `${value}%`);
        setUserText(percentage, `${value}%`);
      }
    }
    find('current').textContent =
      `Versión ${s.version} · Build ${s.build}${s.target ? ` → ${s.target}` : ''}`;
    find('message').textContent = s.message;
    find<HTMLSelectElement>('channel').value = s.settings.channel;
    find('config').textContent = s.patchConfigured
      ? ''
      : 'Esta instalación todavía no tiene configurado el canal firmado de parches.';
    find<HTMLSelectElement>('channel').disabled = busy || s.status === 'ready';
    find<HTMLProgressElement>('progress').hidden = !busy;
    if (s.status === 'checking') {
      find('progress').removeAttribute('value');
    } else {
      find<HTMLProgressElement>('progress').value = percent;
    }
    find('bytes').textContent =
      s.downloaded || s.reused
        ? `${(s.downloaded / 1048576).toFixed(1)} MB descargados · ${(s.reused / 1048576).toFixed(1)} MB reutilizados`
        : '';
    syncActions();
    if (s.status !== 'ready') {
      shownKey = '';
      if (s.status === 'error' && previous?.status === 'ready') {
        showNotice();
      } else if (s.status !== 'error') {
        notice.hidden = true;
      }
      return;
    }
    const key = `${s.target}:${s.noticeId || 0}`;
    const deferred = (s.remindAt || 0) > Date.now();
    const failed = s.installationError && !previous?.installationError;
    if (force || failed || (!deferred && shownKey !== key)) {
      shownKey = key;
      showNotice();
    } else if (deferred && s.remindAt !== previous?.remindAt) {
      // Snooze the reminder, but keep feedback from a manual restart visible until its timer expires.
      notice.hidden = true;
    }
  };
  const act = async (action: UpdateAction): Promise<void> => {
    if (actionsLocked()) {
      return;
    }
    pending = true;
    syncActions();
    try {
      render(await window.battly.updateAction(action));
    } catch (error) {
      const text = error instanceof Error ? error.message : 'No se pudo actualizar';
      find('message').textContent = text;
      if (action === 'install') {
        showNotice(text);
      }
    } finally {
      pending = false;
      syncActions();
    }
  };
  titleRestart.onclick = restart.onclick = () => {
    void act('install');
  };
  later.onclick = () => {
    void act('later');
  };
  section.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-update-action]');
    if (button) {
      void act(button.dataset.updateAction as UpdateAction);
    }
  });
  section.addEventListener('change', () => {
    void window.battly
      .updateSettings({ channel: find<HTMLSelectElement>('channel').value as 'stable' | 'beta' })
      .then((s) => render(s))
      .catch((error) => {
        find('message').textContent =
          error instanceof Error ? error.message : 'No se pudieron guardar las preferencias';
      });
  });
  const unsubscribe = window.battly.onUpdateNotice?.((action) => {
    document.querySelector<HTMLElement>('[data-panel="settings"]')?.click();
    document.querySelector<HTMLElement>('#launcher-btn')?.click();
    launcher.querySelector<HTMLElement>('[data-update-tab]')?.click();
    void window.battly
      .getUpdates()
      .then((s) => {
        render(s, true);
        if (action === 'restart' && s.status === 'ready') {
          void act('install');
        }
      })
      .catch(() => {});
  });
  let polling = false;
  let timer: ReturnType<typeof setTimeout>;
  const refresh = (): void => {
    if (polling) {
      return;
    }
    clearTimeout(timer);
    if (!section.isConnected) {
      document.removeEventListener('visibilitychange', refresh);
      clearTimeout(hideTimer);
      unsubscribe?.();
      titleProgress.remove();
      titleRestart.remove();
      notice.remove();
      return;
    }
    if (document.hidden) {
      return;
    }
    polling = true;
    void window.battly
      .getUpdates()
      .then((s) => render(s))
      .catch(() => {})
      .finally(() => {
        polling = false;
        timer = setTimeout(refresh, last?.status === 'downloading' ? 300 : 1500);
      });
  };
  document.addEventListener('visibilitychange', refresh);
  refresh();
}
