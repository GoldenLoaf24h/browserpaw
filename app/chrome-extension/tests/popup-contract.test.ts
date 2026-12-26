import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const popupDir = path.resolve(__dirname, '../entrypoints/popup');
const appSource = fs.readFileSync(path.join(popupDir, 'App.vue'), 'utf8');
const cssSource = fs.readFileSync(path.join(popupDir, 'style.css'), 'utf8');
const motionSource = fs.readFileSync(path.resolve(popupDir, '../styles/motion.css'), 'utf8');
const connectionSource = fs.readFileSync(
  path.resolve(popupDir, '../../common/connection-status.ts'),
  'utf8',
);
const optionsDir = path.resolve(popupDir, '../options');
const optionsSource = [
  path.join(optionsDir, 'App.vue'),
  path.join(optionsDir, 'composables/useOptionsCenter.ts'),
  ...fs
    .readdirSync(path.join(optionsDir, 'components'))
    .filter((file) => file.endsWith('Tab.vue'))
    .sort()
    .map((file) => path.join(optionsDir, 'components', file)),
]
  .map((file) => fs.readFileSync(file, 'utf8'))
  .join('\n');
const i18nSource = fs.readFileSync(path.resolve(popupDir, '../../common/i18n.ts'), 'utf8');

describe('Extension popup v5.1 contract', () => {
  it('removes retired Jev UI, MCP wording, and the popup site-policy row', () => {
    expect(appSource).not.toMatch(/\bjev\b/i);
    expect(appSource).not.toMatch(/MCP on|MCP off/);
    expect(appSource).not.toMatch(/Site policy/);
    expect(appSource).not.toContain('preferences.sitePolicy');
    expect(appSource).not.toContain('brand-mark');
    expect(appSource).not.toContain('chrome_inspect_media');
    expect(appSource).not.toContain('scanPageResources');
    expect(appSource).not.toContain('popupResourcesTitle');
    expect(appSource).toContain("<h1>{{ t('appName') }}</h1>");
  });

  it('wires all active extension controls and storage keys', () => {
    expect(appSource).toContain('readAgentControl()');
    expect(appSource).toContain('agentControlEnabled');
    expect(appSource).toContain('agentCursorMode');
    expect(appSource).toContain('agentWindowMode');
    expect(appSource).toContain('!control.sessionPaused && !control.persistentPaused');
    expect(connectionSource).toContain('BACKGROUND_MESSAGE_TYPES.GET_SERVER_STATUS');
    expect(connectionSource).toContain('BACKGROUND_MESSAGE_TYPES.SERVER_STATUS_CHANGED');
    expect(appSource).toContain('checkExtensionVersionUpdate');
  });

  it('keeps setup guidance and the persistent-pause deep links', () => {
    expect(appSource).toContain('href="/options.html"');
    expect(appSource).toContain("t('setupGuide')");
    expect(appSource).toContain('href="/options.html#agent-control-settings"');
    expect(appSource).toContain("t('copyCommand')");
    expect(optionsSource).toContain('browserpaw setup');
    expect(optionsSource).toContain('browserpaw doctor --fix');
    expect(optionsSource).toContain('INSTALL.md');
  });

  it('preserves the Control and Site Policy anchors in Options', () => {
    expect(optionsSource).toContain('id="agent-control-settings"');
    expect(optionsSource).toContain('id="site-policy"');
    expect(optionsSource).toContain('normalizeAgentSitePolicy({ mode: policyMode.value, hosts })');
    expect(optionsSource).toContain('chrome.storage.local.set({ agentSitePolicy: policy })');
    expect(optionsSource).toContain("chrome.storage.local.remove('agentSitePolicy')");
    expect(optionsSource).toContain(':disabled="reading || saving || storageUnavailable"');
    expect(optionsSource).toContain('hostsCount');
    expect(optionsSource).toContain('id="agent-control-toggle"');
    expect(optionsSource).toContain("chrome.storage.session?.get('agentControlEnabled')");
    expect(optionsSource).toContain('chrome.storage.session.set({ agentControlEnabled: next })');
    expect(optionsSource).toContain('chrome.storage.onChanged.addListener(handleStorageChange)');
    expect(optionsSource).toContain('chrome.storage.onChanged.removeListener(handleStorageChange)');
  });

  it('uses the compact viewport and a three-column Apple footer', () => {
    expect(cssSource).toMatch(/body\s*\{\s*width:\s*224px/);
    expect(cssSource).not.toMatch(/(?:html|body)\s*\{[^}]*\bheight:\s*\d+px/);
    expect(cssSource).toMatch(/\.footer\s*\{[^}]*grid-template-columns:\s*1fr auto 1fr/);
    expect(cssSource).toContain('var(--motion-settle)');
    expect(motionSource).toMatch(/linear\(\s*0,\s*0?\.22\s+8%/);
    expect(cssSource).toContain('prefers-reduced-motion');
  });

  it('adds the animated Settings capsule and keeps the centered version inert', () => {
    expect(appSource).toContain('class="settings-btn"');
    expect(appSource).toContain('href="/options.html"');
    expect(appSource).toContain('target="_blank"');
    expect(appSource).toContain('rel="noopener noreferrer"');
    expect(appSource).toContain('<span v-else class="version">v{{ version }}</span>');
    expect(appSource).not.toMatch(/class="version"[^>]*title=/);
    expect(appSource).toContain('resolveReleaseUrl(result.releaseUrl)');
    expect(appSource).toContain("t('updateAvailable')");
    expect(i18nSource).toContain('Extension update available');
    expect(cssSource).toMatch(/\.settings-btn\s*\{[^}]*border-radius:\s*999px/);
    expect(cssSource).toMatch(/\.indicator\s*\{[^}]*transition:\s*transform/);
    expect(cssSource).toMatch(/\.knob\s*\{[^}]*transition:\s*transform/);
  });

  it('keeps the established control labels, cursor icon, and theming hooks', () => {
    expect(appSource).toContain("t('agentControl')");
    expect(appSource).toContain("t('agentCursor')");
    expect(appSource).toContain("t('windowMode')");
    expect(appSource).not.toContain('Browser access');
    expect(appSource).toContain('images/cursor-chat.png');
    expect(appSource).toContain("t('starGithub')");
    expect(cssSource).toContain(":root[data-theme='dark']");
    expect(cssSource).toMatch(/\.segments\s*\{[^}]*border-radius:\s*8px/);
    expect(cssSource).toContain("'SF Pro Text'");
    expect(cssSource).toMatch(/\.switch\.active\s*\{\s*background:\s*var\(--accent\)/);
    expect(cssSource).toMatch(
      /\.star\s+:is\(path,\s*polygon\)\s*\{[\s\S]*?fill:\s*var\(--star-fill\)/,
    );
  });
});
