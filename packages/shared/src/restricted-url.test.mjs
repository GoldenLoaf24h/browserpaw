import assert from 'node:assert/strict';
import test from 'node:test';

import {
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

test('isRestrictedChromeUrl blocks browser internal URLs and cloud metadata', () => {
  assert.equal(isRestrictedChromeUrl('chrome://settings'), true);
  assert.equal(isRestrictedChromeUrl('https://chromewebstore.google.com/detail/foo'), true);
  assert.equal(isRestrictedChromeUrl('http://169.254.169.254/'), true);
  assert.equal(isRestrictedChromeUrl('https://example.com/page'), false);
});
