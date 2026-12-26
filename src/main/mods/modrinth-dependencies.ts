import type { ModrinthClient, ModrinthVersion } from './modrinth-client';

const fabric = new Set(['fabric', 'quilt', 'legacy-fabric']);
const forge = new Set(['forge', 'neoforge']);

/** Modrinth merges the dependencies of all loaders for a universal JAR. */
export function modrinthDependencies(
  client: ModrinthClient,
  gameVersion: string,
  loader: string,
  signal?: AbortSignal,
) {
  const other = fabric.has(loader) ? forge : forge.has(loader) ? fabric : undefined;
  const lists = new Map<string, Promise<readonly ModrinthVersion[]>>();
  const alternatives = new Map<string, Promise<readonly ModrinthVersion[]>>();
  const list = (id: string) => {
    if (!lists.has(id)) {
      lists.set(id, client.projectVersions(id, gameVersion, loader, signal));
    }
    return lists.get(id)!;
  };

  // An empty filtered list alone can also mean a genuinely missing dependency.
  // Require both an exclusive project and a matching build for the other loader.
  const otherBuilds = async (id: string) => {
    const project = await client.project(id, signal);
    if (!other || !project.loaders?.length || !project.loaders.every((l) => other.has(l))) {
      return [];
    }
    const versions = await client.projectVersions(id, gameVersion, '', signal);
    return versions.filter(
      (v) =>
        v.projectId === id &&
        v.gameVersions.includes(gameVersion) &&
        v.loaders.length &&
        v.loaders.every((l) => other.has(l)),
    );
  };

  const forLoader = async (version: ModrinthVersion): Promise<ModrinthVersion> => {
    if (
      !other ||
      !version.loaders?.includes(loader) ||
      !version.loaders.some((l) => other.has(l)) ||
      !version.gameVersions.includes(gameVersion)
    ) {
      return version;
    }
    // Keep malformed manifests from triggering unbounded lookups before the
    // regular resolver's dependency limit is checked.
    const required = version.dependencies.filter((dep) => dep.dependencyType === 'required');
    if (required.length > 128) {
      return version;
    }
    const dependencies = [];
    for (const dep of version.dependencies) {
      signal?.throwIfAborted();
      const id = dep.projectId;
      if (id && dep.dependencyType === 'required' && !dep.versionId && !(await list(id)).length) {
        if (!alternatives.has(id)) {
          alternatives.set(id, otherBuilds(id));
        }
        const builds = await alternatives.get(id)!;
        if (builds.some((v) => v.loaders.some((l) => version.loaders.includes(l)))) {
          continue;
        }
      }
      dependencies.push(dep);
    }
    return { ...version, dependencies };
  };
  return { list, forLoader };
}
