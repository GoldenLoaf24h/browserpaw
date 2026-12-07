import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { auditCwsBuild } from './pack-cws.mjs';
import { auditEdgeBuild } from './pack-edge.mjs';

const VERSION = '5.1.0';
const EDGE_DESCRIPTION =
  'Local AI agent bridge for Microsoft Edge: automate tabs, inspect pages, run read-only workflows, and control site access locally.';
const CWS_DESCRIPTION =
  'Local AI agent bridge for Chrome: automate tabs, inspect pages, run read-only workflows, and control site access locally.';

function png(size) {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(size, 16);
  buffer.writeUInt32BE(size, 20);
  return buffer;
}

function manifest(overrides = {}) {
  return {
    manifest_version: 3,
    name: 'BrowserPaw',
    version: VERSION,
    description: EDGE_DESCRIPTION,
    permissions: ['nativeMessaging', 'tabs'],
    host_permissions: ['<all_urls>'],
    content_security_policy: {
      extension_pages:
        "script-src 'self'; object-src 'self'; style-src 'self'; img-src 'self' data: blob:;",
    },
    icons: { 128: 'icon/128.png' },
    action: { default_popup: 'popup.html', default_icon: { 128: 'icon/128.png' } },
    background: { service_worker: 'background.js' },
    options_ui: { page: 'options.html' },
    web_accessible_resources: [{ resources: ['/images/cursor-chat.png'], matches: ['<all_urls>'] }],
    ...overrides,
  };
}

function buildFixture(overrides = {}, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-store-audit-'));
  const write = (rel, data) => {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  };
  write('manifest.json', JSON.stringify(manifest(overrides), null, 2));
  write('LICENSE', 'AGPL-3.0-or-later\n');
  write('NOTICE', 'BrowserPaw\n');
  write('popup.html', '<!doctype html><title>popup</title>\n');
  write('options.html', '<!doctype html><title>options</title>\n');
  write('background.js', 'self.addEventListener("install", () => undefined);\n');
  write('icon/128.png', png(128));
  write('images/cursor-chat.png', png(32));
  for (const [rel, data] of Object.entries(files)) write(rel, data);
  return root;
}

function withFixture(overrides, files, assertion) {
  const root = buildFixture(overrides, files);
  try {
    assertion(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('auditEdgeBuild accepts a compliant Microsoft Edge build', () => {
  withFixture({}, {}, (root) => {
    const audit = auditEdgeBuild(root, VERSION);
    assert.deepEqual(audit.errors, []);
    assert.equal(audit.passed, true);
    assert.equal(audit.manifest.name, 'BrowserPaw');
    assert.ok(audit.manifest.description.includes('Microsoft Edge'));
  });
});

test('auditEdgeBuild rejects key and update_url for store uploads', () => {
  withFixture({ key: 'test-key', update_url: 'https://example.com/updates.xml' }, {}, (root) => {
    const audit = auditEdgeBuild(root, VERSION);
    assert.equal(audit.passed, false);
    assert.ok(audit.errors.some((error) => error.includes('must not include "key"')));
    assert.ok(audit.errors.some((error) => error.includes('update_url')));
  });
});

test('auditEdgeBuild rejects Chrome branding in Edge metadata', () => {
  withFixture({ name: 'BrowserPaw for Chrome' }, {}, (root) => {
    const audit = auditEdgeBuild(root, VERSION);
    assert.equal(audit.passed, false);
    assert.ok(audit.errors.some((error) => error.includes('manifest.name mentions Chrome')));
  });
  withFixture({ description: CWS_DESCRIPTION }, {}, (root) => {
    const audit = auditEdgeBuild(root, VERSION);
    assert.equal(audit.passed, false);
    assert.ok(audit.errors.some((error) => error.includes('manifest.description mentions Chrome')));
    assert.ok(audit.errors.some((error) => error.includes('must name Microsoft Edge')));
  });
});

test('auditEdgeBuild rejects eval and new Function in shipped JavaScript', () => {
  withFixture(
    {},
    { 'background.js': 'eval("1"); const fn = new Function("return 1");\n' },
    (root) => {
      const audit = auditEdgeBuild(root, VERSION);
      assert.equal(audit.passed, false);
      assert.ok(audit.errors.some((error) => error.includes('no-eval')));
      assert.ok(audit.errors.some((error) => error.includes('no-new-function')));
    },
  );
});

test('auditCwsBuild keeps accepting Chrome-branded metadata', () => {
  withFixture({ description: CWS_DESCRIPTION }, {}, (root) => {
    const audit = auditCwsBuild(root, VERSION);
    assert.deepEqual(audit.errors, []);
    assert.equal(audit.passed, true);
  });
});
