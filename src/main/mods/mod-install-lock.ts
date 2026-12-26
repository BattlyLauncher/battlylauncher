import { resolve } from 'node:path';
const roots = new Set<string>();

function directoryKey(root: string) {
  return process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
}

export function isModInstallLocked(root: string): boolean {
  return roots.has(directoryKey(root));
}

export function acquireModInstallLock(root: string): (() => void) | undefined {
  const key = directoryKey(root);
  if (roots.has(key)) {
    return;
  }
  roots.add(key);
  return () => {
    roots.delete(key);
  };
}

export async function withModInstallLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const release = acquireModInstallLock(root);
  if (!release) {
    throw new Error('Espera a que termine la otra instalación de mods');
  }
  try {
    return await operation();
  } finally {
    release();
  }
}
