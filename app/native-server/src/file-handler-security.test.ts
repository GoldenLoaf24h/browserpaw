import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import * as dns from 'dns';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as http from 'http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import nativeHost from './native-messaging-host';
import { handleBrowserCall } from './browser-dispatch';
import {
  FileHandler,
  MAX_DOWNLOAD_SIZE,
  assertNotSensitivePath,
  assertSafeUrl,
  assertSafeUrlAsync,
  isSensitivePath,
  isPrivateOrBlockedIp,
  safeLookup,
} from './file-handler';

jest.mock('http', () => {
  const actual = jest.requireActual<typeof import('http')>('http');
  return { ...actual, request: jest.fn() };
});

jest.mock('dns', () => {
  const actual = jest.requireActual<typeof import('dns')>('dns');
  return { ...actual, lookup: jest.fn(actual.lookup) };
});

const temporaryDirectories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('sensitive upload paths', () => {
  it.each([
    '~/.ssh/id_rsa',
    '/home/alice/.ssh/id_rsa',
    'C:\\Users\\Alice\\.ssh\\id_rsa',
    '~/.browserpaw/token',
    '/home/alice/.browserpaw/token',
    'C:\\Users\\Alice\\.browserpaw\\token',
    'C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Profile 3\\Network\\Cookies-wal',
    'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Local State',
    '/Users/alice/Library/Application Support/Google/Chrome/Default/Login Data',
    '/home/alice/.config/chromium/Default/Network/Cookies',
    '~/.kube/config',
    '/home/alice/.kube/config',
    '~/.docker/config.json',
    'C:\\Users\\Alice\\.npmrc',
    'C:\\Users\\Alice\\.netrc',
    'C:\\Users\\Alice\\.pypirc',
    'C:\\Users\\Alice\\.git-credentials',
    '~/.config/gcloud/credentials.db',
    'C:\\Users\\Alice\\AppData\\Roaming\\gcloud\\credentials.db',
    '~/.gcloud/credentials.db',
    '~/Library/Keychains/login.keychain-db',
    '~/Library/Application Support/Firefox/Profiles/abc.default/logins.json',
    'C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\abc.default\\logins.json',
    '/etc/shadow',
    '/proc/self/environ',
    '/proc/1234/environ',
    '~/snap/chromium/common/chromium/Default/Cookies',
    '~/.var/app/org.chromium.Chromium/config/chromium/Default/Cookies',
  ])('blocks %s', (candidate) => {
    expect(() => assertNotSensitivePath(candidate)).toThrow(
      'Access to sensitive directories is prohibited',
    );
  });

  it('allows a normal temporary upload file', () => {
    const directory = temporaryDirectory('browserpaw-safe-upload-');
    const filePath = join(directory, 'document.txt');
    writeFileSync(filePath, 'safe');
    expect(() => assertNotSensitivePath(filePath)).not.toThrow();
    expect(() => assertNotSensitivePath(join(directory, 'Cookies'))).not.toThrow();
  });

  it('does not false-positive on ordinary project directories containing gcloud', () => {
    expect(isSensitivePath('/tmp/foo/gcloud-demo/file.txt')).toBe(false);
    const directory = temporaryDirectory('browserpaw-gcloud-demo-');
    mkdirSync(join(directory, 'gcloud-demo'));
    const filePath = join(directory, 'gcloud-demo', 'file.txt');
    writeFileSync(filePath, 'safe');
    expect(() => assertNotSensitivePath(filePath)).not.toThrow();
  });

  it('rejects symlinks into sensitive directories and symlinked files', () => {
    const root = temporaryDirectory('browserpaw-symlink-');
    const sshDirectory = join(root, '.ssh');
    mkdirSync(sshDirectory);
    const privateKey = join(sshDirectory, 'id_rsa');
    writeFileSync(privateKey, 'secret');

    const directoryLink = join(root, 'innocent-directory');
    symlinkSync(sshDirectory, directoryLink, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => assertNotSensitivePath(directoryLink)).toThrow(/symlink/i);
    expect(() => assertNotSensitivePath(join(directoryLink, 'id_rsa'))).toThrow(
      'Access to sensitive directories is prohibited',
    );

    const fileLink = join(root, 'innocent-file.txt');
    try {
      symlinkSync(privateKey, fileLink, 'file');
      expect(() => assertNotSensitivePath(fileLink)).toThrow(/symlink/i);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES') throw error;
    }
  });

  it('allows normal files through non-sensitive symlinked ancestors', () => {
    const root = temporaryDirectory('browserpaw-symlink-safe-');
    const realDirectory = join(root, 'real-directory');
    mkdirSync(realDirectory);
    writeFileSync(join(realDirectory, 'document.txt'), 'safe');
    const directoryLink = join(root, 'linked-directory');
    symlinkSync(realDirectory, directoryLink, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => assertNotSensitivePath(join(directoryLink, 'document.txt'))).not.toThrow();
  });

  it('rejects sensitive filePath and filePaths before dispatching chrome_upload_file', async () => {
    nativeHost.isConnected = true;
    const send = jest
      .spyOn(nativeHost, 'sendRequestToExtensionAndWait')
      .mockResolvedValue({ status: 'success', data: { content: [] } });
    const signal = new AbortController().signal;

    const direct = await handleBrowserCall(
      'chrome_upload_file',
      { selector: 'input[type=file]', filePath: '~/.ssh/id_rsa' },
      undefined,
      signal,
    );
    const multiple = await handleBrowserCall(
      'chrome_upload_file',
      {
        selector: 'input[type=file]',
        filePaths: [
          join(temporaryDirectory('browserpaw-upload-safe-'), 'safe.txt'),
          '~/.browserpaw/token',
        ],
      },
      undefined,
      signal,
    );

    expect(send).not.toHaveBeenCalled();
    expect(direct.structuredContent).toMatchObject({
      success: false,
      error: 'Access to sensitive directories is prohibited',
    });
    expect(multiple.structuredContent).toMatchObject({
      success: false,
      error: 'Access to sensitive directories is prohibited',
    });
  });

  it('enforces the same check in the native file verifier', async () => {
    const handler = new FileHandler({ tempDir: temporaryDirectory('browserpaw-verify-') });
    const result = await handler.handleFileRequest({
      action: 'prepareFile',
      filePath: '~/.browserpaw/token',
    });
    expect(result).toMatchObject({
      success: false,
      error: 'Failed to verify file: Error: Access to sensitive directories is prohibited',
    });
  });
});

describe('bounded URL downloads', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('aborts a stalled stream, cleans its partial file, and releases the write stream', async () => {
    expect(jest.isMockFunction(http.request)).toBe(true);
    const directory = temporaryDirectory('browserpaw-download-');
    const handler = new FileHandler({ tempDir: directory, downloadTimeoutMs: 25 });
    const body = new Readable({ read() {} });
    const destroyBody = jest.spyOn(body, 'destroy');
    body.push(Buffer.from('partial'));
    jest.mocked(http.request).mockImplementation(((
      _url: URL,
      _options: http.RequestOptions,
      callback: (response: http.IncomingMessage) => void,
    ) => {
      const request = new EventEmitter() as http.ClientRequest;
      request.end = jest.fn(() => request);
      const response = body as unknown as http.IncomingMessage;
      Object.assign(response, {
        statusCode: 200,
        statusMessage: 'OK',
        headers: {},
      });
      callback(response);
      return request;
    }) as typeof http.request);

    const resultPromise = handler.handleFileRequest({
      action: 'prepareFile',
      fileUrl: 'http://93.184.216.34/payload.bin',
      fileName: 'payload.bin',
    });
    const result = await resultPromise;

    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('Download timed out after 25ms');
    expect(jest.mocked(http.request)).toHaveBeenCalled();
    expect(destroyBody).toHaveBeenCalled();
    expect(readdirSync(directory, { recursive: true }).map(String)).not.toContainEqual(
      expect.stringMatching(/payload\.bin$/),
    );
  });

  it('blocks loopback, private, and local-domain URLs before opening a socket', () => {
    for (const url of [
      'http://127.0.0.1/file',
      'http://[::1]/file',
      'http://169.254.169.254/latest/meta-data',
      'http://localhost/file',
      'http://metadata.google.internal/file',
      'file:///tmp/payload',
    ]) {
      expect(() => assertSafeUrl(url)).toThrow(/SSRF Protection/);
    }
  });

  it('blocks DNS rebinding to private/loopback/metadata IPs in safeLookup and allows public IPs', async () => {
    const mockedLookup = jest.mocked(dns.lookup);
    const resolveWith = (addresses: Array<{ address: string; family: number }>) =>
      mockedLookup.mockImplementation(((_hostname: unknown, _opts: unknown, cb: any) => {
        const callback = typeof _opts === 'function' ? _opts : cb;
        callback(null, addresses);
      }) as unknown as typeof dns.lookup);

    const runLookup = (hostname: string) =>
      new Promise<{ err: Error | null; address?: string }>((resolve) => {
        safeLookup(hostname, {}, (err, address) => resolve({ err, address }));
      });

    for (const badIp of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '::ffff:127.0.0.1']) {
      resolveWith([{ address: badIp, family: badIp.includes(':') ? 6 : 4 }]);
      const outcome = await runLookup('rebind.example.com');
      expect(outcome.err?.message).toMatch(/SSRF Protection/);
    }

    resolveWith([{ address: '93.184.216.34', family: 4 }]);
    const okOutcome = await runLookup('public.example.com');
    expect(okOutcome.err).toBeNull();
    expect(okOutcome.address).toBe('93.184.216.34');
    mockedLookup.mockReset();
  });

  it('allows Clash TUN Fake-IP only for public hostnames in safeLookup', async () => {
    const mockedLookup = jest.mocked(dns.lookup);
    const resolveWith = (addresses: Array<{ address: string; family: number }>) =>
      mockedLookup.mockImplementation(((_hostname: unknown, _opts: unknown, cb: any) => {
        const callback = typeof _opts === 'function' ? _opts : cb;
        callback(null, addresses);
      }) as unknown as typeof dns.lookup);
    const runLookup = (hostname: string) =>
      new Promise<{ err: Error | null; address?: string }>((resolve) => {
        safeLookup(hostname, {}, (err, address) => resolve({ err, address }));
      });

    resolveWith([{ address: '198.18.0.10', family: 4 }]);
    const allowed = await runLookup('mirror.example.com');
    expect(allowed.err).toBeNull();
    expect(allowed.address).toBe('198.18.0.10');

    const literal = await runLookup('198.18.0.1');
    expect(literal.err?.message).toMatch(/SSRF Protection/);

    const local = await runLookup('router.local');
    expect(local.err?.message).toMatch(/SSRF Protection/);

    const previous = process.env.BROWSERPAW_STRICT_BENCHMARK_IP;
    process.env.BROWSERPAW_STRICT_BENCHMARK_IP = '1';
    try {
      const strict = await runLookup('mirror.example.com');
      expect(strict.err?.message).toMatch(/SSRF Protection/);
    } finally {
      if (previous === undefined) delete process.env.BROWSERPAW_STRICT_BENCHMARK_IP;
      else process.env.BROWSERPAW_STRICT_BENCHMARK_IP = previous;
    }
    mockedLookup.mockReset();
  });

  it('applies the same Fake-IP policy in assertSafeUrlAsync', async () => {
    const lookup = jest
      .spyOn(dns.promises, 'lookup')
      .mockImplementation((async () => [{ address: '198.18.0.10', family: 4 }]) as never);

    await expect(assertSafeUrlAsync('https://mirror.example.com/file')).resolves.toBeInstanceOf(
      URL,
    );
    await expect(assertSafeUrlAsync('http://198.18.0.1/file')).rejects.toThrow(/SSRF Protection/);
    await expect(assertSafeUrlAsync('http://router.local/file')).rejects.toThrow(/local domain/);

    const previous = process.env.BROWSERPAW_STRICT_BENCHMARK_IP;
    process.env.BROWSERPAW_STRICT_BENCHMARK_IP = '1';
    try {
      await expect(assertSafeUrlAsync('https://mirror.example.com/file')).rejects.toThrow(
        /SSRF Protection/,
      );
    } finally {
      if (previous === undefined) delete process.env.BROWSERPAW_STRICT_BENCHMARK_IP;
      else process.env.BROWSERPAW_STRICT_BENCHMARK_IP = previous;
    }
    lookup.mockRestore();
  });

  it('re-validates redirects per hop and caps redirect depth at 5', async () => {
    const directory = temporaryDirectory('browserpaw-redirect-');
    const handler = new FileHandler({ tempDir: directory, downloadTimeoutMs: 500 });
    const mockRedirect = (location: string) =>
      jest.mocked(http.request).mockImplementation(((_url: any, _opts: any, cb: any) => {
        const req = new EventEmitter() as any;
        req.destroy = jest.fn();
        req.end = jest.fn(() => {
          const res = new EventEmitter() as any;
          res.statusCode = 302;
          res.headers = { location };
          res.resume = jest.fn();
          cb(res);
        });
        return req;
      }) as any);

    mockRedirect('http://169.254.169.254/latest/meta-data');
    const ssrfHop = await handler.handleFileRequest({
      action: 'prepareFile',
      fileUrl: 'http://93.184.216.34/start.bin',
      fileName: 'start.bin',
    });
    expect(ssrfHop.success).toBe(false);
    expect(ssrfHop.error).toMatch(/SSRF Protection/);

    mockRedirect('http://93.184.216.34/loop.bin');
    const tooMany = await handler.handleFileRequest({
      action: 'prepareFile',
      fileUrl: 'http://93.184.216.34/start.bin',
      fileName: 'start.bin',
    });
    expect(tooMany.success).toBe(false);
    expect(tooMany.error).toContain('Too many redirects');
  });

  it('enforces the 50 MiB download cap and 700 KiB Native Messaging base64 pipe cap', async () => {
    const directory = temporaryDirectory('browserpaw-caps-');
    const handler = new FileHandler({ tempDir: directory, downloadTimeoutMs: 500 });

    jest.mocked(http.request).mockImplementation(((_url: any, _opts: any, cb: any) => {
      const req = new EventEmitter() as any;
      req.destroy = jest.fn();
      req.end = jest.fn(() => {
        const res = new EventEmitter() as any;
        res.statusCode = 200;
        res.headers = { 'content-length': String(MAX_DOWNLOAD_SIZE + 1) };
        res.resume = jest.fn();
        cb(res);
      });
      return req;
    }) as any);

    const huge = await handler.handleFileRequest({
      action: 'prepareFile',
      fileUrl: 'http://93.184.216.34/huge.bin',
      fileName: 'huge.bin',
    });
    expect(huge.success).toBe(false);
    expect(huge.error).toContain('50MB');

    const largeTemp = join(directory, 'over-700kb.bin');
    writeFileSync(largeTemp, Buffer.alloc(701 * 1024, 0x41));
    const pipeCap = await handler.handleFileRequest({
      action: 'readBase64File',
      filePath: largeTemp,
    });
    expect(pipeCap.success).toBe(false);
    expect(pipeCap.error).toContain('700KB');
  });
});

describe('IPv6 SSRF blocking', () => {
  it.each(['192.0.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.1'])(
    'blocks reserved IPv4 address %s',
    (address) => {
      expect(isPrivateOrBlockedIp(address)).toBe(true);
    },
  );

  it.each([
    '::8.8.8.8',
    '::127.0.0.1',
    '::ffff:0:8.8.8.8',
    '::ffff:0:127.0.0.1',
    '64:ff9b::8.8.8.8',
    '64:ff9b::169.254.169.254',
    '64:ff9b:1::8.8.8.8',
    'fec0::1',
    'fec0:ffff::1',
    '64:ff9b:1::1',
    '100::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    '2001:0::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
  ])('blocks %s', (address) => {
    expect(isPrivateOrBlockedIp(address)).toBe(true);
  });

  it.each(['2606:4700:4700::1111', '2001:4860:4860::8888'])(
    'allows public address %s',
    (address) => {
      expect(isPrivateOrBlockedIp(address)).toBe(false);
    },
  );
});
