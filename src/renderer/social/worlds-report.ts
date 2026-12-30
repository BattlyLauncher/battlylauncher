import { openWorldsModal } from '../overlay/worlds-modal';
import { node, err } from '../overlay/ui';
import { mountInlineSelect } from '../ui/inline-select';
import type { WorldsControlsApi } from './worlds-controls';
export function showWorldsReport(
  api: Pick<WorldsControlsApi, 'worldsAction'>,
  roomCode: string,
  target?: { userId: string; username: string },
): void {
  const modal = openWorldsModal('Reportar en Battly Worlds', 'globe', 'report');
  if (!modal) {
    return;
  }
  const { dialog, close } = modal;
  dialog.dataset.worldsReportDialog = '';
  const form = node('form');
  form.noValidate = true;
  const fields = node('div', 'report-fields');
  const context = node('p', 'report-target', target ? target.username : 'Reportar esta sala');
  if (target) {
    context.translate = false;
  }
  const categoryLabel = node('div', 'report-category', node('span', '', 'Motivo'));
  const category = node('select');
  category.setAttribute('aria-label', 'Motivo');
  for (const [value, label] of [
    ['harassment', 'Acoso'],
    ['hate', 'Odio o discriminación'],
    ['cheating', 'Trampas o abuso'],
    ['inappropriate', 'Contenido inapropiado'],
    ['privacy', 'Privacidad'],
    ['other', 'Otro motivo'],
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    category.append(option);
  }
  categoryLabel.append(category);
  mountInlineSelect(category);
  const description = node('textarea');
  description.required = true;
  description.minLength = 10;
  description.maxLength = 2000;
  description.rows = 4;
  const count = node('span', 'report-count');
  count.ariaHidden = 'true';
  const descriptionLabel = node(
    'label',
    'report-description',
    node('span', '', 'Describe lo ocurrido', count),
    description,
  );
  const privacy = node(
    'p',
    'report-privacy',
    'El equipo de Battly revisará el reporte. No incluyas contraseñas ni datos privados.',
  );
  privacy.id = 'report-privacy';
  const status = node('p', '');
  status.id = 'report-status';
  description.setAttribute('aria-describedby', `${status.id} ${privacy.id}`);
  status.setAttribute('role', 'status');
  const cancel = node('button', '', 'Cancelar');
  const send = node('button', 'primary', 'Enviar reporte');
  cancel.type = 'button';
  send.type = 'submit';
  cancel.onclick = close;
  fields.append(context, categoryLabel, descriptionLabel, privacy);
  form.append(fields, status, node('div', 'worlds-modal-actions', cancel, send));
  dialog.append(form);
  let sending = false;
  const updateCount = () => {
    count.textContent = description.value.length + ' / ' + description.maxLength;
    if (
      description.getAttribute('aria-invalid') &&
      description.value.trim().length >= description.minLength
    ) {
      description.removeAttribute('aria-invalid');
      status.textContent = '';
    }
  };
  description.oninput = updateCount;
  updateCount();
  form.onsubmit = (event) => {
    event.preventDefault();
    if (sending || send.hidden || !dialog.isConnected) {
      return;
    }
    const trimmed = description.value.trim();
    if (trimmed.length < description.minLength) {
      description.setAttribute('aria-invalid', 'true');
      status.dataset.error = 'true';
      status.textContent = 'Mínimo 10 caracteres';
      description.focus();
      return;
    }
    sending = true;
    fields.inert = true;
    send.disabled = true;
    cancel.textContent = 'Cerrar';
    status.dataset.error = 'false';
    status.textContent = 'Enviando reporte…';
    void api
      .worldsAction({
        type: 'report',
        roomCode,
        category: category.value,
        description: trimmed,
        ...(target ? { targetUserId: target.userId } : {}),
      })
      .then((result) => {
        if (!dialog.isConnected) {
          return;
        }
        fields.hidden = true;
        send.hidden = true;
        status.textContent =
          result.message || 'Reporte enviado correctamente. ¡Gracias por tu ayuda!';
        cancel.focus();
      })
      .catch((error) => {
        if (!dialog.isConnected) {
          return;
        }
        status.dataset.error = 'true';
        status.textContent = error instanceof Error ? err(error) : 'No se pudo enviar el reporte';
        cancel.textContent = 'Cancelar';
      })
      .finally(() => {
        sending = false;
        fields.inert = false;
        send.disabled = false;
      });
  };
  description.focus({ preventScroll: true });
}
