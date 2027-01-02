import { execFileSync } from 'node:child_process';
import type { GatewayTailscaleMode, GatewayTailscaleStatus } from 'chrome-mcp-shared';

export interface StoredGatewayTailscaleConfig {
  mode: GatewayTailscaleMode;
  servePort?: number;
}

export interface TailscaleProbeResult {
  cliAvailable: boolean;
  connected: boolean;
  backendState?: string;
  tailscaleIp?: string;
  dnsName?: string;
  serveHttpsUrl?: string;
  servePort?: number;
  funnelExposed?: boolean;
  error?: string;
}

export type TailscaleProbeFn = (port: number, servePort?: number) => TailscaleProbeResult;

const VALID_MODES = new Set<GatewayTailscaleMode>(['disabled', 'tailnet_ip', 'serve']);

export function isGatewayTailscaleMode(value: unknown): value is GatewayTailscaleMode {
  return typeof value === 'string' && VALID_MODES.has(value as GatewayTailscaleMode);
}

/** Strict RFC 6598 Tailscale IPv4 range 100.64.0.0/10 (100.64.0.0 - 100.127.255.255). */
export function isTailscaleIpv4(ip: string | undefined): boolean {
  if (!ip) return false;
  const match = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!match) return false;
  const b = Number(match[1]);
  const c = Number(match[2]);
  const d = Number(match[3]);
  return b >= 64 && b <= 127 && c >= 0 && c <= 255 && d >= 0 && d <= 255;
}

export function normalizeTailscaleDnsName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!cleaned || !cleaned.endsWith('.ts.net')) return undefined;
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      cleaned,
    )
  ) {
    return undefined;
  }
  return cleaned;
}

function parseServeMappingForPort(
  rawServe: unknown,
  port: number,
  servePort?: number,
): { serveHttpsUrl?: string; servePort?: number; funnelExposed?: boolean } {
  if (!rawServe || typeof rawServe !== 'object' || port <= 0) return {};
  const doc = rawServe as Record<string, unknown>;
  const web = doc.Web && typeof doc.Web === 'object' ? (doc.Web as Record<string, unknown>) : {};
  const funnel =
    doc.AllowFunnel && typeof doc.AllowFunnel === 'object'
      ? (doc.AllowFunnel as Record<string, unknown>)
      : {};
  const targetSet = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}/`,
    `http://localhost:${port}/`,
  ]);
  for (const [hostPort, entry] of Object.entries(web)) {
    if (!entry || typeof entry !== 'object') continue;
    const handlers = (entry as Record<string, unknown>).Handlers;
    if (!handlers || typeof handlers !== 'object') continue;
    for (const [route, handler] of Object.entries(handlers as Record<string, unknown>)) {
      if (route !== '/') continue;
      const proxy =
        handler && typeof handler === 'object'
          ? String((handler as Record<string, unknown>).Proxy ?? '').trim()
          : '';
      if (!targetSet.has(proxy)) continue;
      const colon = hostPort.lastIndexOf(':');
      const host = colon > 0 ? hostPort.slice(0, colon) : hostPort;
      const parsedPort = colon > 0 ? Number(hostPort.slice(colon + 1)) : 443;
      const normalizedHost = normalizeTailscaleDnsName(host);
      if (!normalizedHost || !Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)
        continue;
      if (servePort !== undefined && servePort !== parsedPort) continue;
      const url =
        parsedPort === 443
          ? `https://${normalizedHost}`
          : `https://${normalizedHost}:${parsedPort}`;
      return {
        serveHttpsUrl: url,
        servePort: parsedPort,
        funnelExposed: funnel[hostPort] === true,
      };
    }
  }
  return {};
}

export function probeTailscaleRuntime(port: number, servePort?: number): TailscaleProbeResult {
  if (process.env.NODE_ENV === 'test') {
    return { cliAvailable: false, connected: false };
  }
  let statusText: string;
  try {
    statusText = execFileSync('tailscale', ['status', '--json'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === 'ENOENT') {
      return { cliAvailable: false, connected: false };
    }
    return {
      cliAvailable: true,
      connected: false,
      error: err?.message?.slice(0, 180) || 'Failed to query Tailscale status.',
    };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(statusText) as Record<string, unknown>;
  } catch {
    return {
      cliAvailable: true,
      connected: false,
      error: 'Unable to parse tailscale status JSON.',
    };
  }
  const backendState = typeof parsed.BackendState === 'string' ? parsed.BackendState : undefined;
  const self =
    parsed.Self && typeof parsed.Self === 'object' ? (parsed.Self as Record<string, unknown>) : {};
  const rawIps = Array.isArray(parsed.TailscaleIPs)
    ? parsed.TailscaleIPs
    : Array.isArray(self.TailscaleIPs)
      ? self.TailscaleIPs
      : [];
  const tailscaleIp = rawIps.find(
    (entry): entry is string => typeof entry === 'string' && isTailscaleIpv4(entry),
  );
  const dnsName = normalizeTailscaleDnsName(self.DNSName);
  const connected = backendState === 'Running' && Boolean(tailscaleIp);

  let serveInfo: ReturnType<typeof parseServeMappingForPort> = {};
  if (connected && port > 0) {
    try {
      const serveText = execFileSync('tailscale', ['serve', 'status', '--json'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      serveInfo = parseServeMappingForPort(JSON.parse(serveText), port, servePort);
    } catch {
      serveInfo = {};
    }
  }

  return {
    cliAvailable: true,
    connected,
    ...(backendState ? { backendState } : {}),
    ...(tailscaleIp ? { tailscaleIp } : {}),
    ...(dnsName ? { dnsName } : {}),
    ...serveInfo,
  };
}

export function buildGatewayTailscaleStatus(options: {
  config: StoredGatewayTailscaleConfig;
  port: number;
  running: boolean;
  probe: TailscaleProbeResult;
  activeRemoteListenHost?: string;
  bindError?: string;
}): GatewayTailscaleStatus {
  const { config, port, running, probe, activeRemoteListenHost, bindError } = options;
  const mode = config.mode;
  const enabled = mode !== 'disabled';
  const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  const live = running && safePort > 0 && probe.connected && !bindError;
  const desiredServePort = config.servePort ?? probe.servePort ?? (safePort || 12307);
  const effectiveServeUrl =
    mode === 'serve' && probe.dnsName
      ? desiredServePort === 443
        ? `https://${probe.dnsName}`
        : `https://${probe.dnsName}:${desiredServePort}`
      : undefined;
  const mapped = effectiveServeUrl && effectiveServeUrl === probe.serveHttpsUrl;

  let remoteBase: string | undefined;
  if (
    live &&
    mode === 'tailnet_ip' &&
    probe.tailscaleIp &&
    activeRemoteListenHost === probe.tailscaleIp
  ) {
    remoteBase = `http://${probe.tailscaleIp}:${safePort}`;
  } else if (live && mapped && !probe.funnelExposed) {
    remoteBase = effectiveServeUrl;
  }

  let firewallHint: string | undefined;
  if (mode === 'tailnet_ip' && probe.tailscaleIp && safePort > 0) {
    firewallHint =
      process.platform === 'win32'
        ? `New-NetFirewallRule -DisplayName "BrowserPaw Tailscale Gateway" -Direction Inbound -Protocol TCP -LocalPort ${safePort} -LocalAddress ${probe.tailscaleIp} -Action Allow`
        : `Allow inbound TCP port ${safePort} on Tailscale interface (${probe.tailscaleIp}).`;
  } else if (mode === 'serve' && safePort > 0 && !mapped) {
    firewallHint = `tailscale serve --bg --https=${desiredServePort} http://127.0.0.1:${safePort}`;
  }

  let warning: string | undefined;
  if (enabled && !probe.cliAvailable) {
    warning = 'Tailscale CLI was not detected on PATH.';
  } else if (enabled && !probe.connected) {
    warning = 'Tailscale is not connected to a tailnet.';
  } else if (mode === 'serve' && probe.funnelExposed) {
    warning =
      'Tailscale Funnel is enabled for this port. Disable Funnel so BrowserPaw stays private to your tailnet.';
  } else if (mode === 'serve' && !mapped && safePort > 0) {
    warning =
      'Tailscale Serve proxy is not active for this port yet. Run the serve command shown below after confirming network exposure.';
  }

  const restartRequired =
    mode === 'tailnet_ip' &&
    live &&
    Boolean(probe.tailscaleIp) &&
    activeRemoteListenHost !== probe.tailscaleIp &&
    !bindError;

  return {
    enabled,
    mode,
    cliAvailable: probe.cliAvailable,
    connected: probe.connected,
    ...(probe.backendState ? { backendState: probe.backendState } : {}),
    ...(probe.tailscaleIp ? { tailscaleIp: probe.tailscaleIp } : {}),
    ...(probe.dnsName ? { dnsName: probe.dnsName } : {}),
    ...(mode === 'tailnet_ip' && probe.tailscaleIp
      ? { bindAddress: probe.tailscaleIp }
      : mode === 'serve'
        ? { bindAddress: '127.0.0.1' }
        : {}),
    activeListenHost:
      mode === 'tailnet_ip' && activeRemoteListenHost ? activeRemoteListenHost : '127.0.0.1',
    ...(remoteBase ? { remoteApiBaseUrl: `${remoteBase}/v1` } : {}),
    ...(remoteBase ? { remoteMcpEndpointUrl: `${remoteBase}/mcp` } : {}),
    ...(effectiveServeUrl && mode === 'serve' ? { serveHttpsUrl: effectiveServeUrl } : {}),
    ...(restartRequired ? { restartRequired: true } : {}),
    ...(firewallHint ? { firewallHint } : {}),
    ...(warning ? { warning } : {}),
    ...(bindError || probe.error ? { error: bindError ?? probe.error } : {}),
    requireClientToken: true,
  };
}

export function allowedTailscaleHostsForStatus(
  status: GatewayTailscaleStatus | undefined,
  port: number,
): Set<string> {
  const hosts = new Set<string>();
  if (!status?.enabled || !status.remoteApiBaseUrl || port <= 0) return hosts;
  const addHostPort = (host: string | undefined, targetPort: number) => {
    if (!host) return;
    const lower = host.toLowerCase();
    if (targetPort === 80 || targetPort === 443) hosts.add(lower);
    hosts.add(`${lower}:${targetPort}`);
  };
  if (status.mode === 'tailnet_ip' && status.tailscaleIp && isTailscaleIpv4(status.tailscaleIp)) {
    addHostPort(status.tailscaleIp, port);
    if (status.dnsName) addHostPort(status.dnsName, port);
  }
  if (status.mode === 'serve' && status.dnsName) {
    const url = new URL(status.remoteApiBaseUrl);
    if (url.protocol === 'https:' && url.hostname === status.dnsName) {
      hosts.add(url.host);
      if (!url.port) hosts.add(url.hostname + ':443');
    }
  }
  return hosts;
}
