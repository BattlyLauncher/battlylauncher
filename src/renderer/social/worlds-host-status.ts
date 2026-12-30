import type { WorldsSnapshot } from '../../shared/social/battly-worlds-contract';

export function hostStatus(phase: WorldsSnapshot['hostContent']) {
  switch (phase) {
    case 'scanning':
    case 'resolving':
      return {
        title:
          phase === 'scanning'
            ? 'Revisando mods y paquetes de recursos…'
            : 'Buscando descargas compatibles…',
        help: 'Mantén el mundo abierto en LAN mientras Battly comprueba los archivos.',
      };
    case 'shared':
      return { help: 'Tus amigos podrán descargar los mods y paquetes de recursos al entrar.' };
    case 'partial':
      return { help: 'Tus amigos podrán descargar el resto del contenido al entrar.' };
    case 'unshared':
      return { help: 'La sala está abierta, pero ningún archivo se descargará automáticamente.' };
    case 'failed':
      return { title: 'No se pudo compartir el mundo' };
    default:
      return undefined;
  }
}
