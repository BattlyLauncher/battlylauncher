import { setTimeout as delay } from 'node:timers/promises';
import type { MinecraftDirectConnectServer } from '../../shared/minecraft/launch-contract';
import { parseMinecraftServerAddress } from '../../shared/minecraft/server-address';
import { normalizeWorldsAction } from '../../shared/social/battly-worlds-contract';
import { matchesWorldsVersion, parseWorldsVersion } from '../../shared/social/worlds-version';
import type { InstanceStore } from '../minecraft/instance-store';
import type { BattlyWorldsService } from './battly-worlds-service';

/** Support may join a room and check a saved instance, never install a host's files. */
export async function joinWorldsForSupport(
  worlds: BattlyWorldsService,
  identity: Parameters<BattlyWorldsService['act']>[0],
  params: readonly unknown[],
  signal: AbortSignal,
  instances: () => InstanceStore,
  launch: (id: string, address: MinecraftDirectConnectServer) => Promise<unknown>,
) {
  const action = normalizeWorldsAction({ type: 'join', code: params[0] });
  if (action.type !== 'join') {
    throw new Error('remote_world_unavailable');
  }
  signal.throwIfAborted();
  const existing = worlds.current();
  let room =
    existing.code === action.code && ['connecting', 'joined'].includes(existing.state)
      ? await worlds.snapshot(identity)
      : await worlds.act(identity, action);
  const deadline = Date.now() + 45000;
  while (room.state === 'connecting' && room.code === action.code && Date.now() < deadline) {
    await delay(800, undefined, { signal });
    room = await worlds.snapshot(identity);
  }
  signal.throwIfAborted();
  if (room.state !== 'joined') {
    return room;
  }
  const address = parseMinecraftServerAddress(room.address);
  if (!address || address.host !== '127.0.0.1' || room.code !== action.code) {
    throw new Error('remote_world_unavailable');
  }
  if (!params[1]) {
    return room;
  }
  const store = instances();
  const instance = (await store.list()).find(({ id }) => id === params[1]);
  const target = parseWorldsVersion(room.version);
  if (!instance || !target || !matchesWorldsVersion(instance, target)) {
    throw new Error('remote_world_instance_incompatible');
  }
  if (room.sharedContentId) {
    try {
      await worlds.prepareGuestInstance(identity, room.sharedContentId, instance.id, store, signal);
    } catch {
      signal.throwIfAborted();
      return {
        room,
        launch: {
          ok: false,
          message:
            'No se pudieron validar los archivos de esta instancia. Abre la conexión en Battly Worlds desde el launcher para revisar los mods y paquetes de la sala.',
        },
      };
    }
  }
  signal.throwIfAborted();
  const current = worlds.current();
  if (
    current.state !== 'joined' ||
    current.code !== room.code ||
    current.address !== room.address ||
    current.username !== identity.username ||
    current.version !== room.version ||
    current.sharedContentId !== room.sharedContentId
  ) {
    throw new Error('remote_world_unavailable');
  }
  return { room, launch: await launch(instance.id, address) };
}
