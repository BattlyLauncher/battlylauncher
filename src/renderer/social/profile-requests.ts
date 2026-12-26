import type { SocialProfile } from '../../shared/social/social-contract';

type CachedProfile = { profile: SocialProfile; expires: number };
type CardUpdate = (profile: SocialProfile) => void;

/** Cosmetic requests may wait. Opening a profile or chat always skips the card queue. */
export class SocialProfileRequests {
  readonly #load: (userId: string) => Promise<SocialProfile>;
  readonly #cache = new Map<string, CachedProfile>();
  readonly #pending = new Map<string, Promise<SocialProfile>>();
  readonly #cards = new Map<string, CardUpdate>();
  #activeCards = 0;
  #generation = 0;

  constructor(load: (userId: string) => Promise<SocialProfile>) {
    this.#load = load;
  }

  clear(): void {
    this.#generation++;
    this.#cache.clear();
    this.#pending.clear();
    this.#cards.clear();
  }

  request(userId: string): Promise<SocialProfile> {
    const cached = this.#cache.get(userId);
    if (cached && cached.expires > Date.now()) {
      return Promise.resolve(cached.profile);
    }
    const pending = this.#pending.get(userId);
    if (pending) {
      return pending;
    }
    const generation = this.#generation;
    const request = this.#load(userId)
      .then((profile) => {
        if (generation === this.#generation) {
          this.#cache.delete(userId);
          if (this.#cache.size >= 500) {
            this.#cache.delete(this.#cache.keys().next().value!);
          }
          this.#cache.set(userId, { profile, expires: Date.now() + 300_000 });
        }
        return profile;
      })
      .finally(() => {
        if (generation === this.#generation) {
          this.#pending.delete(userId);
        }
      });
    this.#pending.set(userId, request);
    return request;
  }

  queueCard(userId: string, update: CardUpdate): void {
    this.#cards.set(userId, update);
    this.#pump();
  }

  resetCards(): void {
    this.#cards.clear();
  }

  #pump(): void {
    while (this.#activeCards < 3 && this.#cards.size) {
      const [userId, update] = this.#cards.entries().next().value!;
      this.#cards.delete(userId);
      this.#activeCards++;
      const generation = this.#generation;
      void this.request(userId)
        .then((profile) => {
          if (generation === this.#generation) {
            update(profile);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.#activeCards--;
          this.#pump();
        });
    }
  }
}
