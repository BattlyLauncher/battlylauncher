import * as yauzl from 'yauzl';

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Fabric accepts literal line breaks in JSON strings. Normalize only those
// characters; keep structural syntax strict and never infer an ID from a filename.
function metadataJson(text: string, mixins?: MixinArchive): unknown {
  let quoted = false;
  let escaped = false;
  let normalized = '';
  for (const char of text) {
    if (quoted && char.charCodeAt(0) < 32) {
      normalized += JSON.stringify(char).slice(1, -1);
      escaped = false;
      continue;
    }
    normalized += char;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
    }
  }
  const parsed: unknown = JSON.parse(normalized);
  if (mixins) {
    // JSON.parse silently accepts the last of two IDs or class lists. Once
    // syntax is verified, check field names independently within each object.
    const objects: Set<string>[] = [];
    for (const [token] of normalized.matchAll(/[{}]|"(?:[^"\\]|\\.)*"(?:\s*:)?/g)) {
      if (token === '{') {
        objects.push(new Set());
      } else if (token === '}') {
        objects.pop();
      } else if (token.endsWith(':')) {
        const key = JSON.parse(token.slice(0, -1)) as string;
        const keys = objects.at(-1);
        if (keys?.has(key)) {
          mixins.ambiguous = true;
          break;
        }
        keys?.add(key);
      }
    }
  }
  return parsed;
}

/** Only populated on a Mixin diagnosis, during the existing central directory walk. */
export class MixinArchive {
  readonly configs = new Map<string, ReadonlySet<string> | null>();
  readonly required = new Set<string>();
  readonly aliases = new Set<string>();
  readonly descriptors = new Set<string>();
  complete = false;
  ambiguous = false;
  declarations = 0;

  constructor(readonly requested: ReadonlySet<string>) {}

  readClasses(name: string, text: string): void {
    const config = record(metadataJson(text, this));
    if (!Array.isArray(config.mixins) && !Array.isArray(config.client)) {
      return;
    }
    const classes = new Set<string>();
    for (const list of [config.mixins, config.client]) {
      if (!Array.isArray(list)) {
        continue;
      }
      if (list.length > 4096) {
        return;
      }
      for (const item of list as unknown[]) {
        if (typeof item !== 'string' || !/^[\w.$/]{1,220}$/.test(item)) {
          return;
        }
        const relative = item.replaceAll('/', '.');
        classes.add(relative);
        if (typeof config.package === 'string' && /^[\w.$]{1,220}$/.test(config.package)) {
          classes.add(config.package + '.' + relative);
        }
      }
    }
    this.configs.set(name, classes);
  }

  addDependency(value: unknown): void {
    if (typeof value === 'string' && /^[a-z0-9_.-]{1,120}$/i.test(value)) {
      this.required.add(value.toLowerCase());
    }
  }

  forgeDependency(section: string, neoForge: boolean): void {
    if (
      !/^\s*\[\[dependencies\./i.test(section) ||
      /^[ \t]*(?:mandatory\s*=\s*false\b|type\s*=\s*["'](?:optional|discouraged|incompatible)["']|side\s*=\s*["']SERVER["'])/im.test(
        section,
      )
    ) {
      return;
    }
    // A bare modId under dependencies is not a mandatory Forge declaration.
    // NeoForge's type, on the other hand, defaults to "required".
    if (
      !neoForge &&
      !/^[ \t]*(?:mandatory\s*=\s*true\b|type\s*=\s*["']required["'])/im.test(section)
    ) {
      return;
    }
    this.addDependency(section.match(/^[ \t]*modId\s*=\s*["']([a-z0-9_.-]+)["']/im)?.[1]);
  }

  jsonDependencies(data: Record<string, unknown>, quilt: boolean): void {
    if (quilt && Array.isArray(data.depends)) {
      for (const dep of (data.depends as unknown[]).flat()) {
        if (record(dep).optional !== true) {
          this.addDependency(typeof dep === 'string' ? dep : record(dep).id);
        }
      }
    } else {
      for (const id of Object.keys(record(data.depends ?? data.requires))) {
        this.addDependency(id);
      }
    }
    if (Array.isArray(data.provides)) {
      for (const item of data.provides as unknown[]) {
        const id = typeof item === 'string' ? item : record(item).id;
        if (typeof id === 'string') {
          this.aliases.add(id.toLowerCase());
        }
      }
    }
  }
}

// Read only metadata, never inflate every file in a mod archive.
export function readCrashModIds(
  path: string,
  loader?: string,
  mixins?: MixinArchive,
): Promise<ReadonlySet<string>> {
  return new Promise((resolve) => {
    const ids = new Set<string>();
    let archive: yauzl.ZipFile | undefined;
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      archive?.close();
      resolve(ids);
    };
    const timer = setTimeout(finish, 2000);
    const options = { lazyEntries: true, autoClose: true, strictFileNames: !!mixins };
    yauzl.open(path, options, (error, zip) => {
      if (settled) {
        zip?.close();
        return;
      }
      if (error || !zip) {
        finish();
        return;
      }
      archive = zip;
      let entries = 0;
      let quiltMetadata = false;
      let bytes = 0;
      zip.on('error', finish);
      zip.on('end', () => {
        if (mixins && !settled) {
          mixins.complete = true;
        }
        finish();
      });
      zip.on('entry', (entry: yauzl.Entry) => {
        if (settled) {
          return;
        }
        // A single large content mod can carry tens of thousands of assets.
        // Keep the tighter launch preflight cap outside Mixin diagnostics.
        if (++entries > (mixins ? 32768 : 10000)) {
          finish();
          return;
        }
        const config = mixins?.requested.has(entry.fileName);
        if (config && mixins) {
          // A log references an exact, case-sensitive classpath resource. Never
          // scan arbitrary JSON files looking for partial matches.
          if (
            mixins.configs.has(entry.fileName) ||
            !entry.uncompressedSize ||
            entry.isEncrypted()
          ) {
            mixins.ambiguous = true;
          }
          mixins.configs.set(entry.fileName, null);
        }
        if (
          !config &&
          ![
            'fabric.mod.json',
            'quilt.mod.json',
            'META-INF/mods.toml',
            'META-INF/neoforge.mods.toml',
            'mcmod.info',
          ].includes(entry.fileName)
        ) {
          zip.readEntry();
          return;
        }
        if (loader && !config) {
          const allowed =
            loader === 'fabric'
              ? ['fabric.mod.json']
              : loader === 'quilt'
                ? ['fabric.mod.json', 'quilt.mod.json']
                : loader === 'forge'
                  ? ['META-INF/mods.toml', 'mcmod.info']
                  : ['META-INF/neoforge.mods.toml'];
          if (
            !allowed.includes(entry.fileName) ||
            (quiltMetadata && entry.fileName === 'fabric.mod.json')
          ) {
            zip.readEntry();
            return;
          }
          if (loader === 'quilt' && entry.fileName === 'quilt.mod.json') {
            quiltMetadata = true;
            ids.clear();
            if (mixins) {
              mixins.declarations = 0;
              mixins.required.clear();
              mixins.aliases.clear();
            }
          }
        }
        if (mixins && !config) {
          if (mixins.descriptors.has(entry.fileName)) {
            mixins.ambiguous = true;
          }
          mixins.descriptors.add(entry.fileName);
        }
        if (entry.uncompressedSize > 262144 || entry.generalPurposeBitFlag & 1) {
          finish();
          return;
        }
        zip.openReadStream(entry, (readError, stream) => {
          if (readError || !stream) {
            finish();
            return;
          }
          if (settled) {
            stream.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          stream.on('error', finish);
          stream.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 1048576 || settled) {
              stream.destroy();
              finish();
              return;
            }
            chunks.push(chunk);
          });
          stream.on('end', () => {
            if (settled) {
              return;
            }
            try {
              const text = Buffer.concat(chunks).toString('utf8');
              if (config && mixins) {
                mixins.readClasses(entry.fileName, text);
                zip.readEntry();
                return;
              }
              const add = (value: unknown): void => {
                if (mixins) {
                  mixins.declarations++;
                }
                if (typeof value === 'string' && /^[a-z0-9_.-]{1,120}$/i.test(value)) {
                  ids.add(value.toLowerCase());
                }
              };
              if (entry.fileName.endsWith('.toml')) {
                // Only mod declarations, never dependency modId fields.
                for (const section of text.split(/(?=^\s*\[)/m)) {
                  if (!/^\s*\[\[mods\]\]/.test(section)) {
                    mixins?.forgeDependency(
                      section,
                      entry.fileName === 'META-INF/neoforge.mods.toml',
                    );
                    continue;
                  }
                  if (mixins && section.match(/^[ \t]*modId\s*=/gim)?.length !== 1) {
                    mixins.ambiguous = true;
                  }
                  add(section.match(/^\s*modId\s*=\s*["']([a-z0-9_.-]+)["']/im)?.[1]);
                }
              } else {
                const data: unknown = metadataJson(text, mixins);
                if (entry.fileName === 'fabric.mod.json') {
                  add(record(data).id);
                  mixins?.jsonDependencies(record(data), false);
                } else if (entry.fileName === 'quilt.mod.json') {
                  const quilt = record(record(data).quilt_loader);
                  add(quilt.id);
                  mixins?.jsonDependencies(quilt, true);
                } else {
                  const mods: unknown = Array.isArray(data) ? data : record(data).modList;
                  if (Array.isArray(mods)) {
                    for (const mod of mods as unknown[]) {
                      add(record(mod).modid);
                      const deps = record(mod).dependencies;
                      if (mixins && Array.isArray(deps)) {
                        for (const dep of deps as unknown[]) {
                          if (typeof dep === 'string') {
                            mixins.addDependency(
                              dep.match(/^required-(?:after|before):([a-z0-9_.-]+)/i)?.[1],
                            );
                          }
                        }
                      }
                    }
                  }
                }
              }
            } catch {
              if (mixins) {
                mixins.ambiguous = true;
              }
            }
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}
