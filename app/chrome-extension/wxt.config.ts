import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { config } from 'dotenv';
import { resolve } from 'path';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Icons from 'unplugin-icons/vite';
import Components from 'unplugin-vue-components/vite';
import IconsResolver from 'unplugin-icons/resolver';
import { createBuildInfo, writeBuildProvenance } from '../../scripts/extension-artifacts.mjs';

config({ path: resolve(process.cwd(), '.env') });
config({ path: resolve(process.cwd(), '.env.local') });

const CHROME_EXTENSION_KEY =
  process.env.CHROME_EXTENSION_KEY ??
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAjeRNSo9KPde+/H7G9RyKcjZsPTRC3sBfdTRHndgSIFJaeM5WDZRF5xgEmkeW66x6oEr4IeOcWNMbIL8Z33c4kX3PzObV6GyhiaISwSJLfBL3awnFJ1+sQj4lPcAiwpC3ppTTXX7teuDGp0tmxGQlZVS/zHDJqa4xW9AUd02JkCgQ3NLVAzlAwFaqEkNteG1A7SKNExfrVmdm6BAy0HSNFgmgvM76CRP/kUWl9vYOsQHKslCBC56WnUTKAsGaNE7RCKmLIH12LfCMwE7fXkK81Jar7iltUGm8AXUwRL0XJay1+6XqMwgqb4NPF1P4aAKoeNb4kWb1QkDhf1UG/wNaawIDAQAB';
const repoRoot = resolve(__dirname, '../..');

/**
 * Deterministic identity for the injected in-page engine. Hashing the engine
 * sources means an edit to any entrypoint invalidates the namespace cached in
 * an already-open tab on the next injection; no manual version bump is needed.
 */
function computeInPageEngineVersion(): string {
  const extensionRoot = __dirname;
  const files = new Set([
    'entrypoints/inpage-engine.ts',
    'entrypoints/background/tools/browser/dom-indexer.ts',
    'entrypoints/background/tools/browser/fast-snapshot.ts',
    'utils/action-watchdog.ts',
    'utils/document-observation-cache.ts',
  ]);
  const domIndexerDir = resolve(extensionRoot, 'entrypoints/background/tools/browser/dom-indexer');
  for (const name of readdirSync(domIndexerDir).sort()) {
    if (name.endsWith('.ts')) {
      files.add(`entrypoints/background/tools/browser/dom-indexer/${name}`);
    }
  }
  const hash = createHash('sha256');
  for (const relativePath of [...files].sort()) {
    hash.update(relativePath);
    hash.update('\0');
    hash.update(readFileSync(resolve(extensionRoot, relativePath)));
    hash.update('\0');
  }
  return `inpage-${hash.digest('hex').slice(0, 16)}`;
}

function resolveInPageEngineVersion(): string {
  try {
    return computeInPageEngineVersion();
  } catch {
    // Keep builds usable when a source file is temporarily unavailable (for
    // example a partial checkout); the define still changes with the build id.
    return `inpage-${
      createBuildInfo({
        repoRoot,
        extensionKey: CHROME_EXTENSION_KEY,
        buildMode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
      }).buildId
    }`;
  }
}

const inPageEngineVersion = resolveInPageEngineVersion();

// See https://wxt.dev/api/config.html
export default defineConfig({
  modules: ['@wxt-dev/module-vue'],
  hooks: {
    'build:publicAssets': (_wxt, files) => {
      for (let index = files.length - 1; index >= 0; index--) {
        if (/\.md$/i.test(files[index].relativeDest)) files.splice(index, 1);
      }
    },
    'build:done': async (wxt) => {
      const manifest = JSON.parse(
        readFileSync(resolve(wxt.config.outDir, 'manifest.json'), 'utf8'),
      );
      writeBuildProvenance(
        wxt.config.outDir,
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
    key: CHROME_EXTENSION_KEY,
    name: 'browserpaw',
    description: 'Control your own browser with Agent.',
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
        "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; style-src 'self'; img-src 'self' data: blob:;",
    },
  },
  vite: (env) => ({
    define: {
      __BROWSERPAW_BUILD_ID__: JSON.stringify(
        createBuildInfo({
          repoRoot,
          extensionKey: CHROME_EXTENSION_KEY,
          buildMode: env.mode === 'production' ? 'production' : 'development',
        }).buildId,
      ),
      __BROWSERPAW_INPAGE_ENGINE_VERSION__: JSON.stringify(inPageEngineVersion),
    },
    plugins: [
      // TailwindCSS v4 Vite plugin – no PostCSS config required
      tailwindcss(),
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
            src: 'inject-scripts/*.js',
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
      // Target ES6 compatibility for build outputs
      target: 'es2015',
      // Generate sourcemaps in non-production environments
      sourcemap: env.mode !== 'production',
      // Disable gzip size reporting to prevent slow compression on large bundles
      reportCompressedSize: false,
      // Warn when chunk size exceeds 1500kb
      chunkSizeWarningLimit: 1500,
      minify: false,
    },
  }),
});
