const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseMinecraftPresence } = require('../dist/shared/social/presence-format');
const { formatPlayVersion } = require('../dist/shared/minecraft/play-version-presentation');

test('NeoForge presence shows the Minecraft version embedded in the installed loader ID', () => {
  for (const [build, version] of [
    ['21.1.248', '1.21.1'],
    ['21.0.167-beta', '1.21'],
    ['26.3.0.116', '26.3'],
    ['26.1.2.28', '26.1.2'],
  ]) {
    assert.deepEqual(parseMinecraftPresence(`neoforge-${build}`), { loader: 'neoforge', version });
    assert.deepEqual(parseMinecraftPresence(`NeoForge ${build}`), { loader: 'neoforge', version });
    assert.equal(formatPlayVersion(`neoforge-${build}`), `NeoForge ${version} (${build})`);
  }
});

test('uses explicit Minecraft versions and leaves other status messages intact', () => {
  for (const [text, loader, version] of [
    ['NeoForge 1.21.1 (21.1.248)', 'neoforge', '1.21.1'],
    ['fabric-loader-0.18.1-26.3', 'fabric', '26.3'],
    ['Legacy Fabric 1.8.9', 'legacyfabric', '1.8.9'],
    ['quilt-loader-0.29.0-beta.1-1.21.1', 'quilt', '1.21.1'],
    ['1.20.1-forge-47.3.0', 'forge', '1.20.1'],
    ['Minecraft 1.14.4-forge-28.2.26', 'forge', '1.14.4'],
    ['Minecraft 1.12.2-forge1.12.2-14.23.5.2860', 'forge', '1.12.2'],
    ['Minecraft forge-1.20.1-47.3.0', 'forge', '1.20.1'],
    ['Minecraft 1.20.1-OptiFine_HD_U_I6', 'optifine', '1.20.1'],
    ['Minecraft fabric-loader-0.18.1-26.3', 'fabric', '26.3'],
    ['Minecraft neoforge-21.1.248', 'neoforge', '1.21.1'],
    ['Minecraft Quilt 1.21.1 (0.28.1)', 'quilt', '1.21.1'],
    ['Minecraft 26.3', 'vanilla', '26.3'],
    ['Minecraft 1.21.1 (release)', 'vanilla', '1.21.1'],
    ['1.21.11', 'vanilla', '1.21.11'],
    ['Minecraft 26.3-pre-2', 'vanilla', '26.3-pre-2'],
  ]) {
    assert.deepEqual(parseMinecraftPresence(text), { loader, version });
  }
  assert.equal(parseMinecraftPresence('Jugando en forge21.1.248.example'), null);
  assert.equal(parseMinecraftPresence('Minecraft 1.14.4-forge.example.com'), null);
  assert.equal(parseMinecraftPresence('Minecraft en mi servidor'), null);
  assert.equal(parseMinecraftPresence('En Battly'), null);
});
