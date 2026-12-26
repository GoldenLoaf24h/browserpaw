import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SEARCH_CORE_API_PROVIDERS,
  SEARCH_CORE_KEYLESS_PROVIDERS,
  SEARCH_CORE_PROVIDERS,
  XIAOHONGSHU_LOGIN_STATES,
  isSearchCoreApiProvider,
  isSearchCoreKeylessProvider,
  isSearchCoreProviderName,
  maskSecretHint,
  resolveMarketplaceSourceLabel,
  stripQrPayloadForAgent,
} from '../dist/index.mjs';

test('search core provider registry excludes external searxng and classifies providers', () => {
  assert.deepEqual(SEARCH_CORE_KEYLESS_PROVIDERS, ['bing', 'duckduckgo', 'yahoo_jp', 'seznam']);
  assert.deepEqual(SEARCH_CORE_API_PROVIDERS, ['brave', 'exa', 'tavily', 'serper']);
  assert.equal(SEARCH_CORE_PROVIDERS.includes('searxng'), false);
  assert.equal(isSearchCoreProviderName('searxng'), false);
  assert.equal(isSearchCoreKeylessProvider('bing'), true);
  assert.equal(isSearchCoreApiProvider('exa'), true);
  assert.equal(isSearchCoreApiProvider('bing'), false);
});

test('maskSecretHint never exposes raw secret values', () => {
  assert.equal(maskSecretHint('sk-live-secret-9876'), '••••9876');
  assert.equal(maskSecretHint('abc'), '••••');
});

test('stripQrPayloadForAgent removes QR image bytes and bounds from Agent views', () => {
  const userSurface = {
    handoffId: 'xhs-1',
    site: 'xiaohongshu.com',
    profileDirectory: 'Profile 2',
    profileName: 'Research',
    state: 'qr_login_available',
    qrAvailable: true,
    userActionRequired: true,
    handoffUrl: 'http://127.0.0.1:12306/manage#xhs-handoff=xhs-1',
    recoveryMessage: 'Scan the QR code in the local handoff window.',
    expiresAt: '2026-12-20T08:00:00.000Z',
    qrImageDataUrl: 'data:image/png;base64,SECRETQRDATA',
    qrBounds: { x: 10, y: 20, width: 200, height: 200 },
  };
  const agentView = stripQrPayloadForAgent(userSurface);
  const serialized = JSON.stringify(agentView);
  assert.equal(serialized.includes('SECRETQRDATA'), false);
  assert.equal(serialized.includes('qrImageDataUrl'), false);
  assert.equal(serialized.includes('qrBounds'), false);
  assert.equal(agentView.qrAvailable, true);
  assert.equal(agentView.profileDirectory, 'Profile 2');
});

test('resolveMarketplaceSourceLabel preserves provenance and never upgrades third-party to official', () => {
  assert.equal(
    resolveMarketplaceSourceLabel({
      sourceType: 'builtin',
      trustTier: 'official',
      category: 'social',
    }),
    'official',
  );
  assert.equal(
    resolveMarketplaceSourceLabel({
      sourceType: 'agent',
      category: 'social',
    }),
    'learned',
  );
  assert.equal(
    resolveMarketplaceSourceLabel({
      sourceType: 'recipe',
      installSource: 'custom',
      category: 'custom',
    }),
    'custom',
  );
  assert.equal(
    resolveMarketplaceSourceLabel({
      sourceType: 'recipe',
      trustTier: 'reviewed-third-party',
      sourceLabel: 'official',
      category: 'social',
    }),
    'reviewed-third-party',
  );
  assert.equal(
    resolveMarketplaceSourceLabel({
      sourceType: 'recipe',
      trustTier: 'imported-third-party',
      sourceLabel: 'official',
      category: 'social',
    }),
    'imported-third-party',
  );
  assert.equal(XIAOHONGSHU_LOGIN_STATES.length, 8);
});
