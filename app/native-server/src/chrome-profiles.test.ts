import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  discoverChromeProfiles,
  getSelectedChromeProfile,
  pluginProfilesPath,
  setSelectedChromeProfile,
  verifySelectedChromeProfile,
} from './chrome-profiles';

describe('chrome-profiles discovery, selection, and privacy boundary', () => {
  let tempRoot: string;
  let homeDir: string;
  let userDataDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-profiles-'));
    homeDir = path.join(tempRoot, 'home');
    userDataDir = path.join(tempRoot, 'chrome-user-data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(userDataDir, 'Default'), { recursive: true });
    fs.mkdirSync(path.join(userDataDir, 'Profile 2'), { recursive: true });
    // Place sensitive decoy files inside Profile 2 to verify they are never read or copied.
    fs.writeFileSync(path.join(userDataDir, 'Profile 2', 'Cookies'), 'SECRET_COOKIE_BYTES');
    fs.writeFileSync(path.join(userDataDir, 'Profile 2', 'Login Data'), 'SECRET_LOGIN_BYTES');
    fs.writeFileSync(
      path.join(userDataDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: {
              name: 'Personal',
              user_name: 'alice@example.com',
            },
            'Profile 2': {
              name: 'Research XHS',
              user_name: 'bob.researcher@example.org',
            },
            'Profile 9': {
              name: 'Deleted Profile',
              user_name: 'gone@example.com',
            },
            'Guest Profile': {
              name: 'Guest',
            },
            'Profile 5': {
              name: 'Ephemeral',
              is_ephemeral: true,
            },
          },
        },
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('discovers Local State profiles, masks email hints, skips ephemeral/guest, and reports directory existence', () => {
    const profiles = discoverChromeProfiles({ userDataDir });
    expect(profiles).toEqual([
      {
        id: 'Default',
        directory: 'Default',
        displayName: 'Personal',
        emailHint: 'al***@example.com',
        isDefault: true,
        exists: true,
      },
      {
        id: 'Profile 9',
        directory: 'Profile 9',
        displayName: 'Deleted Profile',
        emailHint: 'go***@example.com',
        isDefault: false,
        exists: false,
      },
      {
        id: 'Profile 2',
        directory: 'Profile 2',
        displayName: 'Research XHS',
        emailHint: 'bo***@example.org',
        isDefault: false,
        exists: true,
      },
    ]);
    expect(JSON.stringify(profiles)).not.toContain('alice@example.com');
    expect(JSON.stringify(profiles)).not.toContain('SECRET_COOKIE_BYTES');
  });

  it('falls back to scanning Default and Profile N directories when Local State is absent', () => {
    fs.unlinkSync(path.join(userDataDir, 'Local State'));
    const profiles = discoverChromeProfiles({ userDataDir });
    expect(profiles.map((entry) => entry.directory)).toEqual(['Default', 'Profile 2']);
  });

  it('binds a selection to the extension that saved it without exposing the scope', () => {
    const settings = {
      siteOrPluginId: 'xiaohongshu',
      profileDirectory: 'Profile 2',
      homeDir,
      userDataDir,
      profileScope: 'scope-one',
    };
    const saved = setSelectedChromeProfile(settings);
    expect(fs.readFileSync(pluginProfilesPath(homeDir), 'utf8')).not.toContain('scope-one');
    expect(JSON.stringify(saved)).not.toContain('scopeDigest');
    expect(verifySelectedChromeProfile('xiaohongshu-dots-search', settings)).toMatchObject({
      ok: true,
    });
    for (const profileScope of ['other-context', undefined]) {
      expect(
        verifySelectedChromeProfile('xiaohongshu-note-detail', {
          homeDir,
          userDataDir,
          profileScope,
        }),
      ).toMatchObject({ ok: false, code: 'profile_unavailable' });
    }
    setSelectedChromeProfile({
      ...settings,
      siteOrPluginId: 'example.com',
      profileScope: 'different',
    });
    expect(verifySelectedChromeProfile('xiaohongshu', { homeDir, userDataDir })).toMatchObject({
      ok: false,
      code: 'profile_unavailable',
    });
    setSelectedChromeProfile({ ...settings, profileScope: 'scope-two' });
    expect(verifySelectedChromeProfile('xiaohongshu', settings)).toMatchObject({
      ok: false,
      code: 'profile_unavailable',
    });
  });

  it('persists only profile identifier metadata, refuses missing/invalid profiles, and never copies cookies', () => {
    expect(
      verifySelectedChromeProfile('xiaohongshu-visible-search', { homeDir, userDataDir }),
    ).toMatchObject({
      ok: false,
      code: 'profile_not_configured',
    });

    expect(() =>
      setSelectedChromeProfile({
        siteOrPluginId: 'xiaohongshu',
        profileDirectory: '../escape',
        homeDir,
        userDataDir,
      }),
    ).toThrow(/Invalid Chrome profile directory/);

    expect(() =>
      setSelectedChromeProfile({
        siteOrPluginId: 'xiaohongshu',
        profileDirectory: 'Profile 9',
        homeDir,
        userDataDir,
      }),
    ).toThrow(/does not exist/);

    const saved = setSelectedChromeProfile({
      siteOrPluginId: 'xiaohongshu-note-detail',
      profileDirectory: 'Profile 2',
      homeDir,
      userDataDir,
      now: () => Date.parse('2026-12-20T09:00:00.000Z'),
    });
    expect(saved).toEqual({
      site: 'xiaohongshu',
      selection: {
        profileDirectory: 'Profile 2',
        profileName: 'Research XHS',
        updatedAt: '2026-12-20T09:00:00.000Z',
      },
    });

    const persisted = fs.readFileSync(pluginProfilesPath(homeDir), 'utf8');
    expect(persisted).not.toContain('SECRET_COOKIE_BYTES');
    expect(persisted).not.toContain('SECRET_LOGIN_BYTES');
    expect(fs.readdirSync(homeDir)).toEqual(['plugin-profiles.json']);

    const verified = verifySelectedChromeProfile('xiaohongshu', { homeDir, userDataDir });
    expect(verified).toMatchObject({
      ok: true,
      site: 'xiaohongshu',
      profile: { directory: 'Profile 2', displayName: 'Research XHS' },
    });

    // Removing the profile directory causes verification to fail without silently falling back to Default.
    fs.rmSync(path.join(userDataDir, 'Profile 2'), { recursive: true, force: true });
    const afterRemoval = verifySelectedChromeProfile('xiaohongshu', { homeDir, userDataDir });
    expect(afterRemoval).toMatchObject({
      ok: false,
      code: 'profile_unavailable',
      profileDirectory: 'Profile 2',
    });

    // Clearing selection removes the entry cleanly.
    const cleared = setSelectedChromeProfile({
      siteOrPluginId: 'xiaohongshu',
      profileDirectory: null,
      homeDir,
      userDataDir,
    });
    expect(cleared.selection).toBeNull();
    expect(getSelectedChromeProfile('xiaohongshu', homeDir)).toBeNull();
  });
});
