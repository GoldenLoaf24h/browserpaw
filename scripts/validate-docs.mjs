import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Strips fenced code blocks (both backtick and tilde fences, tracking the fence
 * character and length) and inline code from markdown to avoid false-positive
 * links, headings, and anchors.
 */
export function stripFencedCodeBlocks(content) {
  const lines = content.split(/\r?\n/);
  const output = [];
  let fence = null;
  for (const line of lines) {
    if (fence) {
      const close = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        fence = null;
      }
      output.push('');
      continue;
    }
    const open = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      fence = { char: open[1][0], length: open[1].length };
      output.push('');
      continue;
    }
    output.push(line);
  }
  return output.join('\n');
}

export function stripCodeBlocks(content) {
  return stripFencedCodeBlocks(content).replace(/`[^`\n]+`/g, '');
}

function normalizeReferenceLabel(label) {
  return label.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function collectReferenceDefinitions(content) {
  const stripped = stripCodeBlocks(content);
  const definitions = new Map();
  const defRegex = /^[ \t]{0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))/gm;
  for (const match of stripped.matchAll(defRegex)) {
    const label = normalizeReferenceLabel(match[1]);
    if (!definitions.has(label)) {
      definitions.set(label, (match[2] || match[3] || '').trim());
    }
  }
  return definitions;
}

/**
 * Extracts GitHub-style heading anchors plus explicit HTML anchors from a
 * Markdown document.
 */
export function collectMarkdownAnchors(content) {
  // Keep inline code text in headings: GitHub slugifies `browserpaw` as
  // "browserpaw", not as an empty heading.
  const stripped = stripFencedCodeBlocks(content);
  const anchors = new Set();
  const slugger = (text) =>
    text
      .replace(/<[^>]+>/g, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s/g, '-');

  const seen = new Map();
  const addHeadingAnchor = (base) => {
    if (!base) return;
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  };

  for (const match of stripped.matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm)) {
    const anchor = slugger(match[1].replace(/[ \t]*\{#[^}]+\}[ \t]*$/, ''));
    addHeadingAnchor(anchor);
  }
  for (const match of stripped.matchAll(/<a\s+[^>]*(?:name|id)=["']([^"']+)["']/gi)) {
    anchors.add(match[1].toLowerCase());
  }
  return anchors;
}

/**
 * Extracts relative local markdown links from text.
 * Returns array of { raw, link, pathPart, hashPart }
 */
export function extractLocalLinks(content) {
  const stripped = stripCodeBlocks(content);
  const links = [];
  const mdRegex = /\[([^\]]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g;
  let match;
  while ((match = mdRegex.exec(stripped)) !== null) {
    const target = match[2].trim();
    if (isCandidateLocalLink(target)) {
      links.push(parseLinkTarget(target));
    }
  }

  const hrefRegex = /href=["']([^"']+)["']/g;
  while ((match = hrefRegex.exec(stripped)) !== null) {
    const target = match[1].trim();
    if (isCandidateLocalLink(target)) {
      links.push(parseLinkTarget(target));
    }
  }

  const definitions = collectReferenceDefinitions(stripped);
  const referenceRegex = /\[([^\]\n]*)\]\[([^\]\n]*)\]/g;
  while ((match = referenceRegex.exec(stripped)) !== null) {
    const label = normalizeReferenceLabel(match[2] || match[1]);
    const target = definitions.get(label);
    if (target === undefined) {
      links.push({
        raw: match[0],
        pathPart: '',
        hashPart: '',
        undefinedReference: label,
      });
    } else if (isCandidateLocalLink(target)) {
      links.push(parseLinkTarget(target));
    }
  }

  return links;
}

function isCandidateLocalLink(target) {
  if (!target) return false;
  if (/^(https?:|mailto:|chrome:|edge:|file:|vscode:|codex:)/i.test(target)) return false;
  return true;
}

function parseLinkTarget(target) {
  const hashIdx = target.indexOf('#');
  const pathPart = hashIdx !== -1 ? target.substring(0, hashIdx) : target;
  const hashPart = hashIdx !== -1 ? target.substring(hashIdx) : '';
  return { raw: target, pathPart, hashPart };
}

/**
 * Checks if target file exists relative to source file directory or repo root.
 */
export function resolveLocalLink(sourceFilePath, linkPath, repoRoot) {
  const ignoredConfigTargets = [
    'browserpaw.local.json',
    'claude_desktop_config.json',
    '.cursor/mcp.json',
    '.env',
  ];
  const basename = path.basename(linkPath);
  if (ignoredConfigTargets.includes(basename)) {
    return { exists: true, isIgnoredConfig: true };
  }

  if (linkPath.includes('.artifacts/') || linkPath.includes('.artifacts\\')) {
    return { exists: false, isArtifactLeak: true };
  }

  const sourceDir = path.dirname(sourceFilePath);
  const resolved = path.resolve(sourceDir, linkPath);
  const relativeTarget = path.relative(repoRoot, resolved);
  if (
    relativeTarget === '..' ||
    relativeTarget.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeTarget)
  ) {
    return { exists: false, resolvedPath: resolved };
  }

  if (fs.existsSync(resolved)) {
    return { exists: true, resolvedPath: resolved };
  }

  return { exists: false, resolvedPath: resolved };
}

/**
 * Verifies manifest versions, runtime version constants, and documentation examples.
 */
export function checkPackageVersions(repoRoot) {
  const results = { matched: true, versions: {}, errors: [] };
  const manifests = [
    { name: 'root', file: 'package.json' },
    { name: 'native-server', file: 'app/native-server/package.json' },
    { name: 'shared', file: 'packages/shared/package.json' },
    { name: 'chrome-extension', file: 'app/chrome-extension/package.json' },
    { name: 'portable-plugin', file: 'plugins/browserpaw/plugin.json' },
    { name: 'claude-plugin', file: 'plugins/browserpaw-claude/.claude-plugin/plugin.json' },
    { name: 'dsh-plugin', file: 'plugins/browserpaw-dsh/package.json' },
    { name: 'hermes-plugin', file: 'plugins/browserpaw-hermes/plugin.yaml', format: 'yaml' },
  ];

  let canonicalVersion = null;
  for (const m of manifests) {
    const fullPath = path.join(repoRoot, m.file);
    if (!fs.existsSync(fullPath)) {
      results.errors.push(`Manifest missing: ${m.file}`);
      results.matched = false;
      continue;
    }
    try {
      const content = fs.readFileSync(fullPath, 'utf8');
      const ver =
        m.format === 'yaml'
          ? content.match(/^version:\s*['"]?([^'"\s]+)['"]?\s*$/m)?.[1]
          : JSON.parse(content).version;
      if (typeof ver !== 'string' || !ver) throw new Error('missing version');
      results.versions[m.name] = ver;
      if (m.name === 'root') {
        canonicalVersion = ver;
      } else if (canonicalVersion && canonicalVersion !== ver) {
        results.matched = false;
        results.errors.push(
          `Version mismatch in ${m.file}: ${ver} != canonical ${canonicalVersion}`,
        );
      }
    } catch (err) {
      results.matched = false;
      results.errors.push(`Failed to parse ${m.file}: ${err.message}`);
    }
  }

  if (canonicalVersion) {
    const versionMatch = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(canonicalVersion);
    if (!versionMatch) {
      results.matched = false;
      results.errors.push(`Invalid canonical version: ${canonicalVersion}`);
    } else if (Number.parseInt(versionMatch[1], 10) > 9) {
      results.matched = false;
      results.errors.push(
        `Canonical version ${canonicalVersion} uses a double-digit major; keep MAJOR single-digit (0-9) per docs/VERSIONING.md`,
      );
    }

    const versionFile = 'packages/shared/src/version.ts';
    try {
      const source = fs.readFileSync(path.join(repoRoot, versionFile), 'utf8');
      for (const [constant, expected] of Object.entries({
        CURRENT_VERSION: canonicalVersion,
        LATEST_EXTENSION_VERSION: canonicalVersion,
        MIN_COMPATIBLE_EXTENSION_VERSION: '5.0.0',
      })) {
        const declaration = new RegExp(
          String.raw`^export const ${constant}[ \t]*=[ \t]*(['"])([^'"\r\n]+)\1;?[ \t]*(?://.*)?$`,
          'm',
        );
        const actual = source.match(declaration)?.[2];
        if (actual !== expected) {
          results.matched = false;
          results.errors.push(
            `Version mismatch in ${versionFile}: ${constant} is ${actual ?? 'missing a literal value'}, expected ${expected}`,
          );
        }
      }
    } catch (err) {
      results.matched = false;
      results.errors.push(`Failed to read ${versionFile}: ${err.message}`);
    }

    const dshManifestFile = 'plugins/browserpaw-dsh/package.json';
    const dshManifestPath = path.join(repoRoot, dshManifestFile);
    if (fs.existsSync(dshManifestPath)) {
      try {
        const dshManifest = JSON.parse(fs.readFileSync(dshManifestPath, 'utf8'));
        const dependency = dshManifest?.dependencies?.browserpaw;
        if (dependency !== `^${canonicalVersion}`) {
          results.matched = false;
          results.errors.push(
            `Version mismatch in ${dshManifestFile}: dependencies.browserpaw is ${dependency ?? 'missing'}, expected ^${canonicalVersion}`,
          );
        }
      } catch (err) {
        results.matched = false;
        results.errors.push(`Failed to parse ${dshManifestFile}: ${err.message}`);
      }
    }

    const catalogFile = 'skills/browserpaw/assets/marketplace/catalog.json';
    const catalogPath = path.join(repoRoot, catalogFile);
    if (!fs.existsSync(catalogPath)) {
      results.matched = false;
      results.errors.push(`Marketplace catalog missing: ${catalogFile}`);
    } else {
      try {
        const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
        if (catalog?.appVersion !== canonicalVersion) {
          results.matched = false;
          results.errors.push(
            `Version mismatch in ${catalogFile}: appVersion is ${catalog?.appVersion ?? 'missing'}, expected ${canonicalVersion}`,
          );
        }
        const entries = Array.isArray(catalog?.plugins) ? catalog.plugins : [];
        for (const entry of entries) {
          const pluginVersionMatch =
            typeof entry?.version === 'string'
              ? /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(entry.version)
              : null;
          if (!pluginVersionMatch) {
            results.matched = false;
            results.errors.push(
              `Invalid version in ${catalogFile}: plugin ${entry?.id ?? '<unknown>'} version is ${entry?.version ?? 'missing'}, expected semantic version X.Y.Z`,
            );
          } else if (Number.parseInt(pluginVersionMatch[1], 10) > 9) {
            results.matched = false;
            results.errors.push(
              `Invalid version in ${catalogFile}: plugin ${entry?.id ?? '<unknown>'} version ${entry.version} uses a double-digit major; keep MAJOR single-digit (0-9) per docs/VERSIONING.md`,
            );
          }
        }
      } catch (err) {
        results.matched = false;
        results.errors.push(`Failed to parse ${catalogFile}: ${err.message}`);
      }
    }

    const pluginReadmes = [
      'plugins/browserpaw-claude/README.md',
      'plugins/browserpaw-dsh/README.md',
      'plugins/browserpaw-hermes/README.md',
    ];
    for (const file of ['README.md', 'README.zh-CN.md', 'INSTALL.md', ...pluginReadmes]) {
      const fullPath = path.join(repoRoot, file);
      const isPluginReadme = pluginReadmes.includes(file);
      if (!fs.existsSync(fullPath)) {
        if (isPluginReadme) {
          results.matched = false;
          results.errors.push(`Plugin README missing: ${file}`);
        }
        continue;
      }
      const content = fs.readFileSync(fullPath, 'utf8');
      if (isPluginReadme) {
        const introduction = content.split(/\r?\n\r?\n/, 2)[1] ?? '';
        const advertised = introduction.match(/\bv(\d+\.\d+\.\d+(?:-[\da-z.-]+)?)\b/i)?.[1];
        if (advertised !== canonicalVersion) {
          results.matched = false;
          results.errors.push(
            `Version mismatch in ${file}: advertised version ${advertised ?? 'missing'}, expected ${canonicalVersion}`,
          );
        }
      }
      for (const match of content.matchAll(
        /\b(?:dsh-)?browserpaw(?:@(\d+\.\d+\.\d+(?:-[\da-z.-]+)?)|-(\d+\.\d+\.\d+(?:-[\da-z.-]+)?)\.tgz)\b|`dependencies\.browserpaw`[^\r\n]*?`\^([^`\s]+)`/gi,
      )) {
        if ((match[1] ?? match[2] ?? match[3]) !== canonicalVersion) {
          results.matched = false;
          results.errors.push(
            `Stale install example in ${file}: ${match[0]}; expected version ${canonicalVersion}`,
          );
        }
      }
    }
  }
  results.canonicalVersion = canonicalVersion;
  return results;
}

/**
 * Checks that git tags have corresponding release files.
 */
export function checkTagReleaseRecords(repoRoot) {
  const results = { valid: true, missingRecords: [], tagCount: 0, error: null };
  let tags = [];
  try {
    tags = execSync('git tag -l', { cwd: repoRoot, encoding: 'utf8' })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
  } catch (err) {
    results.valid = false;
    results.error = `git tag query failed: ${err.message}`;
    return results;
  }

  results.tagCount = tags.length;
  if (tags.length === 0) {
    return results;
  }

  const releasesDir = path.join(repoRoot, 'docs', 'releases');
  for (const tag of tags) {
    const recordFile = path.join(releasesDir, `${tag}.md`);
    if (!fs.existsSync(recordFile)) {
      results.valid = false;
      results.missingRecords.push(tag);
    }
  }

  return results;
}

/**
 * Checks docs/README.md index coverage for canonical active documentation.
 */
export function checkDocsIndexCoverage(repoRoot) {
  const indexFile = path.join(repoRoot, 'docs', 'README.md');
  const results = { valid: true, missingEntries: [] };
  if (!fs.existsSync(indexFile)) {
    return { valid: false, missingEntries: ['docs/README.md missing'] };
  }

  const content = fs.readFileSync(indexFile, 'utf8');
  const requiredEntries = [
    'QUALITY.md',
    'DOCUMENTATION.md',
    'COMMANDS.md',
    'TROUBLESHOOTING.md',
    'CONTRIBUTING.md',
    'releases/README.md',
  ];

  for (const entry of requiredEntries) {
    if (!content.includes(entry)) {
      results.valid = false;
      results.missingEntries.push(entry);
    }
  }

  return results;
}

/**
 * Discovers markdown files tracked or untracked in git.
 */
export function getActiveMarkdownFiles(repoRoot) {
  let tracked = [];
  try {
    const raw = execSync('git ls-files -z --cached --others --exclude-standard', {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    tracked = raw.split('\0').filter((f) => /\.md$/i.test(f));
  } catch (err) {
    throw new Error(`Failed to discover repository markdown files: ${err.message}`);
  }

  const uniqueFiles = Array.from(new Set(tracked));
  return uniqueFiles.filter((file) => {
    if (!fs.existsSync(path.join(repoRoot, file))) return false;
    const normalized = file.replace(/\\/g, '/');
    if (normalized.startsWith('docs/archive/') && !normalized.endsWith('README.md')) {
      return false;
    }
    if (normalized.startsWith('research/')) {
      return false;
    }
    return true;
  });
}

/**
 * Checks markdown file text integrity (illegal control characters, literal escaped newlines, and unexpected CJK in English docs).
 */
export function checkTextIntegrity(relPath, content) {
  const issues = [];
  let hasIllegalControlChars = false;
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      hasIllegalControlChars = true;
      break;
    }
  }
  if (hasIllegalControlChars) {
    issues.push('Contains illegal ASCII control characters');
  }

  const realLines = content.split(/\r?\n/).length;
  const literalSlashNCount = content.split('\\n').length - 1;
  if (literalSlashNCount > 5 && realLines < 10) {
    issues.push('Unexpanded literal newline escapes detected');
  }

  const normalized = relPath.replace(/\\/g, '/');
  const isEnDoc =
    !normalized.endsWith('.zh-CN.md') &&
    !normalized.startsWith('docs/archive/') &&
    !normalized.startsWith('research/') &&
    !normalized.startsWith('.agents/');

  if (isEnDoc) {
    const stripped = stripCodeBlocks(content);
    if (/[\u4e00-\u9fff]/.test(stripped)) {
      issues.push('Unexpected Chinese characters in canonical English documentation');
    }
  }

  return issues;
}

/**
 * Full documentation audit runner.
 */
export function validateDocs(repoRoot) {
  const root = repoRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const report = {
    valid: true,
    brokenLinks: [],
    textIssues: [],
    packageVersionResult: null,
    tagRecordsResult: null,
    indexCoverageResult: null,
    totalFilesChecked: 0,
    totalLinksChecked: 0,
  };

  report.packageVersionResult = checkPackageVersions(root);
  if (!report.packageVersionResult.matched) {
    report.valid = false;
  }

  const currentVer = report.packageVersionResult.canonicalVersion;
  if (currentVer) {
    const verFile = path.join(root, 'docs', 'releases', `v${currentVer}.md`);
    if (!fs.existsSync(verFile)) {
      report.valid = false;
      report.brokenLinks.push({
        source: 'package.json',
        link: `docs/releases/v${currentVer}.md`,
        reason: `Missing version record for active package version ${currentVer}`,
      });
    }
  }

  report.tagRecordsResult = checkTagReleaseRecords(root);
  if (!report.tagRecordsResult.valid) {
    report.valid = false;
  }

  report.indexCoverageResult = checkDocsIndexCoverage(root);
  if (!report.indexCoverageResult.valid) {
    report.valid = false;
  }

  const activeFiles = getActiveMarkdownFiles(root);
  report.totalFilesChecked = activeFiles.length;

  for (const relFile of activeFiles) {
    const fullPath = path.join(root, relFile);
    if (!fs.existsSync(fullPath)) continue;
    const content = fs.readFileSync(fullPath, 'utf8');

    const textProblems = checkTextIntegrity(relFile, content);
    for (const prob of textProblems) {
      report.valid = false;
      report.textIssues.push({ source: relFile, issue: prob });
    }

    const links = extractLocalLinks(content);
    report.totalLinksChecked += links.length;

    for (const item of links) {
      if (item.undefinedReference) {
        report.valid = false;
        report.brokenLinks.push({
          source: relFile,
          link: item.raw,
          reason: `Undefined reference-style link: [${item.undefinedReference}]`,
        });
        continue;
      }
      let resolvedPath = fullPath;
      if (item.pathPart) {
        const res = resolveLocalLink(fullPath, item.pathPart, root);
        if (!res.exists) {
          report.valid = false;
          report.brokenLinks.push({
            source: relFile,
            link: item.raw,
            resolvedTarget: res.resolvedPath,
            reason: res.isArtifactLeak ? 'Ephemeral artifact leak' : 'Target file does not exist',
          });
          continue;
        }
        resolvedPath = res.resolvedPath || fullPath;
      } else if (!item.hashPart) {
        continue;
      }
      if (item.hashPart && resolvedPath && /\.md$/i.test(resolvedPath)) {
        let anchor;
        try {
          anchor = decodeURIComponent(item.hashPart.slice(1)).toLowerCase();
        } catch {
          anchor = item.hashPart.slice(1).toLowerCase();
        }
        if (!anchor) continue;
        let anchors;
        try {
          anchors = collectMarkdownAnchors(fs.readFileSync(resolvedPath, 'utf8'));
        } catch {
          continue;
        }
        if (!anchors.has(anchor)) {
          report.valid = false;
          report.brokenLinks.push({
            source: relFile,
            link: item.raw,
            resolvedTarget: resolvedPath,
            reason: `Missing anchor "#${anchor}" in target Markdown`,
          });
        }
      }
    }
  }

  return report;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  if (process.argv.length > 2) {
    console.error('❌ Error: validate-docs does not accept extra arguments.');
    process.exit(1);
  }

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  console.log('🔍 Running BrowserPaw Documentation Governance Validator...');
  const report = validateDocs(repoRoot);

  console.log(`📦 Active markdown files scanned: ${report.totalFilesChecked}`);
  console.log(`🔗 Local links verified: ${report.totalLinksChecked}`);
  console.log(`🏷️  Local git tags verified: ${report.tagRecordsResult?.tagCount || 0}`);
  console.log(
    `🔢 Package version consistency: ${report.packageVersionResult?.matched ? '✅ PASS (' + report.packageVersionResult.canonicalVersion + ')' : '❌ FAIL'}`,
  );
  console.log(
    `📑 Docs index coverage: ${report.indexCoverageResult?.valid ? '✅ PASS' : '❌ FAIL'}`,
  );

  if (report.brokenLinks.length > 0) {
    console.error('\n❌ Broken Links Found:');
    for (const err of report.brokenLinks) {
      console.error(`   - [${err.source}] -> "${err.link}" (${err.reason})`);
    }
  }

  if (report.textIssues.length > 0) {
    console.error('\n❌ Text Integrity Issues Found:');
    for (const err of report.textIssues) {
      console.error(`   - [${err.source}] ${err.issue}`);
    }
  }

  if (report.packageVersionResult?.errors?.length > 0) {
    console.error('\n❌ Package Version Errors:');
    for (const err of report.packageVersionResult.errors) {
      console.error(`   - ${err}`);
    }
  }

  if (report.tagRecordsResult?.missingRecords?.length > 0) {
    console.error('\n❌ Missing Tag Release Records:');
    for (const tag of report.tagRecordsResult.missingRecords) {
      console.error(`   - ${tag} (missing docs/releases/${tag}.md)`);
    }
  }

  if (!report.valid) {
    console.error('\n❌ Documentation validation failed.');
    process.exit(1);
  } else {
    console.log('\n✅ All documentation governance gates passed.');
  }
}
