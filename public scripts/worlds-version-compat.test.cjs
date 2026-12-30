const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  findWorldsPlayVersion,
  matchesWorldsVersion,
  parseWorldsVersion,
  runningWorldsVersionMatches,
  worldsPlayRequest,
  worldsVersionId,
} = require('../dist/shared/social/worlds-version');

test('overlay previews and direct joins use the same running game, room and loader rules', () => {
  const game = 'fabric-loader-0.18.6-1.21.11';
  assert.equal(runningWorldsVersionMatches(game, '1.21.11'), true);
  assert.equal(runningWorldsVersionMatches(game, '1.21.10'), false);
  assert.equal(runningWorldsVersionMatches('battly-client-26.4', '26.4'), true);
  assert.equal(runningWorldsVersionMatches('1.21.11', game), false);
  assert.equal(runningWorldsVersionMatches(game, game), true);
  assert.equal(runningWorldsVersionMatches(game, 'fabric-loader-0.18.7-1.21.11'), false);
  assert.equal(runningWorldsVersionMatches('custom!', 'custom!'), false);
});

test('PC and Mobile resolve the same NeoForge release, including older PC room IDs', () => {
  for (const [version, build] of [
    ['1.21', '21.0.167-beta'],
    ['1.21.1', '21.1.248'],
    ['26.3', '26.3.0.116'],
    ['26.1.2', '26.1.2.28'],
    ['26.1.2', '26.1.2-15-beta'],
  ]) {
    const mobile = 'neoforge-' + build;
    const old = version + '-neoforge-' + build;
    const target = parseWorldsVersion(mobile);
    assert.equal(target.version, version);
    assert.equal(target.loader, 'neoforge');
    assert.equal(target.loaderVersion, build);
    assert.deepEqual(parseWorldsVersion(old), target);
    for (const value of [mobile, old, target.label]) {
      assert.equal(worldsVersionId(value), mobile);
    }
    const instance = { version, loader: 'neoforge', loaderVersion: build };
    assert.ok(matchesWorldsVersion(instance, target));
    assert.ok(!matchesWorldsVersion({ ...instance, loaderVersion: 'latest' }, target));
    const installed = { ...instance, id: old };
    assert.equal(findWorldsPlayVersion(mobile, [installed]), installed);
    const request = worldsPlayRequest(mobile, [], '127.0.0.1:25565');
    assert.equal(request.version, version);
    assert.equal(request.loaderVersion, build);
  }
  assert.equal(worldsVersionId('1.21.0-neoforge-21.0.167-beta'), 'neoforge-21.0.167-beta');
});

test('unknown NeoForge coordinates cannot silently select a different Minecraft version', () => {
  for (const id of [
    'neoforge-26.1.2',
    'neoforge-21.1.custom',
    'neoforge-..',
    'neoforge-21.1.2.3',
  ]) {
    assert.equal(parseWorldsVersion(id), null);
    assert.throws(() => worldsPlayRequest(id, [], '127.0.0.1:25565'));
  }
  assert.equal(worldsVersionId('NeoForge 1.21.1'), '1.21.1-neoforge');
  assert.equal(worldsVersionId('neoforge-1.21.1'), '1.21.1-neoforge');
  assert.equal(worldsVersionId('1.21.1-neoforge-21.2.123'), '1.21.1-neoforge-21.2.123');
  assert.equal(worldsVersionId('CustomPack'), 'CustomPack');
});

test('Forge, Fabric, Quilt and Ornithe keep exact room coordinates across platforms', () => {
  for (const [label, id, loader, version, loaderVersion] of [
    ['Forge 1.20.1 (47.4.29)', '1.20.1-forge-47.4.29', 'forge', '1.20.1', '1.20.1-47.4.29'],
    ['forge-1.20.1-47.4.29', '1.20.1-forge-47.4.29', 'forge', '1.20.1', '1.20.1-47.4.29'],
    [
      '1.7.10-Forge10.13.4.1614-1.7.10',
      '1.7.10-forge-10.13.4.1614-1.7.10',
      'forge',
      '1.7.10',
      '1.7.10-10.13.4.1614-1.7.10',
    ],
    [
      'Fabric 26.4-rc-2 (0.20.1)',
      'fabric-loader-0.20.1-26.4-rc-2',
      'fabric',
      '26.4-rc-2',
      '0.20.1',
    ],
    [
      'Quilt 1.20.4 (0.27.1-beta.1)',
      'quilt-loader-0.27.1-beta.1-1.20.4',
      'quilt',
      '1.20.4',
      '0.27.1-beta.1',
    ],
    ['Ornithe 1.7.10 (0.16.0)', 'ornithe-loader-0.16.0-1.7.10', 'ornithe', '1.7.10', '0.16.0'],
  ]) {
    assert.equal(worldsVersionId(label), id);
    assert.equal(worldsVersionId(id), id);
    const target = parseWorldsVersion(id);
    assert.equal(target.loader, loader);
    assert.equal(target.version, version);
    assert.equal(target.loaderVersion, loaderVersion);
    assert.ok(matchesWorldsVersion({ version, loader, loaderVersion }, target));
    assert.ok(!matchesWorldsVersion({ version, loader: 'vanilla' }, target));
  }
});
