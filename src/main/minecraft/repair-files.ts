import { constants, type Stats } from 'node:fs';
import { copyFile, link, lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export function isInside(root: string, candidate: string): boolean {
  const value = relative(resolve(root), resolve(candidate));
  return value === '' || (!value.startsWith('..') && !isAbsolute(value));
}

export async function safeRepairPath(root: string, target: string): Promise<void> {
  if (!isInside(root, target) || resolve(root) === resolve(target)) {
    throw new Error('Ruta de reparación no válida');
  }
  const canonicalRoot = await realpath(root);
  let current = dirname(target);
  while (isInside(root, current)) {
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (info && !isInside(canonicalRoot, await realpath(current))) {
      throw new Error('La ruta sale de la instancia');
    }
    if (info?.isSymbolicLink()) {
      throw new Error('La reparación no admite enlaces simbólicos');
    }
    if (resolve(current) === resolve(root)) {
      break;
    }
    current = dirname(current);
  }
}
export async function fileStamp(path: string, beforeRename?: Stats): Promise<string> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error('El archivo no es regular');
  }
  // Renaming the original file can change ctime but not its identity or data.
  if (
    beforeRename &&
    (beforeRename.dev !== info.dev ||
      beforeRename.ino !== info.ino ||
      beforeRename.size !== info.size ||
      beforeRename.mtimeMs !== info.mtimeMs)
  ) {
    throw new Error('El archivo cambió durante la reparación.');
  }
  return `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`;
}

export async function directoryStamp(directory: string): Promise<string> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('No se pudo verificar la carpeta del juego.');
  }
  return [info.dev, info.ino, info.birthtimeMs].join(':');
}
export async function requireAbsent(path: string): Promise<void> {
  const exists = await lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return false;
      }
      throw error;
    },
  );
  if (exists) {
    throw new Error(
      'El archivo ya existe. No se sobrescribirá; conserva o mueve el archivo nuevo antes de deshacer.',
    );
  }
}

export interface FileMove {
  readonly from: string;
  readonly to: string;
  readonly stamp: string;
  readonly before?: () => void;
}

export async function moveExclusive(from: string, to: string): Promise<void> {
  // rename() can silently replace a new file created after the preflight.
  const before = await lstat(from);
  let linked = true;
  try {
    await link(from, to);
  } catch (error) {
    if (
      !['EPERM', 'ENOTSUP', 'EXDEV', 'EMLINK'].includes((error as NodeJS.ErrnoException).code ?? '')
    ) {
      throw error;
    }
    linked = false;
    await copyFile(from, to, constants.COPYFILE_EXCL);
  }
  try {
    await fileStamp(linked ? to : from, before);
    await unlink(from);
  } catch (error) {
    await unlink(to).catch(() => undefined);
    throw error;
  }
}

export async function moveRepairFiles(
  root: string,
  moves: readonly FileMove[],
  onMoved?: (move: FileMove, stamp: string) => void,
  finish?: () => Promise<void>,
): Promise<void> {
  const completed: { move: FileMove; stamp: string }[] = [];
  try {
    for (const move of moves) {
      move.before?.();
      await safeRepairPath(root, move.from);
      await safeRepairPath(root, move.to);
      await mkdir(dirname(move.to), { recursive: true });
      await requireAbsent(move.to);
      if ((await fileStamp(move.from)) !== move.stamp) {
        throw new Error('El archivo cambió durante la reparación.');
      }
      await moveExclusive(move.from, move.to);
      const stamp = await fileStamp(move.to);
      completed.push({ move, stamp });
      onMoved?.(move, stamp);
    }
    await finish?.();
  } catch (error) {
    const errors = [error];
    for (const { move, stamp } of completed.reverse()) {
      try {
        await safeRepairPath(root, move.to);
        await safeRepairPath(root, move.from);
        if ((await fileStamp(move.to)) !== stamp) {
          throw new Error('El archivo cambió durante la reparación.', { cause: error });
        }
        await moveExclusive(move.to, move.from);
      } catch (revertError) {
        errors.push(revertError);
      }
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'No se pudo deshacer la reparación.', { cause: error });
    }
    throw error;
  }
}
