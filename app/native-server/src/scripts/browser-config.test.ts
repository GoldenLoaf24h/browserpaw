import * as childProcess from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BrowserType, detectInstalledBrowsers, getBrowserConfig } from './browser-config';

jest.mock('child_process', () => ({ execFileSync: jest.fn() }));
jest.mock('os', () => {
  const actual = jest.requireActual<typeof import('os')>('os');
  return { ...actual, platform: jest.fn(actual.platform) };
});
jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  return { ...actual, existsSync: jest.fn(actual.existsSync) };
});

const HOST_FILE = 'com.browserpaw.nativehost.json';
const actualExistsSync = jest.requireActual<typeof import('fs')>('fs').existsSync;
const mockedPlatform = jest.mocked(os.platform);
const mockedExistsSync = jest.mocked(fs.existsSync);
const mockedExecFileSync = jest.mocked(childProcess.execFileSync);

describe('browser-config Edge support', () => {
  const originalAppData = process.env.APPDATA;
  const originalProgramFiles = process.env.ProgramFiles;

  beforeEach(() => {
    process.env.APPDATA = path.join('C:', 'Users', 'Test', 'AppData', 'Roaming');
    process.env.ProgramFiles = path.join('C:', 'Program Files');
    mockedPlatform.mockReset().mockReturnValue(process.platform);
    mockedExistsSync.mockReset().mockImplementation(actualExistsSync);
    mockedExecFileSync.mockReset();
  });

  afterEach(() => {
    if (originalAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = originalAppData;
    if (originalProgramFiles === undefined) delete process.env.ProgramFiles;
    else process.env.ProgramFiles = originalProgramFiles;
    jest.restoreAllMocks();
  });

  it('resolves Windows Microsoft Edge manifest paths and registry keys', () => {
    mockedPlatform.mockReturnValue('win32');
    const config = getBrowserConfig(BrowserType.EDGE);
    expect(config.displayName).toBe('Microsoft Edge');
    expect(config.userManifestPath).toBe(
      path.join(process.env.APPDATA!, 'Microsoft', 'Edge', 'NativeMessagingHosts', HOST_FILE),
    );
    expect(config.systemManifestPath).toBe(
      path.join(process.env.ProgramFiles!, 'Microsoft', 'Edge', 'NativeMessagingHosts', HOST_FILE),
    );
    expect(config.registryKey).toBe(
      `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.browserpaw.nativehost`,
    );
    expect(config.systemRegistryKey).toBe(
      `HKLM\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.browserpaw.nativehost`,
    );
  });

  it('resolves macOS Microsoft Edge manifest paths', () => {
    mockedPlatform.mockReturnValue('darwin');
    const config = getBrowserConfig(BrowserType.EDGE);
    expect(config.userManifestPath).toBe(
      path.join(
        os.homedir(),
        'Library',
        'Application Support',
        'Microsoft Edge',
        'NativeMessagingHosts',
        HOST_FILE,
      ),
    );
    expect(config.systemManifestPath).toBe(
      path.join('/Library', 'Microsoft', 'Edge', 'NativeMessagingHosts', HOST_FILE),
    );
    expect(config.registryKey).toBeUndefined();
  });

  it('resolves Linux Microsoft Edge manifest paths', () => {
    mockedPlatform.mockReturnValue('linux');
    const config = getBrowserConfig(BrowserType.EDGE);
    expect(config.userManifestPath).toBe(
      path.join(os.homedir(), '.config', 'microsoft-edge', 'NativeMessagingHosts', HOST_FILE),
    );
    expect(config.systemManifestPath).toBe(
      path.join('/etc', 'opt', 'edge', 'native-messaging-hosts', HOST_FILE),
    );
    expect(config.systemRegistryKey).toBeUndefined();
  });

  it('detects Microsoft Edge on Windows through its registry entries', () => {
    mockedPlatform.mockReturnValue('win32');
    mockedExecFileSync.mockImplementation(((file: string, args?: readonly string[]) => {
      if (
        file === 'reg.exe' &&
        args?.[0] === 'query' &&
        args?.[1] === 'HKLM\\SOFTWARE\\Microsoft\\Edge'
      ) {
        return Buffer.from('');
      }
      throw Object.assign(new Error('not found'), { status: 1 });
    }) as typeof childProcess.execFileSync);
    expect(detectInstalledBrowsers()).toEqual([BrowserType.EDGE]);
  });

  it('detects Microsoft Edge through the App Paths fallback', () => {
    mockedPlatform.mockReturnValue('win32');
    mockedExecFileSync.mockImplementation(((file: string, args?: readonly string[]) => {
      if (
        file === 'reg.exe' &&
        args?.[0] === 'query' &&
        args?.[1] === 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe'
      ) {
        return Buffer.from('');
      }
      throw Object.assign(new Error('not found'), { status: 1 });
    }) as typeof childProcess.execFileSync);
    expect(detectInstalledBrowsers()).toEqual([BrowserType.EDGE]);
  });

  it('adds Microsoft Edge only once when several registry locations exist', () => {
    mockedPlatform.mockReturnValue('win32');
    mockedExecFileSync.mockImplementation(((file: string, args?: readonly string[]) => {
      if (
        file === 'reg.exe' &&
        args?.[0] === 'query' &&
        (args?.[1] === 'HKLM\\SOFTWARE\\Microsoft\\Edge' ||
          args?.[1] === 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Edge')
      ) {
        return Buffer.from('');
      }
      throw Object.assign(new Error('not found'), { status: 1 });
    }) as typeof childProcess.execFileSync);
    expect(detectInstalledBrowsers()).toEqual([BrowserType.EDGE]);
  });

  it('detects Microsoft Edge on macOS and Linux', () => {
    mockedPlatform.mockReturnValue('darwin');
    mockedExistsSync.mockImplementation(
      ((target: fs.PathLike) =>
        String(target) === '/Applications/Microsoft Edge.app') as typeof fs.existsSync,
    );
    expect(detectInstalledBrowsers()).toEqual([BrowserType.EDGE]);

    mockedPlatform.mockReturnValue('linux');
    mockedExecFileSync.mockImplementation(((file: string, args?: readonly string[]) => {
      if (
        file === 'which' &&
        (args?.[0] === 'microsoft-edge' || args?.[0] === 'microsoft-edge-stable')
      ) {
        return Buffer.from('/usr/bin/microsoft-edge');
      }
      throw Object.assign(new Error('not found'), { status: 1 });
    }) as typeof childProcess.execFileSync);
    expect(detectInstalledBrowsers()).toEqual([BrowserType.EDGE]);
  });
});
