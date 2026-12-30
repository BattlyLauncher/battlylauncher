import type { AccountSummary } from '../../shared/accounts/account';
import { uiLocale } from '../i18n/locale';
import { cosmeticCopy } from './locales/copy';

let account: AccountSummary | undefined;
let current: HTMLDialogElement | undefined;

export function setCosmeticAccount(value: AccountSummary | undefined): void {
  if (account?.uuid !== value?.uuid) {
    current?.close();
  }
  account = value;
}

// The classic and compact home templates both bind their skin button before this hook.
export function bindCosmeticShop(editingSkin: () => string | undefined): void {
  const menu = document.querySelector<HTMLElement>('[data-account-dropdown] [data-skin-open]');
  const close = document.querySelector<HTMLElement>('[data-skin-dialog] header [data-skin-close]');
  const buttons: HTMLButtonElement[] = [];
  function insert(anchor: HTMLElement, inEditor: boolean): void {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = inEditor ? 'b-cape-action' : 'b-dropdown-item';
    button.dataset.cosmeticsOpen = '';
    button.translate = false;
    button.innerHTML = '<i class="fa-solid fa-shirt" aria-hidden="true"></i><span></span>';
    if (inEditor) {
      button.style.marginInlineEnd = '10px';
      button.style.display = 'inline-flex';
      button.style.alignItems = 'center';
      button.style.gap = '6px';
      anchor.before(button);
    } else {
      anchor.after(button);
    }
    buttons.push(button);
    button.addEventListener('click', () => void launch());
    async function launch() {
      if (current?.open) {
        return;
      }
      const identity = account;
      button.disabled = true;
      try {
        const { openShop } = await import('./shop');
        if (identity?.uuid !== account?.uuid || current?.open) {
          return;
        }
        const dropdown = document.querySelector<HTMLElement>('[data-account-dropdown]');
        if (dropdown) {
          dropdown.hidden = true;
          dropdown.classList.remove('show');
          document.querySelector('[data-account-trigger]')?.setAttribute('aria-expanded', 'false');
        }
        current = openShop(identity);
        current.addEventListener(
          'close',
          () => {
            if (!current?.open) {
              current = undefined;
            }
            (inEditor
              ? button
              : document.querySelector<HTMLElement>('[data-account-trigger]')
            )?.focus();
          },
          { once: true },
        );
      } catch {
        button.querySelector('span')!.textContent = cosmeticCopy(
          document.documentElement.lang || uiLocale(),
        ).retry;
      } finally {
        button.disabled = false;
      }
    }
    if (inEditor) {
      // Settings may be editing another saved account. Purchases always use the selected identity.
      const editor = anchor.closest('[data-skin-dialog]')!;
      new MutationObserver(() => {
        button.hidden = !account || editingSkin() !== account.uuid;
      }).observe(editor, { attributes: true, attributeFilter: ['hidden'] });
    }
  }
  if (menu) {
    insert(menu, false);
  }
  if (close) {
    insert(close, true);
  }
  const localize = () =>
    buttons.forEach((button) => {
      button.querySelector('span')!.textContent = cosmeticCopy(
        document.documentElement.lang || uiLocale(),
      ).title;
    });
  localize();
  new MutationObserver(localize).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['lang'],
  });
}
