import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_PHASES,
  CLI_CLIENT_CAPABILITIES,
  CLI_HOST_CAPABILITIES,
  CLI_HOST_PROTOCOL_RANGE,
  EXTENSION_NATIVE_CAPABILITIES,
  GATEWAY_PERMISSION_SCOPES,
  HOST_CLI_CAPABILITIES,
  HOST_NATIVE_CAPABILITIES,
  LEGACY_EXTENSION_NATIVE_CAPABILITIES,
  LEGACY_HOST_CLI_CAPABILITIES,
  LEGACY_HOST_NATIVE_CAPABILITIES,
  NATIVE_CAPABILITIES,
  NATIVE_PROTOCOL_RANGE,
  SWARM_CURSOR_COLORS,
  formatProtocolRangeHeader,
  hasCapability,
  isAgentPhase,
  isCompatibleLegacyHostVersion,
  isSwarmCursorColor,
  isValidCapabilityName,
  negotiateProtocol,
  parseCapabilities,
  parseProtocolRange,
  parseProtocolRangeHeader,
  requireCapability,
  resolveSwarmCursorColor,
  summarizeNegotiation,
} from '../dist/index.mjs';

test('validates versioned capability names and protocol ranges', () => {
  assert.equal(isValidCapabilityName('core.tools.v1'), true);
  assert.equal(isValidCapabilityName('observe.text_diff.v1'), true);
  assert.equal(isValidCapabilityName('cli.host-rollback.v2'), true);
  assert.equal(isValidCapabilityName('core.tools'), false);
  assert.equal(isValidCapabilityName('core.tools.v0'), false);
  assert.equal(isValidCapabilityName('UPPER.v1'), false);
  assert.equal(isValidCapabilityName(''), false);

  assert.deepEqual(parseProtocolRange({ min: 1, max: 2 }), {
    ok: true,
    range: { min: 1, max: 2 },
  });
  assert.equal(parseProtocolRange({ min: 2, max: 1 }).ok, false);
  assert.equal(parseProtocolRange({ min: 0, max: 1 }).ok, false);
  assert.equal(parseProtocolRange({ min: 1.5, max: 2 }).ok, false);
  assert.equal(parseProtocolRange('1-2').ok, false);

  assert.deepEqual(parseProtocolRangeHeader('1-2'), { ok: true, range: { min: 1, max: 2 } });
  assert.deepEqual(parseProtocolRangeHeader('1'), { ok: true, range: { min: 1, max: 1 } });
  assert.equal(formatProtocolRangeHeader({ min: 1, max: 2 }), '1-2');
  assert.equal(parseProtocolRangeHeader('3-1').ok, false);
  assert.equal(parseProtocolRangeHeader('v1').ok, false);

  assert.deepEqual(parseCapabilities(['b.v1', 'a.v1', 'a.v1']), {
    ok: true,
    capabilities: ['a.v1', 'b.v1'],
  });
  assert.equal(parseCapabilities(['bad cap']).ok, false);
  assert.equal(parseCapabilities('not-an-array').ok, false);
});

test('recognizes legacy native messaging payloads without negotiation fields', () => {
  const legacyStartPayload = { port: 53580 };
  const hostResult = negotiateProtocol({
    channel: 'native',
    localRange: NATIVE_PROTOCOL_RANGE,
    localCapabilities: HOST_NATIVE_CAPABILITIES,
    peerPayload: legacyStartPayload,
    legacyPeerCapabilities: LEGACY_EXTENSION_NATIVE_CAPABILITIES,
  });
  assert.equal(hostResult.ok, true);
  assert.equal(hostResult.mode, 'legacy');
  assert.equal(hostResult.negotiatedProtocol, 1);
  assert.equal(hasCapability(hostResult, NATIVE_CAPABILITIES.CORE_TOOLS_V1), true);
  assert.equal(hasCapability(hostResult, NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1), true);
  assert.ok(hostResult.degradedReasons.includes('legacy_peer_without_negotiation'));

  const legacyServerStarted = { port: 53580, instanceId: 'inst-1', token: 'redacted' };
  const extResult = negotiateProtocol({
    channel: 'native',
    localRange: NATIVE_PROTOCOL_RANGE,
    localCapabilities: EXTENSION_NATIVE_CAPABILITIES,
    peerPayload: legacyServerStarted,
    legacyPeerCapabilities: LEGACY_HOST_NATIVE_CAPABILITIES,
  });
  assert.equal(extResult.ok, true);
  assert.equal(extResult.mode, 'legacy');
  assert.equal(extResult.negotiatedProtocol, 1);
  assert.equal(hasCapability(extResult, NATIVE_CAPABILITIES.CORE_TOOLS_V1), true);
  assert.equal(hasCapability(extResult, NATIVE_CAPABILITIES.CHUNKING_V1), true);
  assert.ok(extResult.missingCapabilities.includes(NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1));
});

test('negotiates explicit protocol ranges and computes capability intersection', () => {
  const result = negotiateProtocol({
    channel: 'native',
    localRange: { min: 1, max: 3 },
    localCapabilities: [
      NATIVE_CAPABILITIES.CORE_TOOLS_V1,
      NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1,
      NATIVE_CAPABILITIES.OBSERVE_COMPACT_DELTA_V1,
    ],
    peerPayload: {
      port: 12307,
      protocolRange: { min: 1, max: 2 },
      capabilities: [NATIVE_CAPABILITIES.CORE_TOOLS_V1, NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1],
    },
    legacyPeerCapabilities: LEGACY_EXTENSION_NATIVE_CAPABILITIES,
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'negotiated');
  assert.equal(result.negotiatedProtocol, 2);
  assert.deepEqual(result.capabilities, [
    NATIVE_CAPABILITIES.CORE_TOOLS_V1,
    NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1,
  ]);
  assert.deepEqual(result.missingCapabilities, [NATIVE_CAPABILITIES.OBSERVE_COMPACT_DELTA_V1]);
  assert.deepEqual(result.degradedReasons, [
    `missing_capability:${NATIVE_CAPABILITIES.OBSERVE_COMPACT_DELTA_V1}`,
  ]);

  const check = requireCapability(
    result,
    NATIVE_CAPABILITIES.OBSERVE_COMPACT_DELTA_V1,
    'Compact observe delta',
  );
  assert.equal(check.ok, false);
  assert.equal(check.code, 'capability_unsupported');
  assert.ok(check.hint);
});

test('rejects non-overlapping protocol ranges and never disguises them as legacy', () => {
  const result = negotiateProtocol({
    channel: 'native',
    localRange: NATIVE_PROTOCOL_RANGE,
    localCapabilities: HOST_NATIVE_CAPABILITIES,
    peerPayload: {
      port: 12307,
      protocolRange: { min: 2, max: 3 },
      capabilities: [...EXTENSION_NATIVE_CAPABILITIES],
    },
    legacyPeerCapabilities: LEGACY_EXTENSION_NATIVE_CAPABILITIES,
  });
  assert.equal(result.ok, false);
  assert.equal(result.mode, 'rejected');
  assert.equal(result.errorCode, 'protocol_incompatible');
  assert.match(result.errorMessage ?? '', /No common native protocol version/);
  assert.ok(result.hint);

  const cliHostMismatch = negotiateProtocol({
    channel: 'cli_host',
    localRange: CLI_HOST_PROTOCOL_RANGE,
    localCapabilities: CLI_CLIENT_CAPABILITIES,
    peerPayload: { protocol: 2 },
    legacyPeerCapabilities: LEGACY_HOST_CLI_CAPABILITIES,
  });
  assert.equal(cliHostMismatch.ok, false);
  assert.equal(cliHostMismatch.mode, 'rejected');
  assert.equal(cliHostMismatch.errorCode, 'protocol_incompatible');
});

test('rejects malformed protocol metadata without falling back to legacy', () => {
  const malformedCases = [
    { protocolRange: { min: 3, max: 1 } },
    { protocolRange: '1-1' },
    { protocol: '1' },
    { protocol: 0 },
    { protocol: 2, protocolRange: { min: 1, max: 1 } },
    { capabilities: [...EXTENSION_NATIVE_CAPABILITIES] },
    { protocolRange: { min: 1, max: 1 }, capabilities: ['NotValidCap'] },
    { negotiation: 'bad' },
    { negotiation: { ok: 'yes' } },
  ];
  for (const payload of malformedCases) {
    const result = negotiateProtocol({
      channel: 'native',
      localRange: NATIVE_PROTOCOL_RANGE,
      localCapabilities: HOST_NATIVE_CAPABILITIES,
      peerPayload: payload,
      legacyPeerCapabilities: LEGACY_EXTENSION_NATIVE_CAPABILITIES,
    });
    assert.equal(result.ok, false, `Expected failure for ${JSON.stringify(payload)}`);
    assert.equal(result.mode, 'rejected');
    assert.equal(result.errorCode, 'protocol_invalid');
    assert.ok(result.hint);
  }
});

test('propagates peer rejection summary and summarizes without secrets', () => {
  const result = negotiateProtocol({
    channel: 'native',
    localRange: NATIVE_PROTOCOL_RANGE,
    localCapabilities: EXTENSION_NATIVE_CAPABILITIES,
    peerPayload: {
      port: 12307,
      instanceId: 'inst-1',
      token: 'secret-should-not-leak',
      protocolRange: { min: 1, max: 1 },
      capabilities: [...HOST_NATIVE_CAPABILITIES],
      negotiation: {
        ok: false,
        errorCode: 'protocol_incompatible',
        errorMessage: 'Peer rejected incompatible protocol',
        hint: 'Update host',
      },
    },
    legacyPeerCapabilities: LEGACY_HOST_NATIVE_CAPABILITIES,
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'protocol_incompatible');
  const summary = summarizeNegotiation(result);
  assert.equal(JSON.stringify(summary).includes('secret-should-not-leak'), false);
});

test('negotiates legacy and explicit CLI-Host protocol payloads separately from native', () => {
  const legacyHost = negotiateProtocol({
    channel: 'cli_host',
    localRange: CLI_HOST_PROTOCOL_RANGE,
    localCapabilities: CLI_CLIENT_CAPABILITIES,
    peerPayload: { protocol: 1, version: '5.2.0' },
    legacyPeerCapabilities: LEGACY_HOST_CLI_CAPABILITIES,
  });
  assert.equal(legacyHost.ok, true);
  assert.equal(legacyHost.mode, 'legacy');
  assert.equal(legacyHost.negotiatedProtocol, 1);
  assert.equal(hasCapability(legacyHost, CLI_HOST_CAPABILITIES.RUN_V1), true);
  assert.equal(hasCapability(legacyHost, CLI_HOST_CAPABILITIES.UNIFIED_ROUTE_SUMMARY_V1), false);
  assert.equal(hasCapability(legacyHost, CLI_HOST_CAPABILITIES.HOST_STAGED_UPDATE_V1), false);

  const modernHost = negotiateProtocol({
    channel: 'cli_host',
    localRange: CLI_HOST_PROTOCOL_RANGE,
    localCapabilities: CLI_CLIENT_CAPABILITIES,
    peerPayload: {
      protocol: 1,
      protocolRange: CLI_HOST_PROTOCOL_RANGE,
      capabilities: [...HOST_CLI_CAPABILITIES],
    },
    legacyPeerCapabilities: LEGACY_HOST_CLI_CAPABILITIES,
  });
  assert.equal(modernHost.ok, true);
  assert.equal(modernHost.mode, 'negotiated');
  assert.equal(hasCapability(modernHost, CLI_HOST_CAPABILITIES.UNIFIED_ROUTE_SUMMARY_V1), true);
  assert.equal(hasCapability(modernHost, CLI_HOST_CAPABILITIES.HOST_STAGED_UPDATE_V1), true);
  assert.equal(hasCapability(modernHost, CLI_HOST_CAPABILITIES.TASK_RESEARCH_V1), true);
  assert.deepEqual(modernHost.degradedReasons, []);

  assert.equal(isCompatibleLegacyHostVersion('5.2.0', '5.2.0'), true);
  assert.equal(isCompatibleLegacyHostVersion('5.2.0', '5.3.0'), true);
  assert.equal(isCompatibleLegacyHostVersion('5.0.1', '5.2.0'), false);
  assert.equal(isCompatibleLegacyHostVersion('4.9.0', '5.2.0'), false);
  assert.equal(isCompatibleLegacyHostVersion('6.0.0', '5.2.0'), false);
});

test('freezes long-term extension, swarm cursor, gateway, and MCP contracts with legacy degradation', () => {
  for (const cap of [
    NATIVE_CAPABILITIES.AGENT_SWARM_V1,
    NATIVE_CAPABILITIES.VISUAL_FALLBACK_V1,
    NATIVE_CAPABILITIES.OVERVIEW_CANVAS_V1,
    CLI_HOST_CAPABILITIES.GATEWAY_CLIENTS_V1,
    CLI_HOST_CAPABILITIES.MCP_HOST_V1,
    CLI_HOST_CAPABILITIES.CROSS_SITE_WORKFLOW_V1,
  ]) {
    assert.equal(isValidCapabilityName(cap), true);
  }

  const modernNative = negotiateProtocol({
    channel: 'native',
    localRange: NATIVE_PROTOCOL_RANGE,
    localCapabilities: HOST_NATIVE_CAPABILITIES,
    peerPayload: {
      protocolRange: NATIVE_PROTOCOL_RANGE,
      capabilities: [...EXTENSION_NATIVE_CAPABILITIES],
    },
    legacyPeerCapabilities: LEGACY_EXTENSION_NATIVE_CAPABILITIES,
  });
  assert.equal(modernNative.ok, true);
  assert.equal(hasCapability(modernNative, NATIVE_CAPABILITIES.AGENT_SWARM_V1), true);
  assert.equal(hasCapability(modernNative, NATIVE_CAPABILITIES.VISUAL_FALLBACK_V1), true);
  assert.equal(hasCapability(modernNative, NATIVE_CAPABILITIES.OVERVIEW_CANVAS_V1), true);

  const olderExtension = negotiateProtocol({
    channel: 'native',
    localRange: NATIVE_PROTOCOL_RANGE,
    localCapabilities: HOST_NATIVE_CAPABILITIES,
    peerPayload: {
      protocolRange: NATIVE_PROTOCOL_RANGE,
      capabilities: [...LEGACY_EXTENSION_NATIVE_CAPABILITIES],
    },
    legacyPeerCapabilities: LEGACY_EXTENSION_NATIVE_CAPABILITIES,
  });
  assert.equal(olderExtension.ok, true);
  assert.equal(hasCapability(olderExtension, NATIVE_CAPABILITIES.AGENT_SWARM_V1), false);
  assert.equal(hasCapability(olderExtension, NATIVE_CAPABILITIES.OVERVIEW_CANVAS_V1), false);

  assert.equal(SWARM_CURSOR_COLORS.length, 12);
  assert.equal(new Set(SWARM_CURSOR_COLORS).size, 12);
  assert.deepEqual(
    [...SWARM_CURSOR_COLORS],
    [
      '#F24E1E',
      '#A259FF',
      '#1ABCFE',
      '#0ACF83',
      '#FF7262',
      '#FFC700',
      '#9747FF',
      '#E8467C',
      '#14AE5C',
      '#0D99FF',
      '#FF8A00',
      '#00B5CE',
    ],
  );
  assert.equal(resolveSwarmCursorColor('default'), '#F24E1E');
  assert.equal(resolveSwarmCursorColor('codex-a'), resolveSwarmCursorColor('codex-a'));
  assert.equal(isSwarmCursorColor('#a259ff'), true);
  assert.equal(isSwarmCursorColor('#123456'), false);

  assert.equal(isAgentPhase('question'), true);
  assert.equal(isAgentPhase('retrying'), true);
  assert.equal(isAgentPhase('unknown_phase'), false);
  assert.ok(AGENT_PHASES.includes('question'));
  assert.ok(AGENT_PHASES.includes('retrying'));
  assert.equal(GATEWAY_PERMISSION_SCOPES.includes('mcp'), true);
  assert.equal(GATEWAY_PERMISSION_SCOPES.includes('workflows'), true);
});
