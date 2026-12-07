import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isBenchmarkOrFakeIp,
  isCloudMetadataUrl,
  isPrivateOrLoopbackIp,
  isRestrictedChromeUrl,
} from '../dist/index.mjs';

test('isCloudMetadataUrl blocks IPv4, IPv6, NAT64, 6to4, and metadata hostnames', () => {
  assert.equal(isCloudMetadataUrl('http://169.254.169.254/latest/meta-data/'), true);
  assert.equal(isCloudMetadataUrl('http://[::ffff:169.254.169.254]/'), true);
  assert.equal(isCloudMetadataUrl('http://[64:ff9b::169.254.169.254]/'), true);
  assert.equal(isCloudMetadataUrl('http://[2002:a9fe:a9fe::1]/'), true);
  assert.equal(isCloudMetadataUrl('http://[fd00:ec2::254]/latest/meta-data/'), true);
  assert.equal(isCloudMetadataUrl('http://metadata.google.internal/computeMetadata/v1/'), true);
  assert.equal(isCloudMetadataUrl('https://example.com/'), false);
});

test('isPrivateOrLoopbackIp distinguishes private/loopback/link-local from public IPs', () => {
  assert.equal(isPrivateOrLoopbackIp('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('10.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('172.16.5.1'), true);
  assert.equal(isPrivateOrLoopbackIp('192.168.1.1'), true);
  assert.equal(isPrivateOrLoopbackIp('169.254.169.254'), true);
  assert.equal(isPrivateOrLoopbackIp('::1'), true);
  assert.equal(isPrivateOrLoopbackIp('fe80::1'), true);
  assert.equal(isPrivateOrLoopbackIp('fc00::1'), true);
  assert.equal(isPrivateOrLoopbackIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('93.184.216.34'), false);
  assert.equal(isPrivateOrLoopbackIp('2606:2800:220:1:248:1893:25c8:1946'), false);
});

test('isPrivateOrLoopbackIp handles RFC 2544 Fake-IP range strictly by default and optionally allows it', () => {
  assert.equal(isBenchmarkOrFakeIp('198.18.0.1'), true);
  assert.equal(isBenchmarkOrFakeIp('198.19.129.69'), true);
  assert.equal(isBenchmarkOrFakeIp('::ffff:198.19.129.69'), true);
  assert.equal(isBenchmarkOrFakeIp('93.184.216.34'), false);

  assert.equal(isPrivateOrLoopbackIp('198.19.129.69'), true);
  assert.equal(isPrivateOrLoopbackIp('198.19.129.69', { allowBenchmarkRange: true }), false);
  assert.equal(isPrivateOrLoopbackIp('::ffff:198.19.129.69', { allowBenchmarkRange: true }), false);

  // True private, loopback, link-local, and ULA ranges stay blocked even when allowBenchmarkRange is true.
  for (const blocked of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    'fe80::1',
    'fc00::1',
  ]) {
    assert.equal(isPrivateOrLoopbackIp(blocked, { allowBenchmarkRange: true }), true, blocked);
  }
});

test('isRestrictedChromeUrl blocks browser internal URLs and cloud metadata', () => {
  assert.equal(isRestrictedChromeUrl('chrome://settings'), true);
  assert.equal(isRestrictedChromeUrl('https://chromewebstore.google.com/detail/foo'), true);
  assert.equal(isRestrictedChromeUrl('http://169.254.169.254/'), true);
  assert.equal(isRestrictedChromeUrl('https://example.com/page'), false);
});
