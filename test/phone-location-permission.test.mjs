import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdbLocationPermissionHost } from '../src/phone/adb-location-permission.mjs';

function fixture() {
  const calls = [];
  return {
    calls,
    runAdb: async args => {
      calls.push(args);
      if (args[0] === 'shell' && args[1] === 'pm' && args[2] === 'path') return { stdout: 'package:/data/app/base.apk\n' };
      if (args[0] === 'shell' && args[1] === 'dumpsys') return {
        stdout: [
          'android.permission.ACCESS_FINE_LOCATION: granted=true',
          'android.permission.ACCESS_COARSE_LOCATION: granted=true',
        ].join('\n'),
      };
      if (args[0] === 'shell' && args[1] === 'appops') return {
        stdout: 'FINE_LOCATION: foreground\nCOARSE_LOCATION: foreground\n',
      };
      return { stdout: '' };
    },
  };
}

test('location permission host reports current system and AppOps state without mutation', async () => {
  const fixtureData = fixture();
  const host = createAdbLocationPermissionHost({ deviceId: 'phone-1', runAdb: fixtureData.runAdb });
  const result = await host.prepare({ packages: ['com.example.hotel'] });
  assert.equal(result.grantRequested, false);
  assert.equal(result.packages[0].system['android.permission.ACCESS_FINE_LOCATION'], true);
  assert.equal(result.packages[0].appOps['android.permission.ACCESS_FINE_LOCATION'], 'foreground');
  assert.equal(fixtureData.calls.length, 3);
});

test('location permission host grants both location permissions and foreground AppOps', async () => {
  const fixtureData = fixture();
  const host = createAdbLocationPermissionHost({ deviceId: 'phone-1', runAdb: fixtureData.runAdb });
  const result = await host.prepare({ packages: ['com.example.hotel'], grant: true });
  assert.equal(result.grantRequested, true);
  assert.deepEqual(fixtureData.calls.slice(0, 4), [
    ['shell', 'pm', 'grant', 'com.example.hotel', 'android.permission.ACCESS_FINE_LOCATION'],
    ['shell', 'pm', 'grant', 'com.example.hotel', 'android.permission.ACCESS_COARSE_LOCATION'],
    ['shell', 'appops', 'set', 'com.example.hotel', 'android:fine_location', 'foreground'],
    ['shell', 'appops', 'set', 'com.example.hotel', 'android:coarse_location', 'foreground'],
  ]);
});

test('location permission host rejects an empty or invalid package list', async () => {
  const host = createAdbLocationPermissionHost({ deviceId: 'phone-1', runAdb: fixture().runAdb });
  await assert.rejects(host.prepare({ packages: [] }), /At least one/);
  await assert.rejects(host.prepare({ packages: ['bad package'] }), /package name is invalid/);
});
