import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export function packCodexDesktop(destination = path.join(root, '.artifacts', 'codex-desktop')) {
  const command = 'node "${PLUGIN_ROOT}/hooks/agent-phase.mjs"';
  const hooks = {
    ...Object.fromEntries(
      ['PreToolUse', 'PermissionRequest', 'PostToolUse'].map((name) => [
        name,
        [{ matcher: '^Bash$', hooks: [{ type: 'command', command, timeout: 2 }] }],
      ]),
    ),
    ...Object.fromEntries(
      ['Stop', 'SessionEnd'].map((name) => [
        name,
        [{ hooks: [{ type: 'command', command, timeout: 2 }] }],
      ]),
    ),
  };
  fs.mkdirSync(destination, { recursive: true });
  const output = fs.mkdtempSync(path.join(destination, 'browserpaw-'));
  const plugin = path.join(output, 'plugins/browserpaw');
  const source = path.join(root, 'plugins/browserpaw');
  const catalog = '.agents/plugins/marketplace.json';
  const marketplace = JSON.parse(fs.readFileSync(path.join(root, catalog), 'utf8'));
  marketplace.name = 'browserpaw-desktop';
  marketplace.interface.displayName = 'BrowserPaw Desktop';
  fs.mkdirSync(path.join(output, '.agents/plugins'), { recursive: true });
  fs.writeFileSync(path.join(output, catalog), JSON.stringify(marketplace, null, 2) + '\n');
  const portable = JSON.parse(fs.readFileSync(path.join(source, 'plugin.json'), 'utf8'));
  const desktop = {
    name: portable.name,
    version: portable.version,
    description: portable.description,
    author: portable.author,
    license: portable.license,
    homepage: portable.homepage,
    repository: portable.repository,
    keywords: portable.keywords,
    interface: portable.extensions['com.openai'].interface,
    skills: './skills/',
    hooks: './hooks/hooks.json',
  };
  const manifestDir = path.join(plugin, '.codex-plugin');
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, 'plugin.json'), JSON.stringify(desktop, null, 2) + '\n');
  fs.copyFileSync(
    path.join(root, 'docs/development/CODEX-DESKTOP.md'),
    path.join(plugin, 'README.md'),
  );
  for (const name of ['assets', 'skills']) {
    fs.cpSync(path.join(source, name), path.join(plugin, name), {
      recursive: true,
      filter(entry) {
        if (fs.lstatSync(entry).isSymbolicLink())
          throw new Error('Symlinks are not allowed in a desktop plugin.');
        return !['AGENTS.md', 'node_modules', '.git', 'tests', '__pycache__'].includes(
          path.basename(entry),
        );
      },
    });
  }
  const hooksDir = path.join(plugin, 'hooks');
  fs.mkdirSync(hooksDir);
  fs.writeFileSync(path.join(hooksDir, 'hooks.json'), JSON.stringify({ hooks }, null, 2) + '\n');
  fs.copyFileSync(
    path.join(root, 'scripts/templates/agent-phase.mjs'),
    path.join(hooksDir, 'agent-phase.mjs'),
  );
  return output;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  console.log('Local Codex desktop marketplace: ' + packCodexDesktop());
}
