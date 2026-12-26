import { supportSessionMs } from '../../shared/social/support-session';
import { askBattly } from '../ui/ask-modal';
import { setUiText } from '../i18n/dialog-text';
import './support-consent.css';

export function mountSupportConsent(): void {
  let current: AbortController | undefined;
  let expires: ReturnType<typeof setTimeout>;
  const end = document.createElement('button');
  end.type = 'button';
  end.className = 'battly-end-support';
  end.hidden = true;
  setUiText(end, 'Terminar asistencia remota');
  document.body.append(end);
  const hideSession = (): void => {
    clearTimeout(expires);
    end.hidden = true;
  };
  end.addEventListener('click', () => {
    void window.battly.endSupportSession().then(hideSession).catch(() => undefined);
  });
  const cancel = (): void => current?.abort();
  const unsubscribeEnd = window.battly.onSupportSessionEnded(() => {
    cancel();
    hideSession();
  });
  const unsubscribe = window.battly.onSupportConsentRequest((request) => {
    if (current || document.body.dataset.panel === 'login' || request.expiresAt <= Date.now()) {
      void window.battly.respondSupportConsent(request.id, false).catch(() => undefined);
      return;
    }
    const controller = new AbortController();
    current = controller;
    const timer = setTimeout(() => controller.abort(), Math.max(0, request.expiresAt - Date.now()));
    void askBattly({
      title: 'Asistencia de Battly',
      text: '¿Permitir una sesión de asistencia remota?',
      note: 'Durante un máximo de 30 minutos, el equipo de Battly podrá ver y controlar Minecraft y las secciones compartidas del launcher, consultar tus perfiles y registros y gestionar ajustes, servidores y salas.\n\nEn la carpeta .battly podrá leer y descargar los archivos permitidos, editar configuraciones y mover mods y packs a otra carpeta o a la papelera.\n\nBattly te pedirá confirmación para crear archivos de configuración, cambiar de cuenta o quitarla. Puedes terminar la sesión cuando quieras.',
      cancelText: 'Cancelar',
      confirmText: 'Permitir asistencia',
      focusCancel: true,
      signal: controller.signal,
    })
      .then(async (accepted) => {
        const approved = accepted && !controller.signal.aborted;
        await window.battly.respondSupportConsent(request.id, approved);
        if (approved && !controller.signal.aborted) {
          clearTimeout(expires);
          end.hidden = false;
          expires = setTimeout(hideSession, supportSessionMs);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        if (current === controller) {
          current = undefined;
        }
      });
  });
  const accountChanged = (): void => {
    cancel();
    hideSession();
    void window.battly.endSupportSession().catch(() => undefined);
  };
  window.addEventListener('battly:account-changed', accountChanged);
  const unsubscribeState = window.battly.onSocialRealtimeState((state) => {
    if (state === 'disconnected' || state === 'reconnecting') {
      cancel();
      hideSession();
    }
  });
  window.addEventListener(
    'beforeunload',
    () => {
      cancel();
      hideSession();
      end.remove();
      unsubscribe();
      unsubscribeState();
      unsubscribeEnd();
      window.removeEventListener('battly:account-changed', accountChanged);
    },
    { once: true },
  );
}
