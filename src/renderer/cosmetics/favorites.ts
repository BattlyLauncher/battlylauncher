// The skin panel resolves Microsoft accounts to their linked Battly account first.
export function cosmeticFavorites(uuid: string) {
  const key = 'battly:cosmetics:favorites:' + uuid;
  const saved = new Set<string>();
  try {
    const raw = localStorage.getItem(key);
    const ids: unknown = raw && JSON.parse(raw);
    if (Array.isArray(ids)) {
      for (const id of ids.slice(0, 1000)) {
        if (typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
          saved.add(id);
        }
      }
    }
  } catch {
    // A broken or inaccessible local preference should not prevent opening the shop.
  }
  return {
    has: (id: string) => saved.has(id),
    toggle(id: string): boolean {
      const remove = saved.has(id);
      if (remove) {
        saved.delete(id);
      } else {
        saved.add(id);
      }
      try {
        localStorage.setItem(key, JSON.stringify([...saved]));
        return true;
      } catch {
        if (remove) {
          saved.add(id);
        } else {
          saved.delete(id);
        }
        return false;
      }
    },
  };
}
