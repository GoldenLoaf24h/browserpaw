import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseCommand, type CallToolResult, type CrossSiteWorkflowView } from 'chrome-mcp-shared';
import { profileHome } from './canvas-state';
import { dispatchWorkflow } from './commands-workflow';
import * as webfetch from './webfetch';
import { WebfetchError } from './webfetch/fetch';
import { savedRecipeFilePath, skillsDirectory } from './learned-recipes';
import { workflowsFilePath } from './workflow-store';
import { workflowFingerprint } from './workflow-definitions';
import { createGatewayClientRecord } from './gateway-clients';
import { checkGatewayPluginDomainAccess } from './server/gateway-auth';

const skill = {
  id: 'reader',
  name: 'Reader',
  domains: ['docs.example.org'],
  source: { type: 'agent' },
  inputSchema: { type: 'object' },
};
const definition = {
  id: 'summary',
  name: 'Research',
  steps: [
    { id: 'lookup', kind: 'skill', action: 'plugin', site: skill.domains[0], pluginId: skill.id },
    { id: 'combine', action: 'merge', dependsOn: ['lookup'] },
  ],
};
const documents = [{ title: 'Documentation', url: 'https://docs.example.org/guide' }];
function toolReply(output: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ output }) }] };
}
const dispatch = jest.fn(async (): Promise<CallToolResult> => toolReply({ documents }));
let homeDir: string;
const context = { homeDir: '', currentProfile: () => 'research', dispatch };
const signal = new AbortController().signal;
const call = async (args: string[], input?: unknown) => {
  const data = await dispatchWorkflow(parseCommand(['workflow', ...args]), signal, input, context);
  return data.structuredContent as {
    workflow: CrossSiteWorkflowView;
    executedSteps: string[];
    duplicateLocked: boolean;
  };
};
function install() {
  const dir = skillsDirectory(homeDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'reader.json'),
    JSON.stringify({
      id: skill.id,
      activeVersion: 1,
      versions: [
        { version: 1, status: 'active', verifiedAt: new Date().toISOString(), definition: skill },
      ],
    }),
  );
}
function file() {
  return workflowsFilePath(profileHome(homeDir, 'research'));
}
beforeEach(() => {
  dispatch.mockClear();
  homeDir = mkdtempSync(join(tmpdir(), 'bp-wf-cli-'));
  context.homeDir = homeDir;
});
afterEach(() => rmSync(homeDir, { recursive: true, force: true }));

it('parses text-only plugin replies, deduplicates documents, and verifies saved steps by value', async () => {
  install();
  await call(['save', '-'], definition);
  dispatch.mockResolvedValueOnce(
    toolReply({
      documents: [...documents, ...documents],
      sources: [{ url: 'https://docs.example.org/' }],
    }),
  );
  const first = await call(['run', 'summary']);
  expect(first.workflow).toMatchObject({ status: 'completed', collectedCount: 1 });
  expect(first.workflow.steps[0].evidenceItems?.[0]).toMatchObject(documents[0]);
  expect(workflowFingerprint({ a: 1, b: [2, 3] })).toBe(workflowFingerprint({ b: [2, 3], a: 1 }));
  expect((await call(['resume', 'summary'])).executedSteps).toEqual([]);
  const damaged = JSON.parse(readFileSync(file(), 'utf8'));
  damaged.workflows[0].steps[0].evidenceItems[0].title = 'Modified';
  writeFileSync(file(), JSON.stringify(damaged));
  const blocked = await call(['resume', 'summary']);
  expect(blocked.workflow.steps[0]).toMatchObject({
    executionState: 'needs_agent_judgment',
    errorCode: 'evidence_changed',
  });
  expect(blocked.workflow.steps[1].executionState).toBe('blocked_by_dependency');
  expect(blocked.workflow.collectedCount).toBe(0);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('binds a missing version only after explicit approval, and never charges implicitly', async () => {
  await call(['save', '-'], definition);
  expect((await call(['run', 'summary'])).workflow.steps[0].errorCode).toBe('plugin_disabled');
  install();
  expect((await call(['resume', 'summary'])).executedSteps).toEqual([]);
  expect((await call(['resume', 'summary', '--approve-changes'])).workflow.status).toBe(
    'completed',
  );
  await call(['save', '-'], {
    ...definition,
    steps: [{ ...definition.steps[0], billingRequired: true }],
  });
  await expect(call(['run', 'summary', '--new-run'])).rejects.toMatchObject({
    code: 'billing_authorization_required',
  });
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('preserves a fetch failure code without replaying a verified reader or exposing the error', async () => {
  install();
  const fetch = jest
    .spyOn(webfetch, 'runWebfetch')
    .mockRejectedValueOnce(new WebfetchError('private upstream details', 'TIMEOUT'))
    .mockResolvedValueOnce({
      ok: true,
      content: 'Article',
      url: documents[0].url,
      finalUrl: documents[0].url,
    } as webfetch.WebfetchResult);
  try {
    await call(['save', '-'], {
      ...definition,
      steps: [
        definition.steps[0],
        {
          id: 'fetch',
          action: 'webfetch',
          site: skill.domains[0],
          dependsOn: ['lookup'],
          args: { url: { output: 'lookup', field: 'url' } },
        },
      ],
    });
    const initial = await call(['run', 'summary']);
    expect(initial.workflow.steps[1]).toMatchObject({
      executionState: 'failed',
      errorCode: 'fetch_timeout',
    });
    expect(JSON.stringify(initial)).not.toContain('private upstream details');
    expect((await call(['resume', 'summary'])).executedSteps).toEqual(['fetch']);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
});

it.each([
  ['login_required', 'waiting_user'],
  ['upstream_failed', 'unknown_outcome'],
])('stops on a nested %s payload without treating its links as results', async (code, status) => {
  install();
  await call(['save', '-'], definition);
  dispatch.mockResolvedValueOnce(toolReply({ documents, code, ok: false }));
  const initial = await call(['run', 'summary']);
  expect(initial.workflow.steps[0].executionState).toBe(status);
  expect(initial.workflow.collectedCount).toBe(0);
  await call(['resume', 'summary', '--approve-changes']);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('does not replace unreadable checkpoint storage with an empty run', async () => {
  install();
  await call(['save', '-'], definition);
  writeFileSync(file(), '{');
  await expect(call(['run', 'summary'])).rejects.toThrow();
  expect(readFileSync(file(), 'utf8')).toBe('{');
  expect(dispatch).not.toHaveBeenCalled();
});

it('uses the exact capability kind for gateway checks, including interaction rights', () => {
  install();
  const client = createGatewayClientRecord(
    homeDir,
    { name: 'Researcher', scopes: ['plugins'], allowedDomains: skill.domains },
    12000,
    true,
  ).client;
  const recipeFile = savedRecipeFilePath(skill.id, homeDir);
  mkdirSync(dirname(recipeFile), { recursive: true });
  const recipe = {
    id: skill.id,
    domains: ['outside.example.org'],
    steps: [['open', 'https://outside.example.org']],
  };
  writeFileSync(recipeFile, JSON.stringify(recipe));
  expect(checkGatewayPluginDomainAccess(client, homeDir, skill.id, 'skill').ok).toBe(true);
  expect(checkGatewayPluginDomainAccess(client, homeDir, skill.id, 'recipe').ok).toBe(false);
  expect(checkGatewayPluginDomainAccess(client, homeDir, skill.id, null).ok).toBe(false);
  writeFileSync(
    recipeFile,
    JSON.stringify({
      ...recipe,
      domains: skill.domains,
      steps: [
        ['open', documents[0].url],
        ['click', '--text', 'Submit'],
      ],
    }),
  );
  expect(checkGatewayPluginDomainAccess(client, homeDir, skill.id, 'recipe').ok).toBe(false);
  expect(checkGatewayPluginDomainAccess(client, homeDir, skill.id, 'recipe', false).ok).toBe(true);
});
