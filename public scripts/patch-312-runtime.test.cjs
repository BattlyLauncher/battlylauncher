'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runtimeId } = require('./build-patches.cjs');
const pkg = require('../package.json');

test(
  '3.1.2 patches preserve the original installer fingerprint and reject other packaging changes',
  {
    skip: pkg.version !== '3.1.2' || pkg.battlyUpdate.type !== 'patch',
  },
  () => {
    // Produced by the unmodified v3.1.2 builder with the same synthetic feed and empty key.
    assert.equal(
      runtimeId(pkg, '', 'github:fixture/fixture'),
      'ea5f0eb24db52ee3eb53b6e40257d78de0b345a76e8f05d3048f1d79ca1a1c73',
    );
    const altered = structuredClone(pkg);
    altered.build.linux.extraResources.push({ from: 'extra' });
    assert.throws(() => runtimeId(altered, '', 'github:fixture/fixture'), /installer mismatch/);
  },
);
