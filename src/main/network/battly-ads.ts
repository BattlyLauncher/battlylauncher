import { isAdSlot, type BattlyAd } from '../../shared/battly-ads';

const origin = 'https://battlylauncher.com';
type BattlyAdOffer = Omit<Partial<BattlyAd>, 'clickUrl'> & { clickPath?: unknown };

export function secureAdUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 1000) {return null;}
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export async function fetchBattlyAd(slot: unknown, locale: unknown, previousId?: unknown): Promise<BattlyAd | null> {
  if (!isAdSlot(slot)) {return null;}
  const url = new URL(`/api/ads/placement/${slot}`, origin);
  if (typeof previousId === 'string' && /^[\w-]{1,128}$/.test(previousId)) {
    url.searchParams.set('previous', previousId);
  }
  try {
    const response = await fetch(url.href, {
      headers: {
        Accept: 'application/json',
        'Accept-Language':
          typeof locale === 'string' && /^[a-z]{2}(?:-[a-zA-Z]{2})?$/.test(locale) ? locale : 'es',
        'User-Agent': `BattlyLauncher desktop ${{ win32: 'Windows', darwin: 'Macintosh', linux: 'Linux' }[process.platform as 'win32' | 'darwin' | 'linux'] ?? ''}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok || response.status === 204) {return null;}
    const ad = (await response.json()) as BattlyAdOffer | null;
    const target = secureAdUrl(ad?.target);
    if (
      !target ||
      typeof ad?.title !== 'string' ||
      !ad.title.trim() ||
      typeof ad.view !== 'string' ||
      ad.view.length > 1024 ||
      !/^[\w-]+\.[\w-]{43}$/.test(ad.view)
    )
      {return null;}
    const id = typeof ad.id === 'string' && /^[\w-]{1,128}$/.test(ad.id) ? ad.id : undefined;
    const earlyClickPath = id && '/api/ad/click/' + id + '?v=' + ad.view;
    const image = ad.layoutType === 'text-only' ? null : secureAdUrl(ad.image);
    const video = slot === 'launch' ? secureAdUrl(ad.video) : null;
    if ((ad.layoutType === 'image-only' || slot === 'launch') && !image && !video) {return null;}
    const layoutType = ad.layoutType === 'image-only' ? 'image-only' : image ? 'text-image' : 'text-only';
    return {
      layoutType,
      clickUrl: earlyClickPath && ad.clickPath === earlyClickPath ? origin + earlyClickPath : undefined,
      id,
      title: ad.title.slice(0, 100),
      description: layoutType !== 'image-only' && typeof ad.description === 'string' ? ad.description.slice(0, 300) : '',
      image,
      ...(video ? { video } : {}),
      target,
      view: ad.view,
    };
  } catch {
    return null;
  }
}

export async function recordBattlyAdView(view: unknown): Promise<string | null> {
  if (typeof view !== 'string' || view.length > 1024 || !/^[\w-]+\.[\w-]{43}$/.test(view))
    {return null;}
  try {
    const response = await fetch(`${origin}/api/ads/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ view }),
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok || response.status === 204) {return null;}
    const { clickPath } = (await response.json()) as { clickPath?: string };
    return typeof clickPath === 'string' &&
      /^\/api\/ad\/click\/[\w-]+\?iid=[a-f0-9-]{36}$/.test(clickPath)
      ? origin + clickPath
      : null;
  } catch {
    return null;
  }
}
