import logo from '../assets/icon.png?url';
import worldsScene from '../assets/instance-banners/vanilla.png?url';
import { worldsIcon } from './worlds-icons';

// Kept for the --original comparison in the local demo. The launcher uses the current layout.
export function classicDialog(): HTMLDialogElement {
  const dialog = document.createElement('dialog');
  dialog.className = 'bw-dialog';
  dialog.dataset.view = 'public';
  dialog.setAttribute('aria-labelledby', 'bw-title');
  dialog.innerHTML = /* HTML */ ` <header class="bw-header">
      <div class="bw-brand">
        <img alt="" /><span>Battly <strong>Worlds</strong></span>
      </div>
      <div class="bw-header-actions">
        <span
          class="bw-account"
          data-account
          >Tu cuenta de Battly</span
        ><button
          class="bw-icon"
          data-close
          aria-label="Cerrar Battly Worlds"
        >
          ✕
        </button>
      </div>
    </header>
    <div class="bw-body">
      <section class="bw-hero">
        <h1 id="bw-title">La aventura es mejor con tus amigos.</h1>
        <p>Comparte tu mundo de Minecraft entre Battly para Windows, Linux y Android.</p>
      </section>
      <div
        class="bw-notice"
        data-notice
        role="status"
        hidden
      ></div>
      <div class="bw-layout">
        <section
          class="bw-main"
          aria-label="Jugar en compañía"
        >
          <div
            class="bw-tabs"
            role="tablist"
            aria-label="Modo de conexión"
          >
            <button
              role="tab"
              aria-selected="true"
              aria-controls="bw-public"
              id="bw-public-tab"
              data-tab="public"
            >
              ${worldsIcon('globe')}<span>Salas públicas</span>
            </button>
            <button
              role="tab"
              aria-selected="false"
              aria-controls="bw-join"
              id="bw-join-tab"
              data-tab="join"
              tabindex="-1"
            >
              ${worldsIcon('play')}<span>Unirse a sala</span>
            </button>
            <button
              role="tab"
              aria-selected="false"
              aria-controls="bw-host"
              id="bw-host-tab"
              data-tab="host"
              tabindex="-1"
            >
              ${worldsIcon('room')}<span>Cómo compartir</span>
            </button>
            <button
              role="tab"
              aria-selected="false"
              aria-controls="bw-invites-panel"
              id="bw-invites-tab"
              data-tab="invites"
              tabindex="-1"
            >
              ${worldsIcon('invite')}<span>Invitaciones <span data-invite-count>0</span></span>
            </button>
          </div>
          <div class="bw-stage">
            <section
              class="bw-session"
              data-session
              hidden
            >
              <div class="bw-status"><span class="bw-dot"></span><strong data-status></strong></div>
              <p data-instructions></p>
              <div
                data-address
                hidden
              ></div>
              <div
                class="bw-room-code"
                data-code-box
                hidden
              >
                <div><small>CÓDIGO DE SALA</small><strong data-code></strong></div>
                <button
                  class="bw-secondary"
                  data-copy
                >
                  ${worldsIcon('copy')} Copiar
                </button>
              </div>
              <p
                class="bw-hint"
                data-room-version
              ></p>
              <div
                class="bw-members"
                data-members
              ></div>
              <button
                class="bw-secondary bw-leave"
                data-leave
              >
                ${worldsIcon('leave')} Salir de la sala
              </button>
            </section>
            <button
              class="bw-primary"
              data-connection-open
              hidden
            >
              Abrir conexión e iniciar Minecraft
            </button>
            <section
              id="bw-host"
              role="tabpanel"
              aria-labelledby="bw-host-tab"
              data-host
            >
              <div class="bw-stage-heading">
                <span class="bw-stage-icon">${worldsIcon('room')}</span>
                <div>
                  <h2>Tu aventura empieza en Minecraft.</h2>
                  <p>Crea la sala desde tu mundo y comparte el código con tus amigos.</p>
                </div>
              </div>
              <ol class="bw-host-steps">
                <li>
                  <div
                    class="bw-step-scene"
                    aria-hidden="true"
                  >
                    <img
                      src="${worldsScene}"
                      alt=""
                    />${worldsIcon('play')}
                  </div>
                  <strong>Entra en tu mundo</strong><span>Abre Minecraft desde Jugar.</span>
                </li>
                <li>
                  <div
                    class="bw-step-scene"
                    aria-hidden="true"
                  >
                    <img
                      src="${worldsScene}"
                      alt=""
                    />${worldsIcon('globe')}
                  </div>
                  <strong>Ábrelo en LAN</strong><span>Esc → Abrir en LAN → Iniciar mundo LAN.</span>
                </li>
                <li>
                  <div
                    class="bw-step-scene"
                    aria-hidden="true"
                  >
                    <img
                      src="${worldsScene}"
                      alt=""
                    />${worldsIcon('invite')}
                  </div>
                  <strong>Comparte desde el overlay</strong
                  ><span
                    >Los invitados podrán descargar tus mods y paquetes de recursos desde Modrinth y
                    CurseForge.</span
                  >
                </li>
              </ol>
              <button
                class="bw-primary"
                data-open-game-panel
                hidden
              >
                Abrir panel de Minecraft
              </button>
            </section>
            <form
              id="bw-join"
              role="tabpanel"
              aria-labelledby="bw-join-tab"
              data-join
              hidden
            >
              <div
                class="bw-join-art"
                aria-hidden="true"
              >
                <img
                  src="${worldsScene}"
                  alt=""
                /><span>${worldsIcon('globe')}</span>
              </div>
              <div class="bw-join-fields">
                <div class="bw-stage-heading">
                  <div>
                    <h2>¿Tienes un código?</h2>
                    <p>Escríbelo y únete al mundo de tus amigos.</p>
                  </div>
                </div>
                <label
                  >Código de la sala<input
                    name="code"
                    class="bw-code-input"
                    maxlength="6"
                    minlength="6"
                    pattern="[a-zA-Z0-9]{6}"
                    placeholder="ABC123"
                    autocomplete="off"
                    spellcheck="false"
                    required
                /></label>
                <button
                  class="bw-primary"
                  type="submit"
                >
                  ${worldsIcon('play')} Unirme a la aventura <span aria-hidden="true">→</span>
                </button>
                <p class="bw-hint">
                  Pídeselo al anfitrión o acepta una invitación en la pestaña Invitaciones.
                </p>
              </div>
            </form>
            <section
              id="bw-public"
              data-ad-surface
              role="tabpanel"
              aria-labelledby="bw-public-tab"
              hidden
            ></section>
            <section
              id="bw-invites-panel"
              role="tabpanel"
              aria-labelledby="bw-invites-tab"
              hidden
            >
              <div data-invites></div>
            </section>
          </div>
        </section>
      </div>
    </div>`;
  dialog.querySelector('img')!.src = logo;
  return dialog;
}
