import {
  compareClientVersions,
  type BattlyClientBuild,
} from '../../shared/minecraft/battly-client-contract';
import { uiLocale } from '../i18n/locale';

// Match the updater's version/build priority, independently of publication order.
export function latestClientBuilds(
  builds: readonly BattlyClientBuild[],
  channel: BattlyClientBuild['channel'],
): BattlyClientBuild[] {
  const latest = new Map<string, BattlyClientBuild>();
  for (const item of builds) {
    if (item.channel !== channel) {
      continue;
    }
    const previous = latest.get(item.minecraftVersion);
    if (
      !previous ||
      (compareClientVersions(item.clientVersion, previous.clientVersion) ||
        item.build - previous.build) > 0
    ) {
      latest.set(item.minecraftVersion, item);
    }
  }
  return [...latest.values()].sort((a, b) =>
    b.minecraftVersion.localeCompare(a.minecraftVersion, 'en', { numeric: true }),
  );
}

export function clientBuildCard(item: BattlyClientBuild, newest: boolean) {
  const label = document.createElement('label');
  label.className = 'label client-version';
  const game = 'Minecraft ' + item.minecraftVersion;
  const client = 'Battly Client ' + item.clientVersion + ' (#' + item.build + ')';
  label.title = [game, client].join(' · ');
  label.dataset.game = item.minecraftVersion;

  const input = document.createElement('input');
  input.type = 'radio';
  input.name = 'download-battly-client-build';
  input.value = item.id;

  const block = document.createElement('span');
  block.className = 'client-block';
  block.setAttribute('aria-hidden', 'true');
  const info = document.createElement('span');
  info.className = 'client-description';
  info.translate = false;
  const title = document.createElement('span');
  title.className = 'texto';
  title.textContent = game;
  const details = document.createElement('small');
  const size = new Intl.NumberFormat(uiLocale(), {
    style: 'unit',
    unit: 'megabyte',
    maximumFractionDigits: 1,
  }).format(item.size / 1_000_000);
  details.textContent = ['Java ' + item.javaVersion, size].join(' · ');
  info.append(title, details);
  label.append(input, block, info);
  if (newest) {
    const badge = document.createElement('span');
    badge.className = 'client-latest';
    badge.textContent = 'Última versión';
    label.append(badge);
  }
  const check = document.createElement('i');
  check.className = 'fa-solid fa-check';
  check.setAttribute('aria-hidden', 'true');
  label.append(check);
  return { label, input };
}
