import type {
  WorldsEvent,
  WorldsFilePreview,
  WorldsSnapshot,
} from '../../shared/social/battly-worlds-contract';
import { parseWorldsVersion } from '../../shared/social/worlds-version';
import type { MinecraftLaunchEvent } from '../../shared/minecraft/launch-contract';
import { worldsIcon } from './worlds-icons';
import { mountFileWarning } from './worlds-file-warning';
import logo from '../assets/icon.png?url';
import type { InstanceSummary } from '../../shared/minecraft/instance';
import { translateUiText } from '../i18n/dialog-text';
import { setUserText } from '../i18n/ui-translator';
import { renderDownloadRetry } from '../ui/launch-guidance';
import { userErrorMessage } from '../ui/user-error';

type ManualFile = Extract<WorldsEvent, { type: 'content-manual' }>;

function fileSize(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  }
  return bytes < 1024 ** 2
    ? Math.ceil(bytes / 1024) + ' KB'
    : (bytes / 1024 ** 2).toFixed(1) + ' MB';
}

export function mountWorldsConnectionDialog(
  launch: (version: string, instanceId?: string | null) => void,
  leave: () => void,
  retry: (room: string) => void,
) {
  const dialog = document.createElement('dialog');
  dialog.className = 'bw-connection-dialog';
  dialog.setAttribute('aria-labelledby', 'bw-connection-title');
  dialog.innerHTML = /* HTML */ `<header>
      <span dir="ltr"><img alt="" />Battly <b>Worlds</b></span
      ><button
        data-close
        aria-label="Cerrar conexión"
      >
        ${worldsIcon('close')}
      </button>
    </header>
    <div class="bw-connection-content">
      <h2
        id="bw-connection-title"
        data-title
      >
        Conectando con el mundo…
      </h2>
      <p
        data-detail
        role="status"
      >
        Estamos preparando una conexión segura con el anfitrión.
      </p>
      <ol
        class="bw-connection-route"
        aria-label="Conexión con el mundo"
      >
        <li
          data-route="device"
          data-state="done"
        >
          ${worldsIcon('computer')}
          <strong>Tu equipo</strong>
          <small data-route-status>Preparado</small>
        </li>
        <li
          class="bw-route-link"
          aria-hidden="true"
        >
          <i></i><i></i><i></i>
        </li>
        <li
          data-route="relay"
          data-state="active"
          aria-current="step"
        >
          ${worldsIcon('globe')}
          <strong>Battly Worlds</strong>
          <small data-route-status>Conectando</small>
        </li>
        <li
          class="bw-route-link"
          aria-hidden="true"
        >
          <i></i><i></i><i></i>
        </li>
        <li
          data-route="host"
          data-state="pending"
        >
          ${worldsIcon('room')}
          <strong>Mundo del anfitrión</strong>
          <small data-route-status>Esperando conexión</small>
        </li>
        <li
          class="bw-route-link"
          aria-hidden="true"
        >
          <i></i><i></i><i></i>
        </li>
        <li
          data-route="minecraft"
          data-state="pending"
        >
          ${worldsIcon('play')}
          <strong>Minecraft</strong>
          <small data-route-status>Esperando conexión</small>
        </li>
      </ol>
      <div class="bw-connection-version">
        ${worldsIcon('play')}<span data-version>Identificando la versión de Minecraft…</span>
      </div>
      <section
        class="bw-game-progress"
        data-game-progress
        hidden
        aria-label="Progreso de Minecraft"
      >
        <div>
          <strong data-game-status>Preparando Minecraft…</strong
          ><span
            data-game-percent
            dir="ltr"
          ></span>
        </div>
        <progress
          data-game-progress-bar
          max="100"
          aria-label="Progreso de Minecraft"
        ></progress>
      </section>
      <div
        data-manual
        hidden
      >
        <div
          class="bw-manual-file"
          aria-live="polite"
        >
          <strong
            data-manual-name
            dir="auto"
          ></strong
          ><span
            data-manual-size
            dir="ltr"
          ></span>
        </div>
        <div class="bw-manual-actions">
          <button
            type="button"
            class="bw-primary"
            data-manual-open
          >
            ${worldsIcon('globe')} Abrir CurseForge
          </button>
          <button
            type="button"
            class="bw-secondary"
            data-manual-select
          >
            Elegir archivo…
          </button>
        </div>
      </div>
      <p
        data-error
        role="alert"
        hidden
      ></p>
      <div
        class="bw-incident"
        hidden
      >
        <div
          data-reference
          hidden
        >
          <span data-reference-label>Referencia para soporte</span>
          <code data-reference-value translate="no"></code>
        </div>
        <div class="bw-incident-actions">
          <button
            type="button"
            class="bw-secondary"
            data-diagnostic
            hidden
          >
            Copiar diagnóstico
          </button>
          <button
            type="button"
            class="bw-primary"
            data-retry-room
            hidden
          >
            Reintentar ahora
          </button>
        </div>
      </div>
      <div
        data-instance-choice
        hidden
      >
        <details
          data-shared-files
          hidden
        >
          <summary></summary>
          <ul></ul>
        </details>
        <p
          data-manual-hint
          hidden
        >
          Al crear una instancia, Battly busca estos archivos en tu equipo y usa tu cuenta de Battly
          para descargar automáticamente los que falten.
        </p>
        <label for="bw-join-instance">Instancia para jugar</label>
        <select id="bw-join-instance"></select>
        <button
          type="button"
          class="bw-secondary"
          data-launch-choice
        >
          Iniciar Minecraft y entrar
        </button>
      </div>
    </div>
    <footer>
      <small>Usa la misma versión y mods que el anfitrión.</small
      ><button data-leave>Cancelar conexión</button>
    </footer>`;
  dialog.querySelector('img')!.src = logo;
  document.body.append(dialog);
  const el = <T extends HTMLElement = HTMLElement>(selector: string) =>
    dialog.querySelector<T>(selector)!;
  const fileWarning = mountFileWarning(el('[data-detail]'));
  let snapshot: WorldsSnapshot | undefined;
  let code = '',
    launched = false,
    failedLocally = false,
    opener: HTMLElement | null = null;
  let receivingProgress = false;
  let gameStarted = false;
  let serviceReady = false;
  let deviceFailed = false;
  let hostReady = false;
  let networkFailed = false;
  let minecraftReady = false;
  let choosingInstance = false;
  let completionTimer: ReturnType<typeof setTimeout> | undefined;
  const updateRoute = () => {
    const states = {
      device: deviceFailed ? 'error' : 'done',
      relay: serviceReady ? 'done' : networkFailed ? 'error' : 'active',
      host: hostReady
        ? 'done'
        : serviceReady && !deviceFailed
          ? networkFailed
            ? 'error'
            : 'active'
          : 'pending',
      minecraft: minecraftReady
        ? 'done'
        : failedLocally && hostReady
          ? 'error'
          : receivingProgress
            ? 'active'
            : 'pending',
    };
    for (const [name, state] of Object.entries(states)) {
      const node = el(`[data-route="${name}"]`);
      node.dataset.state = state;
      if (state === 'active') {
        node.setAttribute('aria-current', 'step');
      } else {
        node.removeAttribute('aria-current');
      }
      node.querySelector<HTMLElement>('[data-route-status]')!.textContent =
        state === 'done'
          ? name === 'minecraft'
            ? 'Minecraft iniciado'
            : name === 'device'
              ? 'Preparado'
              : name === 'relay'
                ? 'Conectado'
                : 'Conexión disponible'
          : state === 'error'
            ? name === 'minecraft'
              ? 'No se pudo iniciar Minecraft'
              : name === 'device'
                ? 'Error de inicio'
                : 'No se pudo conectar'
            : state === 'active'
              ? name === 'minecraft'
                ? 'Preparando Minecraft…'
                : 'Conectando'
              : 'Esperando conexión';
      const link = node.previousElementSibling as HTMLElement | null;
      if (link?.classList.contains('bw-route-link')) {
        link.dataset.state = state;
      }
    }
  };
  const manualPanel = el('[data-manual]');
  const openButton = el<HTMLButtonElement>('[data-manual-open]');
  const selectButton = el<HTMLButtonElement>('[data-manual-select]');
  let waitingFor: ManualFile | undefined;
  const clearManual = () => {
    if (!waitingFor) {
      return;
    }
    waitingFor = undefined;
    manualPanel.hidden = true;
    el('[data-error]').hidden = true;
  };
  const manualAction = async (action: 'open' | 'select') => {
    const file = waitingFor;
    if (!file || snapshot?.sharedContentId !== file.id || !dialog.open) {
      return;
    }
    openButton.disabled = selectButton.disabled = true;
    el('[data-error]').hidden = true;
    try {
      await window.battly.worldsManualFile(file.id, file.index, action);
    } catch (error) {
      if (file !== waitingFor) {
        return;
      }
      el('[data-error]').textContent = userErrorMessage(
        error,
        action === 'open'
          ? 'No se pudo abrir CurseForge. Vuelve a intentarlo.'
          : 'Elige el archivo que aparece en esta ventana.',
      );
      el('[data-error]').hidden = false;
      el('[data-error]').scrollIntoView({ block: 'nearest' });
    } finally {
      if (file === waitingFor) {
        openButton.disabled = selectButton.disabled = false;
      }
    }
  };
  openButton.onclick = () => void manualAction('open');
  selectButton.onclick = () => void manualAction('select');
  const close = () => {
    clearManual();
    clearTimeout(completionTimer);
    dialog.close();
  };
  const instanceSelect = el<HTMLSelectElement>('#bw-join-instance');
  const choiceButton = el<HTMLButtonElement>('[data-launch-choice]');
  const fileList = el<HTMLDetailsElement>('[data-shared-files]');
  instanceSelect.onchange = () => {
    choiceButton.textContent = fileList.hidden
      ? 'Iniciar Minecraft y entrar'
      : instanceSelect.value
        ? 'Comprobar archivos y entrar'
        : 'Descargar en una instancia nueva y entrar';
  };
  choiceButton.onclick = () => {
    if (choosingInstance && snapshot?.state === 'joined' && snapshot.address) {
      choosingInstance = false;
      el('[data-instance-choice]').hidden = true;
      el('[data-error]').hidden = true;
      launch(
        snapshot.version,
        snapshot.sharedContentId && !instanceSelect.value ? null : instanceSelect.value,
      );
    }
  };
  const diagnostic = el<HTMLButtonElement>('[data-diagnostic]');
  const retryRoom = el<HTMLButtonElement>('[data-retry-room]');
  const reportActions = (show: boolean, canRetry = false) => {
    el('.bw-incident').hidden = !show;
    diagnostic.hidden = !show;
    el('[data-reference]').hidden = !snapshot?.diagnosticReference;
    el('[data-reference-label]').textContent =
      snapshot?.diagnosticDelivery === 'local'
        ? 'Diagnóstico local'
        : snapshot?.diagnosticDelivery === 'sending'
          ? 'Enviando diagnóstico…'
          : 'Referencia para soporte';
    el('[data-reference-value]').textContent = snapshot?.diagnosticReference ?? '';
    retryRoom.hidden = !canRetry || !/^[A-Z0-9]{6}$/.test(code);
  };
  retryRoom.onclick = () => {
    if (!retryRoom.hidden && snapshot?.state === 'error') {
      retry(code);
    }
  };
  diagnostic.onclick = async () => {
    diagnostic.disabled = true;
    try {
      const report = await window.battly.worldsDiagnostics('report');
      if (!(await window.battly.writeClipboardText(report))) {
        throw new Error();
      }
      diagnostic.textContent = 'Diagnóstico copiado.';
    } catch {
      diagnostic.textContent = 'No se pudo copiar. Reintentar';
    } finally {
      diagnostic.disabled = false;
    }
  };
  const dismiss = () => {
    if ((snapshot?.sharedContentId && receivingProgress && !minecraftReady) || snapshot?.retry) {
      leave();
    }
    close();
  };
  el('[data-close]').onclick = dismiss;
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener('close', () => {
    if (opener?.isConnected) {
      opener.focus();
    }
  });
  el('[data-leave]').onclick = () => {
    if (minecraftReady || failedLocally || snapshot?.state === 'error') {
      close();
    } else {
      if (waitingFor) {
        close();
      }
      leave();
    }
  };
  function open(room: string) {
    if (code !== room || !dialog.open || snapshot?.state === 'error') {
      fileWarning();
      clearManual();
      code = room;
      launched = false;
      failedLocally = false;
      receivingProgress = false;
      gameStarted = false;
      serviceReady = false;
      deviceFailed = false;
      hostReady = false;
      networkFailed = false;
      minecraftReady = false;
      choosingInstance = false;
      el('[data-instance-choice]').hidden = true;
      clearTimeout(completionTimer);
      el('[data-game-progress]').hidden = true;
      el('[data-error]').hidden = true;
      reportActions(false);
      diagnostic.textContent = 'Copiar diagnóstico';
      dialog.dataset.state = 'connecting';
      updateRoute();
    }
    if (!dialog.open) {
      opener = document.activeElement as HTMLElement;
      dialog.showModal();
    }
  }
  return {
    open,
    close,
    chooseInstance(
      instances: readonly InstanceSummary[],
      files?: readonly WorldsFilePreview[],
      error?: string,
    ) {
      clearManual();
      choosingInstance = true;
      receivingProgress = false;
      updateRoute();
      fileList.hidden = !files;
      fileList.open = false;
      el('[data-manual-hint]').hidden = !files?.some((file) => file.manual);
      if (files) {
        const bytes = files.reduce((total, file) => total + file.size, 0);
        fileList.querySelector('summary')!.textContent =
          `Archivos del mundo (${files.length}) · ${fileSize(bytes)}`;
        fileList.querySelector('ul')!.replaceChildren(
          ...files.map((file) => {
            const item = document.createElement('li');
            const name = document.createElement('span');
            setUserText(name, file.name);
            const provider = document.createElement('small');
            provider.textContent = file.provider === 'modrinth' ? 'Modrinth' : 'CurseForge';
            if (file.manual) {
              const label = document.createElement('span');
              label.className = 'bw-manual-label';
              label.textContent = 'Con Battly Mods';
              provider.append(label);
            }
            item.append(name, provider);
            return item;
          }),
        );
      }
      instanceSelect.replaceChildren(
        ...instances.map((instance) => {
          const option = new Option('', instance.id);
          setUserText(option, instance.name);
          return option;
        }),
        new Option(
          translateUiText(files ? 'Crear una instancia nueva' : 'Perfil general de Minecraft'),
          '',
        ),
      );
      if (error) {
        reportActions(true);
        instanceSelect.value = '';
        el('[data-error]').textContent = error;
        el('[data-error]').hidden = false;
      }
      instanceSelect.dispatchEvent(new Event('change'));
      el('[data-game-progress]').hidden = true;
      el('[data-title]').textContent = files
        ? 'Esta sala comparte archivos'
        : 'Elige dónde iniciar Minecraft';
      el('[data-detail]').textContent = files
        ? 'Revisa los archivos antes de entrar. Battly puede comprobar una instancia que ya tengas o descargar los archivos en una nueva. Los mods se ejecutarán con Minecraft.'
        : 'Si el mundo usa mods, elige la instancia con el mismo modpack que el anfitrión.';
      el('[data-instance-choice]').hidden = false;
      el<HTMLButtonElement>('[data-leave]').disabled = false;
      instanceSelect.focus({ preventScroll: !!snapshot?.omittedFileCount && !error });
      if (snapshot?.omittedFileCount && !error) {
        el('.bw-connection-content').scrollTop = 0;
      }
    },
    preparingContent(completed?: number, total?: number) {
      this.preparing();
      el<HTMLButtonElement>('[data-leave]').disabled = false;
      el('[data-title]').textContent = 'Preparando la instancia';
      el('[data-detail]').textContent = 'Tus otras instancias se mantienen intactas.';
      const downloading = completed !== undefined && total !== undefined && total > 0;
      el('[data-game-status]').textContent = downloading
        ? 'Descargando y comprobando archivos…'
        : 'Comprobando archivos…';
      if (downloading) {
        el<HTMLProgressElement>('[data-game-progress-bar]').value = (completed / total) * 100;
        el('[data-game-percent]').textContent = `${completed} / ${total}`;
      }
    },
    waitForFile(file: ManualFile) {
      if (!dialog.open || snapshot?.sharedContentId !== file.id) {
        return;
      }
      this.preparingContent(file.completed, file.total);
      waitingFor = file;
      el('[data-title]').textContent = 'Descarga este archivo de CurseForge';
      el('[data-detail]').textContent =
        'Guárdalo en Descargas. Battly lo comprobará y continuará automáticamente. Si lo guardaste en otra carpeta, elige el archivo.';
      el('[data-game-status]').textContent = 'Archivos preparados';
      setUserText(el('[data-manual-name]'), file.name);
      el('[data-manual-size]').textContent = fileSize(file.size);
      openButton.disabled = selectButton.disabled = false;
      manualPanel.hidden = false;
      openButton.focus();
    },
    fail(message: string) {
      clearManual();
      clearTimeout(completionTimer);
      launched = false;
      failedLocally = true;
      receivingProgress = false;
      updateRoute();
      el<HTMLButtonElement>('[data-leave]').disabled = false;
      el('[data-leave]').textContent = 'Cerrar';
      dialog.dataset.state = 'error';
      reportActions(true);
      el('[data-title]').textContent = 'No se pudo completar la conexión';
      el('[data-error]').textContent = message;
      el('[data-error]').hidden = false;
    },
    preparing(message = 'Preparando Minecraft…') {
      clearManual();
      receivingProgress = true;
      updateRoute();
      el('[data-game-progress]').hidden = false;
      el('[data-title]').textContent = 'Preparando Minecraft…';
      el('[data-detail]').textContent = 'Minecraft se abrirá y entrará al mundo automáticamente.';
      el('[data-game-status]').textContent = message;
      el<HTMLProgressElement>('[data-game-progress-bar]').removeAttribute('value');
      el('[data-game-percent]').textContent = '';
    },
    progress(event: MinecraftLaunchEvent) {
      if (!receivingProgress || failedLocally) {
        return;
      }
      const bar = el<HTMLProgressElement>('[data-game-progress-bar]');
      if (event.type === 'download-retry' && !gameStarted) {
        renderDownloadRetry(el('[data-game-status]'), event);
      }
      if ((event.type === 'progress' || event.type === 'check') && !gameStarted) {
        if (Number.isFinite(event.total) && event.total > 0 && Number.isFinite(event.current)) {
          bar.value = Math.max(0, Math.min(100, (event.current / event.total) * 100));
          el('[data-game-percent]').textContent = `${Math.round(bar.value)}%`;
        } else {
          bar.removeAttribute('value');
          el('[data-game-percent]').textContent = '';
        }
        el('[data-game-status]').textContent =
          event.type === 'check' ? 'Comprobando archivos…' : 'Descargando archivos…';
      }
      if (event.type === 'phase' && !gameStarted) {
        bar.removeAttribute('value');
        el('[data-game-percent]').textContent = '';
        el('[data-game-status]').textContent = 'Preparando Minecraft…';
      }
      if (event.type === 'state' && event.state === 'running') {
        gameStarted = true;
        bar.removeAttribute('value');
        el('[data-game-percent]').textContent = '';
        el('[data-game-status]').textContent = 'Esperando a Minecraft…';
        el('[data-title]').textContent = 'Minecraft está iniciando…';
      }
      if (event.type === 'client-ready') {
        bar.value = 100;
        el('[data-game-percent]').textContent = '100%';
        receivingProgress = false;
        minecraftReady = true;
        updateRoute();
        el('[data-title]').textContent = 'Minecraft iniciado';
        el('[data-game-status]').textContent = 'Minecraft iniciado';
        el('[data-leave]').textContent = 'Cerrar';
        completionTimer = setTimeout(close, 1200);
      }
      if (event.type === 'exit' || (event.type === 'state' && event.state === 'exited')) {
        receivingProgress = false;
        close();
      }
      if (event.type === 'state' && event.state === 'failed') {
        this.fail('No se pudo iniciar Minecraft');
      }
    },
    update(next: WorldsSnapshot, busy: boolean) {
      const sameConnection =
        next.code === snapshot?.code &&
        next.username === snapshot?.username &&
        next.address === snapshot?.address &&
        next.version === snapshot?.version &&
        next.sharedContentId === snapshot?.sharedContentId;
      snapshot = next;
      if (!dialog.open) {
        return;
      }
      if (failedLocally) {
        reportActions(true);
        return;
      }
      if (busy && next.state === 'error' && !next.retry) {
        reportActions(false);
        el('[data-title]').textContent = 'Conectando con el mundo…';
        el('[data-detail]').textContent = 'Consultando la sala…';
        return;
      }
      const ready = next.state === 'joined' && !!next.address;
      fileWarning(ready ? next : undefined);
      const failed = next.state === 'error';
      if (waitingFor && (!ready || !sameConnection)) {
        clearManual();
        receivingProgress = false;
        launched = false;
        el('[data-game-progress]').hidden = true;
      }
      if (failed) {
        receivingProgress = false;
        el('[data-game-progress]').hidden = true;
        el('[data-error]').hidden = true;
        clearTimeout(completionTimer);
      }
      dialog.dataset.state = failed ? 'error' : ready ? 'ready' : 'connecting';
      serviceReady =
        next.serviceReady === true || ['connecting', 'joined', 'hosting'].includes(next.state);
      hostReady = ready;
      deviceFailed = failed && !!next.deviceFailed;
      reportActions(failed || (choosingInstance && !!next.diagnosticReference), failed && !busy);
      networkFailed = failed;
      updateRoute();
      if (choosingInstance && ready && sameConnection) {
        return;
      }
      if (choosingInstance) {
        choosingInstance = false;
        launched = false;
        el('[data-instance-choice]').hidden = true;
      }
      el('.bw-connection-version').hidden = failed && !next.version;
      el('[data-version]').textContent =
        parseWorldsVersion(next.version)?.label ||
        next.version ||
        'Identificando la versión de Minecraft…';
      el<HTMLButtonElement>('[data-leave]').disabled = busy && !receivingProgress && !next.retry;
      el('[data-leave]').textContent = failed ? 'Cerrar' : 'Cancelar conexión';
      if (next.state === 'idle' && !busy) {
        close();
        return;
      }
      if ((receivingProgress || minecraftReady) && !failed) {
        return;
      }
      el('[data-title]').textContent = failed
        ? deviceFailed
          ? 'No se pudo iniciar Battly Worlds'
          : 'No se pudo conectar al mundo'
        : 'Conectando con el mundo…';
      el('[data-detail]').textContent = failed
        ? next.message
        : next.retry
          ? translateUiText(next.message) +
            ' · ' +
            translateUiText('Intento') +
            ' ' +
            (next.retry.attempt + 1)
          : 'Estableciendo la conexión con el anfitrión.';
      if (ready && !busy && !launched) {
        launched = true;
        this.preparing();
        launch(next.version);
      }
    },
  };
}
