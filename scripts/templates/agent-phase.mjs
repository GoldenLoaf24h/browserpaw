import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const maxInputBytes = 128 * 1024;
const readTools = new Set(['observe', 'find', 'text', 'screenshot', 'wait', 'pdf']);
const actionTools = new Set([
  'open',
  'nav',
  'click',
  'fill',
  'select',
  'dismiss',
  'batch',
  'press',
  'hover',
  'drag',
  'scroll',
  'upload',
  'dialog',
  'download',
  'ask-human',
  'recipe run',
]);
const phases = new Set([
  'reading',
  'acting',
  'waiting',
  'thinking',
  'question',
  'retrying',
  'done',
  'error',
]);
const validHandoffs = new Set(['login', 'verify', 'choose', 'confirm']);

function validAgentId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9._:@-]{1,64}$/.test(value);
}

function resolveDisplayAgent(event) {
  if (validAgentId(event?.agent_id)) return event.agent_id;
  if (typeof event?.session_id === 'string' && event.session_id.trim()) {
    const session = event.session_id;
    const prefix =
      process.env.CODEX_THREAD_ID && session === process.env.CODEX_THREAD_ID
        ? 'codex'
        : process.env.DSH_SESSION_ID && session === process.env.DSH_SESSION_ID
          ? 'dsh'
          : process.env.HERMES_SESSION_ID && session === process.env.HERMES_SESSION_ID
            ? 'hermes'
            : process.env.CLAUDECODE
              ? 'claude'
              : process.env.CODEX_THREAD_ID
                ? 'codex'
                : 'session';
    return prefix + '-' + createHash('sha256').update(session).digest('hex').slice(0, 16);
  }
  const explicit = process.env.BROWSERPAW_AGENT_ID;
  if (validAgentId(explicit)) return explicit;
  for (const [client, session] of [
    ['hermes', process.env.HERMES_SESSION_ID],
    ['dsh', process.env.DSH_SESSION_ID],
    ['codex', process.env.CODEX_THREAD_ID],
  ]) {
    if (session)
      return client + '-' + createHash('sha256').update(session).digest('hex').slice(0, 16);
  }
}

function validRole(value) {
  return value === 'primary' || value === 'secondary';
}

function validHandoff(value) {
  return typeof value === 'string' && validHandoffs.has(value);
}

function validRetryKey(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,64}$/.test(value);
}

function validTarget(flag, value) {
  if (typeof value !== 'string') return false;
  if (flag === '--tab') return /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647;
  return flag === '--task' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export function phaseTarget(command, bundledCliPath) {
  if (
    typeof command !== 'string' ||
    !command ||
    command.length > 8192 ||
    /[\p{Cc}\p{Zl}\p{Zp};&|<>$%!\x60^]/u.test(command.replaceAll('\t', ' '))
  )
    return;
  const tokens = [];
  const lexer = /[ \t]*("[^"]*"|'[^']*'|[^\s"']+)(?=\s|$)/y;
  const input = command.trim();
  while (lexer.lastIndex < input.length) {
    const match = lexer.exec(input);
    if (!match || tokens.length >= 128) return;
    tokens.push(match[1]);
  }
  let offset = 1;
  if (!/^browserpaw(?:\.cmd|\.ps1|\.exe)?$/i.test(tokens[0])) {
    if (
      !bundledCliPath ||
      tokens[0] !== 'node' ||
      (tokens[1] !== '"' + bundledCliPath + '"' && tokens[1] !== bundledCliPath)
    )
      return;
    offset++;
  }
  if (tokens[offset] === '--json') offset++;
  const verb =
    tokens[offset] === 'recipe' && tokens[offset + 1] === 'run' ? 'recipe run' : tokens[offset];
  if (!readTools.has(verb) && !actionTools.has(verb)) return;
  let target;
  for (let index = offset + 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '--' || /\\$/.test(token)) return;
    if (!/^--(?:task|tab)(?:=|$)/.test(token)) continue;
    const value = tokens[index + 1];
    if (target || !validTarget(token, value)) return;
    target = {
      flag: token,
      value,
      phase: readTools.has(verb) ? 'reading' : verb === 'ask-human' ? 'waiting' : 'acting',
    };
    index++;
  }
  return target;
}

export function phaseFromEvent(event) {
  const resolvedAgent = resolveDisplayAgent(event);
  const agent = validAgentId(resolvedAgent) ? { agentId: resolvedAgent } : {};
  if (event?.hook_event_name === 'SessionEnd' || event?.hook_event_name === 'Stop') {
    if (!agent.agentId || agent.agentId === 'primary' || agent.agentId === 'default') return;
    return { phase: 'done', scope: 'agent', agentId: agent.agentId };
  }
  if (event?.tool_name !== 'Bash') return;
  const target = phaseTarget(event.tool_input?.command);
  if (!target) return;
  switch (event.hook_event_name) {
    case 'PermissionRequest':
      return { ...target, ...agent, phase: 'waiting', handoff: 'confirm' };
    case 'PreToolUse':
      return { ...target, ...agent };
    case 'PostToolUseFailure': {
      const response = event.tool_response;
      const retrying =
        event.retryable === true || response?.retryable === true || response?.retrying === true;
      if (retrying) {
        const retryKey = event.retry_key ?? response?.retryKey;
        return {
          ...target,
          ...agent,
          phase: 'retrying',
          ...(validRetryKey(retryKey) ? { retryKey } : {}),
        };
      }
      return { ...target, ...agent, phase: 'error' };
    }
    case 'PostToolUse': {
      const response = event.tool_response;
      if (response?.needsUserChoice === true || response?.awaitingChoice === true) {
        return {
          ...target,
          ...agent,
          phase: 'question',
          ...(validHandoff(response?.handoff) ? { handoff: response.handoff } : {}),
        };
      }
      if (response?.retryable === true || response?.retrying === true) {
        return {
          ...target,
          ...agent,
          phase: 'retrying',
          ...(validRetryKey(response?.retryKey) ? { retryKey: response.retryKey } : {}),
        };
      }
      const failed =
        response?.isError === true ||
        response?.interrupted === true ||
        (Number.isInteger(response?.exit_code) && response.exit_code !== 0);
      return { ...target, ...agent, phase: failed ? 'error' : 'done' };
    }
  }
}

function installedCli(bundledCliPath) {
  const base = path.dirname(process.execPath);
  const prefixes = [path.join(base, 'node_modules'), path.resolve(base, '../lib/node_modules')];
  if (process.platform === 'win32' && path.isAbsolute(process.env.APPDATA || '')) {
    prefixes.push(path.join(process.env.APPDATA, 'npm/node_modules'));
  }
  const roots = bundledCliPath
    ? [path.resolve(bundledCliPath, '../../..')]
    : prefixes.map((prefix) => path.join(prefix, 'browserpaw'));
  for (const root of roots) {
    try {
      const real = fs.realpathSync(root);
      const manifest = path.join(real, 'package.json');
      if (fs.statSync(manifest).size > maxInputBytes) continue;
      const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.browserpaw;
      if (pkg.name !== 'browserpaw' || !['./dist/v5/cli.cjs', 'dist/v5/cli.cjs'].includes(bin))
        continue;
      const cli = path.join(real, bin);
      if (fs.realpathSync(cli) !== cli || !fs.statSync(cli).isFile()) continue;
      if (bundledCliPath && fs.realpathSync(bundledCliPath) !== cli) continue;
      return cli;
    } catch {}
  }
}

export function emitPhase(signal, bundledCliPath) {
  const agentDone =
    signal?.phase === 'done' &&
    signal?.scope === 'agent' &&
    validAgentId(signal?.agentId) &&
    signal.agentId !== 'primary' &&
    signal.agentId !== 'default';
  if (
    process.env.BROWSERPAW_AGENT_PHASES === '0' ||
    !phases.has(signal?.phase) ||
    (!agentDone && !validTarget(signal.flag, signal.value))
  )
    return;
  try {
    const cli = installedCli(bundledCliPath);
    if (!cli) return;
    const args = agentDone
      ? [cli, 'agent', 'state', 'done', '--agent', signal.agentId]
      : [cli, 'agent', 'state', signal.phase, signal.flag, signal.value];
    if (!agentDone && validAgentId(signal.agentId)) args.push('--agent', signal.agentId);
    if (!agentDone && validRole(signal.role)) args.push('--role', signal.role);
    if (!agentDone && validHandoff(signal.handoff)) args.push('--handoff', signal.handoff);
    if (!agentDone && validRetryKey(signal.retryKey)) args.push('--retry-key', signal.retryKey);
    args.push('--json');
    const child = spawn(process.execPath, args, {
      shell: false,
      windowsHide: true,
      timeout: 1100,
      stdio: 'ignore',
      env: { ...process.env, BROWSERPAW_NO_UPDATE_CHECK: '1' },
    });
    child.on('error', () => {});
  } catch {}
}

async function runHook() {
  if (process.env.BROWSERPAW_AGENT_PHASES === '0') return;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes <= maxInputBytes) chunks.push(chunk);
  }
  if (bytes > maxInputBytes || bytes === 0) return;
  emitPhase(phaseFromEvent(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await runHook().catch(() => {});
}
