export interface TaskDomainPolicy {
  allowDomains: string[];
  denyDomains: string[];
}

export class TaskDomainPolicyError extends Error {
  readonly code = 'domain_policy_blocked';

  constructor(message = 'The page or navigation destination is outside the task domain policy.') {
    super(message);
  }
}

function normalizeHost(value: string): string {
  const candidate = value.trim();
  if (!/^(?:[\p{L}\p{N}.-]+|\[[\da-f:.]+\])$/iu.test(candidate)) throw new Error();
  const host = new URL(`https://${candidate}`).hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host.startsWith('[') &&
    (host.length > 253 ||
      !host.split('.').every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label)))
  ) {
    throw new Error();
  }
  return host;
}

export function normalizeTaskDomains(values: unknown, label: string): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length > 64) {
    throw new Error(`${label} expects at most 64 host names.`);
  }
  return [...new Set(values.map((host) => {
    try {
      return normalizeHost(typeof host === 'string' ? host : '');
    } catch {
      throw new Error(`${label} expects a bare host name or IP address, without a scheme, port or path.`);
    }
  }))];
}

function matchesHost(actual: string, rule: string): boolean {
  const exactOnly = rule.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(rule);
  return actual === rule || (!exactOnly && actual.endsWith(`.${rule}`));
}

export function assertTaskDomainUrl(policy: TaskDomainPolicy, url: string | undefined): void {
  let host: string;
  try {
    const parsed = new URL(url ?? '');
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error();
    host = normalizeHost(parsed.hostname);
  } catch {
    throw new TaskDomainPolicyError();
  }
  if (
    !Array.isArray(policy?.allowDomains) || !Array.isArray(policy.denyDomains) ||
    policy.denyDomains.some((rule) => matchesHost(host, rule)) ||
    (policy.allowDomains.length > 0 && !policy.allowDomains.some((rule) => matchesHost(host, rule)))
  ) {
    throw new TaskDomainPolicyError();
  }
}
