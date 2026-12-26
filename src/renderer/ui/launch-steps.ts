import { setUiText } from '../i18n/dialog-text';

/** The core's percentage measures a file phase, never the JVM's startup. */
export function updateLaunchSteps(
  dialog: HTMLElement,
  state: 'preparing' | 'files-ready' | 'running' | 'ready',
): void {
  const files = dialog.querySelector<HTMLElement>('[data-launch-files]');
  const game = dialog.querySelector<HTMLElement>('[data-launch-status]');
  const preparing = state === 'preparing';
  const ready = state === 'ready';
  const waiting = preparing || state === 'files-ready';
  if (files) {
    files.removeAttribute('title');
    setUiText(files, preparing ? 'Comprobando archivos...' : 'Archivos preparados');
  }
  if (game) {
    setUiText(game, ready ? 'Minecraft iniciado' : 'Iniciando Minecraft');
    game.parentElement?.classList.toggle('is-waiting', waiting);
  }
  const filesIcon = dialog.querySelector<HTMLElement>('[data-launch-files-icon]');
  const gameIcon = dialog.querySelector<HTMLElement>('[data-launch-game-icon]');
  if (filesIcon) {
    filesIcon.className = preparing ? 'fas fa-sync fa-spin' : 'fas fa-check';
  }
  if (gameIcon) {
    gameIcon.className = waiting ? 'fas fa-clock' : ready ? 'fas fa-check' : 'fas fa-sync fa-spin';
  }
  const percent = dialog.querySelector<HTMLElement>('[data-launch-inline-percent]');
  if (percent) {
    percent.textContent = '';
  }
}
