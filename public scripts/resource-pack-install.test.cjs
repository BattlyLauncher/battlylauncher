const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const Zip = require('adm-zip');
const { CurseForgeCatalog } = require('../dist/main/mods/curseforge-catalog');
const { ModInstaller } = require('../dist/main/mods/mod-installer');
const { normalizeModInstallRequest } = require('../dist/shared/mods/mod-contract');

const request = {
  projectType: 'resourcepack',
  projectId: 'yfDziwn1',
  versionId: 'Lb91v9dc',
  loader: 'minecraft',
  gameVersion: '26.4',
  destinationInstanceId: 'my-mods',
};
const pack = 'SodiumTranslations.zip';
const jar = 'sodium-fabric.jar';
const hash = (data, algorithm) => createHash(algorithm).update(data).digest('hex');
function archive(file, data) {
  const zip = new Zip();
  zip.addFile(file, Buffer.from(JSON.stringify(data)));
  return zip.toBuffer();
}
const files = {
  [pack]: archive('pack.mcmeta', { pack: { description: 'Translations' } }),
  [jar]: archive('fabric.mod.json', { id: 'sodium', version: '0.9.4' }),
  'parent.zip': archive('pack.mcmeta', { pack: { description: 'Parent' } }),
};
const required = (projectId, versionId = null) => ({
  dependencyType: 'required',
  projectId,
  versionId,
});
function mrVersion(projectId, id, filename, dependencies = []) {
  const data = files[filename];
  return {
    projectId,
    id,
    gameVersions: ['26.4'],
    loaders: [filename === jar ? 'fabric' : 'minecraft'],
    files: [
      {
        filename,
        primary: true,
        size: data.length,
        url: 'https://cdn.modrinth.com/' + filename,
        sha512: hash(data, 'sha512'),
      },
    ],
    dependencies,
  };
}
async function fixture(t, provider) {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-pack-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const fetched = [],
    loaders = [];
  const state = { root, fetched, loaders, corrupt: false };
  const fetchAsset = (url) => {
    const name = url.pathname.slice(1);
    fetched.push(name);
    const data = files[name];
    return new Response(state.corrupt && name === pack ? Buffer.alloc(data.length) : data);
  };
  if (provider === 'Modrinth') {
    const versions = {
      yfDziwn1: mrVersion('yfDziwn1', request.versionId, pack, [required('AANobbMI')]),
      AANobbMI: mrVersion('AANobbMI', 'mod-1', jar),
      parent: mrVersion('parent', 'pack-2', 'parent.zip'),
    };
    const client = {
      version: async (id) => Object.values(versions).find((v) => v.id === id),
      project: async (id) =>
        id === 'parent'
          ? { projectType: 'resourcepack', title: 'Parent' }
          : { projectType: 'mod', title: 'Sodium' },
      projectVersions: async (id, game, loader) => {
        loaders.push(loader);
        const v = versions[id];
        return v?.loaders.includes(loader) && v.gameVersions.includes(game) ? [v] : [];
      },
    };
    const installer = new ModInstaller(client, root, async (url) => fetchAsset(url));
    return Object.assign(state, {
      versions,
      install: (extra = {}) =>
        installer.install(normalizeModInstallRequest({ ...request, ...extra })),
    });
  }
  const file = (id, modId, fileName, gameVersions, dependencies = []) => ({
    id,
    modId,
    fileName,
    gameId: 432,
    gameVersions,
    dependencies,
    isAvailable: true,
    fileLength: files[fileName].length,
    hashes: [{ algo: 1, value: hash(files[fileName], 'sha1') }],
    downloadUrl: 'https://mediafilez.forgecdn.net/' + fileName,
  });
  const catalog = new CurseForgeCatalog('https://example.test/', async (url) => {
    if (url.hostname === 'mediafilez.forgecdn.net') return fetchAsset(url);
    const ok = (data) => Response.json({ data: { data } });
    if (url.pathname === '/mod/867964')
      return ok({ id: 867964, name: 'Translations', gameId: 432, classId: 12 });
    if (url.pathname === '/mod/394468')
      return ok({ id: 394468, name: 'Sodium', gameId: 432, classId: 6 });
    if (url.pathname === '/mod/867964/file/10615781')
      return ok(file(10615781, 867964, pack, ['26.4'], [{ modId: 394468, relationType: 3 }]));
    assert.equal(url.pathname, '/mod/394468/files');
    loaders.push(url.searchParams.get('modLoaderType'));
    return ok([file(10150741, 394468, jar, ['26.4', 'Fabric'])]);
  });
  return Object.assign(state, {
    install: (extra = {}) =>
      catalog.install(
        normalizeModInstallRequest({
          ...request,
          projectId: 'curseforge-867964',
          versionId: '10615781',
          ...extra,
        }),
        root,
      ),
  });
}

for (const provider of ['Modrinth', 'CurseForge']) {
  test(provider + ' installs translations alone and names the runtime requirement', async (t) => {
    const { root, install, fetched, loaders } = await fixture(t, provider);
    assert.deepEqual(await install(), { installed: [pack], requiredMods: ['Sodium'] });
    assert.deepEqual(loaders, []);
    assert.deepEqual(fetched, [pack]);
    assert.deepEqual(await fs.readFile(join(root, 'resourcepacks', pack)), files[pack]);
    assert.deepEqual(await fs.readdir(root), ['resourcepacks']);
  });
  test(provider + ' installs the requested loader dependency and reuses both files', async (t) => {
    const { root, install, fetched, loaders } = await fixture(t, provider);
    const options = { packModLoader: 'fabric' };
    assert.deepEqual((await install(options)).installed, [jar, pack]);
    assert.deepEqual(loaders, [provider === 'Modrinth' ? 'fabric' : '4']);
    await install(options);
    assert.deepEqual(fetched, [jar, pack]);
    assert.deepEqual(await fs.readdir(join(root, 'mods')), [jar]);
    assert.deepEqual(await fs.readdir(join(root, 'resourcepacks')), [pack]);
  });
  test(provider + ' never substitutes a Fabric JAR for a different loader', async (t) => {
    const { install, fetched } = await fixture(t, provider);
    assert.deepEqual(await install({ packModLoader: 'forge' }), {
      installed: [pack],
      requiredMods: ['Sodium'],
    });
    assert.deepEqual(fetched, [pack]);
  });
  test(provider + ' preserves differently named and disabled JARs', async (t) => {
    const { root, install } = await fixture(t, provider);
    const mods = join(root, 'mods');
    await fs.mkdir(mods);
    const original = archive('fabric.mod.json', { id: 'sodium', version: '0.9.2' });
    await fs.writeFile(join(mods, 'old.jar'), original);
    for (const name of ['old.jar', 'old.disabledmod']) {
      if (name !== 'old.jar') await fs.rename(join(mods, 'old.jar'), join(mods, name));
      const result = await install({ packModLoader: 'fabric' });
      assert.deepEqual(result.installed, [pack]);
      assert.deepEqual(await fs.readdir(mods), [name]);
      assert.deepEqual(await fs.readFile(join(mods, name)), original);
    }
  });
  test(
    provider + ' leaves no new mod or partial files after a failed pack verification',
    async (t) => {
      const state = await fixture(t, provider);
      state.corrupt = true;
      await assert.rejects(state.install({ packModLoader: 'fabric' }), /hash mismatch/);
      assert.deepEqual(await fs.readdir(state.root), []);
    },
  );
}

test('required parent resource packs remain mandatory and go in resourcepacks', async (t) => {
  const { root, install, versions } = await fixture(t, 'Modrinth');
  versions.yfDziwn1.dependencies.push(required('parent'));
  versions.parent.gameVersions = ['26.3'];
  await assert.rejects(install(), /No hay versiones compatibles/);
  versions.parent.gameVersions = ['26.4'];
  await install();
  assert.deepEqual(
    (await fs.readdir(join(root, 'resourcepacks'))).sort(),
    [pack, 'parent.zip'].sort(),
  );
  assert.deepEqual(await fs.readdir(root), ['resourcepacks']);
});

test('a pinned runtime dependency cannot select an unrelated project or loader', async (t) => {
  const { install, versions, fetched } = await fixture(t, 'Modrinth');
  versions.yfDziwn1.dependencies = [required('AANobbMI', 'pack-2')];
  await assert.rejects(install({ packModLoader: 'fabric' }), /No hay versiones compatibles/);
  versions.yfDziwn1.dependencies = [required(null, 'mod-1')];
  await install({ packModLoader: 'neoforge' });
  assert.deepEqual(fetched, [pack]);
});

test('the mod opt-in is limited to resource packs and known instance loaders', () => {
  for (const extra of [
    { projectType: 'shader' },
    { destinationInstanceId: undefined },
    { packModLoader: 'minecraft' },
  ]) {
    assert.throws(
      () => normalizeModInstallRequest({ ...request, packModLoader: 'fabric', ...extra }),
      /Invalid Minecraft loader/,
    );
  }
});
