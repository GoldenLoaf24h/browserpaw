import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import nativeHost from './native-messaging-host';
import { handleBrowserCall } from './browser-dispatch';
import { FileHandler, assertNotSensitivePath, assertSafeUrl } from './file-handler';

jest.mock('http', () => {
  const actual = jest.requireActual<typeof import('http')>('http');
  return { ...actual, request: jest.fn() };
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
});
