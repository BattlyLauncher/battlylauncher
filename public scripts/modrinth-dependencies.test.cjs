const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { resolveModBasket } = require('../dist/main/mods/mod-basket-resolver');
const { ModInstaller } = require('../dist/main/mods/mod-installer');

const request = {
  projectIds: ['zoom'],
  projectId: 'zoom',
  projectType: 'mod',
  gameVersion: '26.4',
  loader: 'fabric',
};
const universal = ['fabric', 'neoforge'];

function version(projectId, loaders, requires = []) {
  return {
    id: projectId + '-1',
    projectId,
    loaders,
    gameVersions: ['26.4'],
    dependencies: requires.map((id) => ({ projectId: id, dependencyType: 'required' })),
    files: [
      {
        filename: projectId + '.jar',
        size: projectId.length,
        sha512: createHash('sha512').update(projectId).digest('hex'),
        url: 'https://cdn.modrinth.com/' + projectId,
        primary: true,
      },
    ],
  };
}

function fixture() {
  const mods = {
    zoom: version('zoom', universal, ['fabricApi', 'config', 'kotlinFabric', 'kotlinForge']),
    fabricApi: version('fabricApi', ['fabric']),
    config: version('config', universal),
    kotlinFabric: version('kotlinFabric', ['fabric']),
    kotlinForge: version('kotlinForge', ['neoforge']),
  };
  const client = {
    project: async (id) => ({ loaders: mods[id].loaders }),
    projectVersions: async (id, game, loader) => {
      const item = mods[id];
      return item.gameVersions.includes(game) && (!loader || item.loaders.includes(loader))
        ? [item]
        : [];
    },
    version: async (id) => Object.values(mods).find((v) => v.id === id),
  };
  return { client, mods };
}

for (const loader of universal) {
  test(
    'universal JAR uses only ' + loader + ' dependencies in direct and basket installs',
    async (t) => {
      const { client, mods } = fixture();
      const options = { ...request, loader };
      const expected =
        loader === 'fabric'
          ? ['fabricApi', 'config', 'kotlinFabric', 'zoom']
          : ['config', 'kotlinForge', 'zoom'];
      const { versions, roots } = await resolveModBasket(client, options);
      assert.deepEqual(
        versions.map((v) => v.projectId),
        expected,
      );
      for (const id of expected) assert.deepEqual(roots.get(id), ['zoom']);
      const root = await fs.mkdtemp(join(tmpdir(), 'battly-universal-'));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const installer = new ModInstaller(
        client,
        root,
        async (url) => new Response(url.pathname.slice(1)),
      );
      await installer.install({ ...options, versionId: mods.zoom.id });
      assert.deepEqual(
        (await fs.readdir(join(root, 'mods'))).sort(),
        expected.map((id) => id + '.jar').sort(),
      );
      assert.equal(mods.zoom.dependencies.length, 4);
    },
  );
}

test('a missing required dependency is never skipped on ambiguous or incomplete evidence', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-missing-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const configure of [
    ({ mods }) => {
      mods.zoom.loaders = ['fabric'];
    },
    ({ mods }) => {
      mods.kotlinForge.gameVersions = ['26.3'];
    },
    ({ mods }) => {
      mods.kotlinForge.loaders = ['forge'];
    },
    ({ client }) => {
      client.project = async () => ({ loaders: universal });
    },
    ({ client }) => {
      client.project = async () => ({ loaders: [] });
    },
  ]) {
    const data = fixture();
    configure(data);
    await assert.rejects(
      resolveModBasket(data.client, request),
      (error) => error.issue?.kind === 'dependency' && error.issue.project === 'kotlinForge',
    );
    await assert.rejects(
      new ModInstaller(data.client, root, async () => assert.fail('Unexpected download')).install(
        request,
      ),
      /Required Modrinth dependency is unavailable: kotlinForge/,
    );
  }
});

test('a universal parent cannot suppress a pin, an explicit root or a network failure', async () => {
  const { client, mods } = fixture();
  await assert.rejects(
    resolveModBasket(client, { ...request, projectIds: ['zoom', 'kotlinForge'] }),
    (error) => error.issue?.kind === 'version' && error.issue.project === 'kotlinForge',
  );
  mods.zoom.dependencies[3].versionId = mods.kotlinForge.id;
  await assert.rejects(
    resolveModBasket(client, request),
    (error) => error.issue?.kind === 'version' && error.issue.project === 'kotlinForge',
  );
  mods.zoom.dependencies[3].versionId = null;
  client.project = async () => {
    throw new Error('offline');
  };
  await assert.rejects(resolveModBasket(client, request), /offline/);
});
