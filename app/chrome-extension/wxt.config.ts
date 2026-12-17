import { defineConfig } from 'wxt';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { config } from 'dotenv';
import { resolve } from 'path';
import { copyFileSync, readFileSync } from 'node:fs';
import Icons from 'unplugin-icons/vite';
import Components from 'unplugin-vue-components/vite';
import IconsResolver from 'unplugin-icons/resolver';
import { createBuildInfo, writeBuildProvenance } from '../../scripts/extension-artifacts.mjs';

config({ path: resolve(process.cwd(), '.env') });
config({ path: resolve(process.cwd(), '.env.local') });

const CHROME_EXTENSION_KEY =
  process.env.CHROME_EXTENSION_KEY ??
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAjeRNSo9KPde+/H7G9RyKcjZsPTRC3sBfdTRHndgSIFJaeM5WDZRF5xgEmkeW66x6oEr4IeOcWNMbIL8Z33c4kX3PzObV6GyhiaISwSJLfBL3awnFJ1+sQj4lPcAiwpC3ppTTXX7teuDGp0tmxGQlZVS/zHDJqa4xW9AUd02JkCgQ3NLVAzlAwFaqEkNteG1A7SKNExfrVmdm6BAy0HSNFgmgvM76CRP/kUWl9vYOsQHKslCBC56WnUTKAsGaNE7RCKmLIH12LfCMwE7fXkK81Jar7iltUGm8AXUwRL0XJay1+6XqMwgqb4NPF1P4aAKoeNb4kWb1QkDhf1UG/wNaawIDAQAB';
const IS_CWS_BUILD = process.env.BROWSERPAW_CWS_BUILD === '1';
const IS_EDGE_BUILD = process.env.BROWSERPAW_EDGE_BUILD === '1';
if (IS_CWS_BUILD && IS_EDGE_BUILD) {
  throw new Error('Set only one of BROWSERPAW_CWS_BUILD or BROWSERPAW_EDGE_BUILD.');
}
const IS_STORE_BUILD = IS_CWS_BUILD || IS_EDGE_BUILD;
const CWS_MANIFEST_DESCRIPTION =
  'Local AI agent bridge for Chrome: automate tabs, inspect pages, run read-only workflows, and control site access locally.';
const EDGE_MANIFEST_DESCRIPTION =
  'Local AI agent bridge for Microsoft Edge: automate tabs, inspect pages, run read-only workflows, and control site access locally.';
const repoRoot = resolve(__dirname, '../..');

function buildDefines(mode: string) {
  const { buildId, identityHash } = createBuildInfo({
    repoRoot,
    extensionKey: IS_STORE_BUILD ? '' : CHROME_EXTENSION_KEY,
    buildMode: mode === 'production' ? 'production' : 'development',
  });
  return {
    __BROWSERPAW_BUILD_ID__: JSON.stringify(buildId),
    __BROWSERPAW_INPAGE_ENGINE_VERSION__: JSON.stringify(`inpage-${identityHash.slice(0, 16)}`),
    __BROWSERPAW_CWS_BUILD__: JSON.stringify(IS_STORE_BUILD),
  };
}

// See https://wxt.dev/api/config.html
export default defineConfig({
  ...(IS_STORE_BUILD ? { outDir: IS_EDGE_BUILD ? '.wxt/edge-output' : '.wxt/cws-output' } : {}),
  modules: ['@wxt-dev/module-vue'],
  hooks: {
    'vite:build:extendConfig': (_entrypoints, config) => {
      config.define = { ...config.define, ...buildDefines(config.mode ?? 'production') };
    },
    'vite:devServer:extendConfig': (config) => {
      config.define = { ...config.define, ...buildDefines(config.mode ?? 'development') };
    },
    'entrypoints:resolved': (wxt, entrypoints) => {
      const helper = entrypoints.find((entry) => entry.name === 'accessibility-tree-helper');
      if (helper) helper.outputDir = resolve(wxt.config.outDir, 'inject-scripts');
    },
    'build:publicAssets': (_wxt, files) => {
      for (let index = files.length - 1; index >= 0; index--) {
        if (/\.md$/i.test(files[index].relativeDest)) files.splice(index, 1);
      }
    },
    'build:done': (wxt) => {
      const { outDir } = wxt.config;
      copyFileSync(resolve(__dirname, 'LICENSE'), resolve(outDir, 'LICENSE'));
      copyFileSync(resolve(repoRoot, 'NOTICE'), resolve(outDir, 'NOTICE'));
      if (IS_STORE_BUILD) return;
      const manifest = JSON.parse(readFileSync(resolve(outDir, 'manifest.json'), 'utf8'));
      writeBuildProvenance(
        outDir,
        createBuildInfo({
          repoRoot,
          extensionKey: manifest.key,
          buildMode: wxt.config.mode === 'production' ? 'production' : 'development',
        }),
      );
    },
  },
  webExt: {
    // Option 1: Disable auto-open (recommended)
    disabled: true,

    // Option 2: To enable auto-open with existing profile, uncomment below
    // chromiumArgs: [
    //   '--user-data-dir=' + homedir() + (process.platform === 'darwin'
    //     ? '/Library/Application Support/Google/Chrome'
    //     : process.platform === 'win32'
    //     ? '/AppData/Local/Google/Chrome/User Data'
    //     : '/.config/google-chrome'),
    //   '--remote-debugging-port=9222',
    // ],
  },
  manifest: {
    // Use environment variable for the key, fallback to undefined if not set
    ...(IS_STORE_BUILD ? {} : { key: CHROME_EXTENSION_KEY }),
    name: IS_STORE_BUILD ? 'BrowserPaw' : 'browserpaw',
    description: IS_EDGE_BUILD
      ? EDGE_MANIFEST_DESCRIPTION
      : IS_CWS_BUILD
        ? CWS_MANIFEST_DESCRIPTION
        : 'Control your own browser with Agent.',
    permissions: [
      'nativeMessaging',
      'tabs',
      'scripting',
      'downloads',
      'webRequest',
      'webNavigation',
      'debugger',
      'storage',
      'tabGroups',
      'history',
      'bookmarks',
      'favicon',
      'cookies',
      'alarms',
    ],
    host_permissions: ['<all_urls>'],
    action: {
      default_popup: 'popup.html',
      default_title: 'BrowserPaw',
      default_icon: {
        '16': 'icon/16.png',
        '32': 'icon/32.png',
        '48': 'icon/48.png',
        '128': 'icon/128.png',
      },
    },
    web_accessible_resources: [
      {
        resources: ['/images/cursor-chat.png'],
        matches: ['<all_urls>'],
      },
    ],
    content_security_policy: {
      // S1: 'unsafe-inline' removed from style-src - the built popup uses an
      // external stylesheet (assets/*.css) and Vue patches style via
      // CSSOM (style.setProperty), which does not need inline style elements.
      extension_pages:
        "script-src 'self'; object-src 'self'; style-src 'self'; img-src 'self' data: blob:;",
    },
  },
  vite: (env) => ({
    plugins: [
      // Auto-register SVG icons as Vue components; all icons are bundled locally
      Components({
        dts: false,
        resolvers: [IconsResolver({ prefix: 'i', enabledCollections: ['lucide', 'mdi', 'ri'] })],
      }) as any,
      Icons({ compiler: 'vue3', autoInstall: false }) as any,
      // Ensure static assets are available as early as possible to avoid race conditions in dev
      // Copy inject-scripts into the build output before other steps
      viteStaticCopy({
        targets: [
          {
            src: ['inject-scripts/*.js', '!inject-scripts/accessibility-tree-helper.js'],
            dest: 'inject-scripts',
          },
        ],
        // Use writeBundle so outDir exists for dev and prod
        hook: 'writeBundle',
        // Enable watch so changes to these files are reflected during dev
        watch: {
          // Use default patterns inferred from targets; explicit true enables watching
          // Vite plugin will watch src patterns and re-copy on change
        } as any,
      }) as any,
    ],
    build: {
      target: 'es2022',
      // Generate sourcemaps in non-production environments
      sourcemap: env.mode !== 'production',
      // Disable gzip size reporting to prevent slow compression on large bundles
      reportCompressedSize: false,
      // Warn when chunk size exceeds 1500kb
      chunkSizeWarningLimit: 1500,
      minify: env.mode === 'production' ? 'esbuild' : false,
    },
  }),
});
