const publicBase = 'https://api.battlylauncher.com/mods/catalog/';
const modrinthCdn = 'https://cdn.modrinth.com';
const curseForgeCdns = new Set([
  'https://edge.forgecdn.net',
  'https://media.forgecdn.net',
  'https://mediafilez.forgecdn.net',
]);

export const publicModrinthAssetFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== modrinthCdn || url.username || url.password) {
    throw new TypeError('Invalid catalog download URL');
  }
  return fetch(url, { ...init, credentials: 'omit', redirect: 'error' });
};

export function catalogImageTransport(curseForgeFetch: typeof fetch): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.origin === modrinthCdn
      ? publicModrinthAssetFetch(url, init)
      : curseForgeFetch(url, init);
  };
}

export function battlyCatalogBase(): URL {
  const url = new URL(process.env.BATTLY_CATALOG_API_URL ?? publicBase);
  if (
    url.href !== publicBase &&
    !(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/mods/catalog/')
  ) {
    throw new TypeError('Invalid Battly catalog API');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError('Invalid Battly catalog API');
  }
  return url;
}

export function authenticatedCatalogFetch(
  getToken: () => Promise<string>,
  image = false,
  retries = 2,
): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const base = battlyCatalogBase();
    const relative =
      url.origin === base.origin && url.pathname.startsWith(base.pathname)
        ? url.pathname.slice(base.pathname.length)
        : '';
    const destination =
      relative.startsWith('curseforge/') || relative === 'recommended'
        ? url
        : new URL('file', base);
    const fileDownload = destination !== url && !image;
    if (destination !== url) {
      if (!curseForgeCdns.has(url.origin) || url.username || url.password) {
        throw new TypeError('Invalid catalog download URL');
      }
      // Use ForgeCDN's fixed file endpoint without following a redirect with credentials.
      if (fileDownload && url.hostname === 'edge.forgecdn.net' && url.pathname.startsWith('/files/')) {
        url.hostname = 'mediafilez.forgecdn.net';
      }
      destination.searchParams.set('url', url.href);
      if (image) {
        destination.searchParams.set('kind', 'image');
      }
    }
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${await getToken()}`);
    const options = { ...init, headers, redirect: 'error' as const };
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(destination, options);
      const retryable =
        response.status === 429 ||
        response.status === 503 ||
        (fileDownload && [408, 500, 502, 504].includes(response.status));
      if (!retryable || attempt >= retries) {
        return response;
      }
      const waitSeconds = Number(response.headers.get('Retry-After'));
      const waitMs = waitSeconds > 0 ? Math.min(60, waitSeconds) * 1000 : 500 * 2 ** attempt;
      await response.body?.cancel();
      await delay(waitMs, undefined, { signal: init?.signal ?? undefined });
    }
  };
}
import { setTimeout as delay } from 'node:timers/promises';
