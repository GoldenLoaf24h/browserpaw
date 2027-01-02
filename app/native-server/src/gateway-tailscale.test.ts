import { describe, expect, it } from '@jest/globals';
import {
  allowedTailscaleHostsForStatus,
  buildGatewayTailscaleStatus,
  isGatewayTailscaleMode,
  isTailscaleIpv4,
  normalizeTailscaleDnsName,
} from './gateway-tailscale';

describe('gateway-tailscale', () => {
  it('validates Tailscale modes, RFC 6598 IPv4 addresses, and MagicDNS hostnames', () => {
    expect(isGatewayTailscaleMode('disabled')).toBe(true);
    expect(isGatewayTailscaleMode('tailnet_ip')).toBe(true);
    expect(isGatewayTailscaleMode('serve')).toBe(true);
    expect(isGatewayTailscaleMode('funnel')).toBe(false);

    expect(isTailscaleIpv4('100.64.0.1')).toBe(true);
    expect(isTailscaleIpv4('100.64.0.10')).toBe(true);
    expect(isTailscaleIpv4('100.127.255.254')).toBe(true);
    expect(isTailscaleIpv4('100.63.255.255')).toBe(false);
    expect(isTailscaleIpv4('100.128.0.1')).toBe(false);
    expect(isTailscaleIpv4('127.0.0.1')).toBe(false);
    expect(isTailscaleIpv4('192.168.1.2')).toBe(false);

    expect(normalizeTailscaleDnsName('Desktop.Example.ts.net.')).toBe('desktop.example.ts.net');
    expect(normalizeTailscaleDnsName('example.com')).toBeUndefined();
    expect(normalizeTailscaleDnsName('bad host.ts.net')).toBeUndefined();
  });

  it('builds status, warnings, commands, and allowed hosts for serve and tailnet_ip modes', () => {
    const serveStatus = buildGatewayTailscaleStatus({
      config: { mode: 'serve', servePort: 8443 },
      port: 12307,
      running: true,
      probe: {
        cliAvailable: true,
        connected: true,
        backendState: 'Running',
        tailscaleIp: '100.64.0.10',
        dnsName: 'desktop.example.ts.net',
      },
    });
    expect(serveStatus.enabled).toBe(true);
    expect(serveStatus.bindAddress).toBe('127.0.0.1');
    expect(serveStatus.remoteApiBaseUrl).toBeUndefined();
    expect(serveStatus.remoteMcpEndpointUrl).toBeUndefined();
    expect(serveStatus.firewallHint).toContain(
      'tailscale serve --bg --https=8443 http://127.0.0.1:12307',
    );
    expect(serveStatus.warning).toContain('Tailscale Serve proxy is not active');
    expect(allowedTailscaleHostsForStatus(serveStatus, 12307).size).toBe(0);
    const active = buildGatewayTailscaleStatus({
      config: { mode: 'serve', servePort: 8443 },
      port: 12307,
      running: true,
      probe: { ...serveStatus, servePort: 8443 },
    });
    expect(allowedTailscaleHostsForStatus(active, 12307)).toEqual(
      new Set(['desktop.example.ts.net:8443']),
    );

    const funnelStatus = buildGatewayTailscaleStatus({
      config: { mode: 'serve', servePort: 443 },
      port: 12307,
      running: true,
      probe: {
        cliAvailable: true,
        connected: true,
        backendState: 'Running',
        tailscaleIp: '100.64.0.10',
        dnsName: 'desktop.example.ts.net',
        serveHttpsUrl: 'https://desktop.example.ts.net',
        servePort: 443,
        funnelExposed: true,
      },
    });
    expect(funnelStatus.warning).toContain('Tailscale Funnel is enabled');
    expect(funnelStatus.remoteApiBaseUrl).toBeUndefined();
    expect(allowedTailscaleHostsForStatus(funnelStatus, 12307).size).toBe(0);

    const tailnetStatus = buildGatewayTailscaleStatus({
      config: { mode: 'tailnet_ip' },
      port: 12307,
      running: true,
      probe: {
        cliAvailable: true,
        connected: true,
        backendState: 'Running',
        tailscaleIp: '100.64.0.10',
        dnsName: 'desktop.example.ts.net',
      },
      activeRemoteListenHost: '100.64.0.10',
    });
    expect(tailnetStatus.enabled).toBe(true);
    expect(tailnetStatus.activeListenHost).toBe('100.64.0.10');
    expect(tailnetStatus.restartRequired).toBeUndefined();
    expect(tailnetStatus.remoteMcpEndpointUrl).toBe('http://100.64.0.10:12307/mcp');
    const ipHosts = allowedTailscaleHostsForStatus(tailnetStatus, 12307);
    expect(ipHosts.has('100.64.0.10:12307')).toBe(true);
    expect(ipHosts.has('desktop.example.ts.net:12307')).toBe(true);
  });
});
