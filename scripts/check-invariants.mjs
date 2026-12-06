import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const repoRoot = path.resolve(__dirname, '..');

const DIRECT_EXECUTE_SCRIPT_ALLOWLIST = new Set([
  'app/chrome-extension/entrypoints/background/tools/base-browser.ts',
  'app/chrome-extension/entrypoints/background/tools/browser/browser-data.ts',
  'app/chrome-extension/entrypoints/background/tools/browser/in-page-engine.ts',
  'app/chrome-extension/entrypoints/background/tools/browser/javascript.ts',
  'app/chrome-extension/entrypoints/background/tools/browser/page.ts',
  'app/chrome-extension/entrypoints/background/tools/browser/tab-favicon.ts',
  'app/chrome-extension/utils/frame-coordinates.ts',
  'app/chrome-extension/utils/screenshot-validity.ts',
]);

const MESSAGE_LISTENER_TAB_EXCEPTION_ALLOWLIST = new Set([
  'app/chrome-extension/entrypoints/background/native-host.ts',
  'app/chrome-extension/entrypoints/background/tools/browser/agent-cursor.ts',
  'app/chrome-extension/entrypoints/agent-cursor.content.ts',
]);

const NATIVE_STDOUT_ALLOWLIST = new Set([
  'app/native-server/src/command-client.ts',
  'app/native-server/src/native-messaging-host.ts',
  'app/native-server/src/stdout-guard.ts',
  'app/native-server/src/scripts/build.ts',
]);

const NODE_BUILTINS = new Set([
  'assert',
  'buffer',
  'child_process',
  'cluster',
  'crypto',
  'dgram',
  'dns',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'querystring',
  'readline',
  'stream',
  'timers',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
]);

const SHARED_FORBIDDEN_GLOBALS = new Set(['chrome', 'window', 'document', 'process']);

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.output' ||
      entry.name === '.wxt' ||
      entry.name === '.git'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

function relPath(root, filePath) {
  return path.relative(root, filePath).replace(/\\/g, '/');
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function collectBindingNames(nameNode, targetSet) {
  if (!nameNode) return;
  if (ts.isIdentifier(nameNode)) {
    targetSet.add(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const element of nameNode.elements) {
      if (ts.isBindingElement(element)) {
        collectBindingNames(element.name, targetSet);
      }
    }
  }
}

function collectModuleLevelBindings(sf) {
  const names = new Set();
  const funcDecls = new Map();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      if (stmt.importClause.isTypeOnly) continue;
      if (stmt.importClause.name) names.add(stmt.importClause.name.text);
      const bindings = stmt.importClause.namedBindings;
      if (bindings) {
        if (ts.isNamespaceImport(bindings)) {
          names.add(bindings.name.text);
        } else if (ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            if (!spec.isTypeOnly) names.add(spec.name.text);
          }
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, names);
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          funcDecls.set(decl.name.text, decl.initializer);
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      names.add(stmt.name.text);
      funcDecls.set(stmt.name.text, stmt);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      names.add(stmt.name.text);
    } else if (ts.isEnumDeclaration(stmt)) {
      names.add(stmt.name.text);
    }
  }
  return { names, funcDecls };
}

function isTypePosition(node) {
  let cur = node;
  while (cur.parent) {
    const p = cur.parent;
    if (
      ts.isTypeNode(p) ||
      ts.isTypeAliasDeclaration(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isTypeParameterDeclaration(p) ||
      ts.isHeritageClause(p)
    ) {
      return true;
    }
    if (ts.isAsExpression(p) && p.type === cur) return true;
    if (ts.isTypeAssertionExpression(p) && p.type === cur) return true;
    if (ts.isSatisfiesExpression?.(p) && p.type === cur) return true;
    cur = p;
  }
  return false;
}

function isNonValueIdentifier(node) {
  const p = node.parent;
  if (!p) return true;
  if (isTypePosition(node)) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return true;
  if (ts.isPropertyAssignment(p) && p.name === node) return true;
  if (ts.isMethodDeclaration(p) && p.name === node) return true;
  if (ts.isPropertyDeclaration(p) && p.name === node) return true;
  if (ts.isGetAccessorDeclaration(p) && p.name === node) return true;
  if (ts.isSetAccessorDeclaration(p) && p.name === node) return true;
  if (ts.isBindingElement(p) && p.propertyName === node) return true;
  if (ts.isVariableDeclaration(p) && p.name === node) return true;
  if (ts.isParameter(p) && p.name === node) return true;
  if (ts.isFunctionDeclaration(p) && p.name === node) return true;
  if (ts.isFunctionExpression(p) && p.name === node) return true;
  if (ts.isClassDeclaration(p) && p.name === node) return true;
  if (ts.isClassExpression(p) && p.name === node) return true;
  if (ts.isLabeledStatement(p) && p.label === node) return true;
  if ((ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === node) return true;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true;
  if (ts.isExportSpecifier(p)) return true;
  if (ts.isQualifiedName(p)) return true;
  return false;
}

function collectImmediateScopeDecls(container, target) {
  function scanStmtList(statements) {
    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        target.add(stmt.name.text);
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        target.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          collectBindingNames(decl.name, target);
        }
      }
    }
  }

  function scanVarHoisted(node) {
    if (
      node !== container &&
      (ts.isFunctionLike(node) || ts.isClassLike(node))
    ) {
      return;
    }
    if (ts.isVariableDeclarationList(node) && !(node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))) {
      for (const decl of node.declarations) {
        collectBindingNames(decl.name, target);
      }
    }
    ts.forEachChild(node, scanVarHoisted);
  }

  if (ts.isFunctionLike(container)) {
    if (container.name && ts.isIdentifier(container.name)) {
      target.add(container.name.text);
    }
    for (const param of container.parameters) {
      collectBindingNames(param.name, target);
    }
    if (container.body && ts.isBlock(container.body)) {
      scanStmtList(container.body.statements);
      scanVarHoisted(container.body);
    }
  } else if (ts.isBlock(container)) {
    scanStmtList(container.statements);
  } else if (ts.isCaseClause(container) || ts.isDefaultClause(container)) {
    scanStmtList(container.statements);
  } else if (ts.isCatchClause(container) && container.variableDeclaration) {
    collectBindingNames(container.variableDeclaration.name, target);
  } else if (
    (ts.isForStatement(container) ||
      ts.isForInStatement(container) ||
      ts.isForOfStatement(container)) &&
    container.initializer &&
    ts.isVariableDeclarationList(container.initializer)
  ) {
    for (const decl of container.initializer.declarations) {
      collectBindingNames(decl.name, target);
    }
  }
}

function analyzeInjectedFunction(sf, fileRel, funcNode, outerBindings, violations) {
  const seenOuter = new Set();

  function walk(node, localScopes) {
    if (ts.isSpreadAssignment(node)) {
      violations.push(
        `[executeScript-self-contained] ${fileRel}:${lineOf(sf, node)} uses object spread inside executeScript({ func }); avoid spread helpers in serialized page functions.`,
      );
    }

    let nextScopes = localScopes;
    if (
      ts.isFunctionLike(node) ||
      ts.isBlock(node) ||
      ts.isCatchClause(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isCaseClause(node) ||
      ts.isDefaultClause(node)
    ) {
      const added = new Set();
      collectImmediateScopeDecls(node, added);
      if (added.size > 0) {
        nextScopes = [...localScopes, added];
      }
    }

    if (ts.isIdentifier(node) && !isNonValueIdentifier(node)) {
      const name = node.text;
      if (name !== 'undefined' && name !== 'arguments') {
        const isLocal = nextScopes.some((scope) => scope.has(name));
        if (!isLocal && outerBindings.has(name)) {
          const key = `${lineOf(sf, node)}:${name}`;
          if (!seenOuter.has(key)) {
            seenOuter.add(key);
            violations.push(
              `[executeScript-self-contained] ${fileRel}:${lineOf(sf, node)} captures outer binding "${name}" inside executeScript({ func }).`,
            );
          }
        }
      }
    }

    ts.forEachChild(node, (child) => walk(child, nextScopes));
  }

  walk(funcNode, []);
}

function isDirectChromeExecuteScript(callExpr) {
  const expr = callExpr.expression;
  if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== 'executeScript') return false;
  const left = expr.expression;
  if (!ts.isPropertyAccessExpression(left) || left.name.text !== 'scripting') return false;
  return ts.isIdentifier(left.expression) && left.expression.text === 'chrome';
}

function isAnyExecuteScriptCall(callExpr) {
  const expr = callExpr.expression;
  if (ts.isIdentifier(expr)) {
    return expr.text === 'executeScript' || expr.text === 'safeExecuteScript';
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text === 'executeScript' || expr.name.text === 'safeExecuteScript';
  }
  return false;
}

function checkExtensionFile(sf, fileRel, violations) {
  const { names: moduleBindings, funcDecls } = collectModuleLevelBindings(sf);

  function walk(node, outerScopes) {
    let nextScopes = outerScopes;
    if (
      ts.isFunctionLike(node) ||
      ts.isBlock(node) ||
      ts.isCatchClause(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node)
    ) {
      const added = new Set();
      collectImmediateScopeDecls(node, added);
      if (added.size > 0) {
        nextScopes = [...outerScopes, added];
      }
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === 'onMessageExternal') {
      violations.push(
        `[extension-message-sender-guard] ${fileRel}:${lineOf(sf, node)} registers chrome.runtime.onMessageExternal, which is forbidden.`,
      );
    }

    if (ts.isCallExpression(node)) {
      if (isDirectChromeExecuteScript(node) && !DIRECT_EXECUTE_SCRIPT_ALLOWLIST.has(fileRel)) {
        violations.push(
          `[executeScript-guarded] ${fileRel}:${lineOf(sf, node)} calls chrome.scripting.executeScript directly; use BaseBrowserToolExecutor.safeExecuteScript or executeInPage.`,
        );
      }

      if (isAnyExecuteScriptCall(node)) {
        for (const arg of node.arguments) {
          if (!ts.isObjectLiteralExpression(arg)) continue;
          for (const prop of arg.properties) {
            if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
            const propName = ts.isIdentifier(prop.name) ? prop.name.text : '';
            if (propName !== 'func') continue;

            const outerSet = new Set(moduleBindings);
            for (const s of nextScopes) {
              for (const n of s) outerSet.add(n);
            }

            const init = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              analyzeInjectedFunction(sf, fileRel, init, outerSet, violations);
            } else if (ts.isIdentifier(init) && funcDecls.has(init.text)) {
              analyzeInjectedFunction(sf, fileRel, funcDecls.get(init.text), moduleBindings, violations);
            }
          }
        }
      }

      // Check chrome.runtime.onMessage.addListener(...)
      const callee = node.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'addListener' &&
        ts.isPropertyAccessExpression(callee.expression) &&
        callee.expression.name.text === 'onMessage' &&
        ts.isPropertyAccessExpression(callee.expression.expression) &&
        callee.expression.expression.name.text === 'runtime' &&
        ts.isIdentifier(callee.expression.expression.expression) &&
        callee.expression.expression.expression.text === 'chrome'
      ) {
        const listenerArg = node.arguments[0];
        let listenerNode = null;
        if (listenerArg && (ts.isArrowFunction(listenerArg) || ts.isFunctionExpression(listenerArg))) {
          listenerNode = listenerArg;
        } else if (listenerArg && ts.isIdentifier(listenerArg) && funcDecls.has(listenerArg.text)) {
          listenerNode = funcDecls.get(listenerArg.text);
        }
        const listenerText = listenerNode ? listenerNode.getText(sf) : sf.getText();
        if (
          !/\??\.id\s*[!=]==\s*chrome\.runtime\.id|chrome\.runtime\.id\s*[!=]==/.test(listenerText)
        ) {
          violations.push(
            `[extension-message-sender-guard] ${fileRel}:${lineOf(sf, node)} chrome.runtime.onMessage listener must check sender.id against chrome.runtime.id.`,
          );
        }
        if (
          !MESSAGE_LISTENER_TAB_EXCEPTION_ALLOWLIST.has(fileRel) &&
          !/sender\.tab/.test(listenerText)
        ) {
          violations.push(
            `[extension-message-sender-guard] ${fileRel}:${lineOf(sf, node)} chrome.runtime.onMessage listener must reject tab senders (sender.tab).`,
          );
        }
      }
    }

    ts.forEachChild(node, (child) => walk(child, nextScopes));
  }

  walk(sf, []);
}

function checkNativeStdoutHygiene(root, violations) {
  const nativeSrcDir = path.join(root, 'app', 'native-server', 'src');
  if (!fs.existsSync(nativeSrcDir)) return;

  const indexPath = path.join(nativeSrcDir, 'index.ts');
  if (fs.existsSync(indexPath)) {
    const source = fs.readFileSync(indexPath, 'utf8');
    const guardPos = source.indexOf('reserveStdoutForProtocol()');
    const hostStartPos = source.indexOf('host.start()');
    const serverStartPos = source.indexOf('server.start(');
    if (guardPos < 0) {
      violations.push(
        `[native-stdout-hygiene] app/native-server/src/index.ts must invoke reserveStdoutForProtocol().`,
      );
    } else if (
      (hostStartPos >= 0 && guardPos > hostStartPos) ||
      (serverStartPos >= 0 && guardPos > serverStartPos)
    ) {
      violations.push(
        `[native-stdout-hygiene] app/native-server/src/index.ts must call reserveStdoutForProtocol() before host.start()/server.start().`,
      );
    }
  }

  const files = walkFiles(
    nativeSrcDir,
    (full) => full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.spec.ts'),
  );
  for (const file of files) {
    const rel = relPath(root, file);
    if (NATIVE_STDOUT_ALLOWLIST.has(rel)) continue;
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    function walk(node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const prop = node.expression.name.text;
        const obj = node.expression.expression;
        if (ts.isIdentifier(obj) && obj.text === 'console' && (prop === 'log' || prop === 'info')) {
          violations.push(
            `[native-stdout-hygiene] ${rel}:${lineOf(sf, node)} calls console.${prop}(); Native host modules must log to console.error/warn so stdout stays protocol-only.`,
          );
        }
        if (
          prop === 'write' &&
          ts.isPropertyAccessExpression(obj) &&
          obj.name.text === 'stdout' &&
          ts.isIdentifier(obj.expression) &&
          obj.expression.text === 'process'
        ) {
          violations.push(
            `[native-stdout-hygiene] ${rel}:${lineOf(sf, node)} writes directly to process.stdout; only native-messaging-host.ts may frame protocol output.`,
          );
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(sf);
  }
}

function checkSharedEnvAgnostic(root, violations) {
  const sharedSrcDir = path.join(root, 'packages', 'shared', 'src');
  if (!fs.existsSync(sharedSrcDir)) return;
  const files = walkFiles(
    sharedSrcDir,
    (full) => full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.spec.ts'),
  );
  for (const file of files) {
    const rel = relPath(root, file);
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const { names: moduleBindings } = collectModuleLevelBindings(sf);
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) {
          violations.push(
            `[shared-env-agnostic] ${rel}:${lineOf(sf, stmt)} imports Node module "${spec}" inside packages/shared.`,
          );
        }
      }
    }
    function walk(node, localScopes) {
      let nextScopes = localScopes;
      if (
        ts.isFunctionLike(node) ||
        ts.isBlock(node) ||
        ts.isCatchClause(node) ||
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node)
      ) {
        const added = new Set();
        collectImmediateScopeDecls(node, added);
        if (added.size > 0) nextScopes = [...localScopes, added];
      }
      if (
        ts.isIdentifier(node) &&
        !isNonValueIdentifier(node) &&
        !ts.isTypeOfExpression(node.parent)
      ) {
        const name = node.text;
        if (
          SHARED_FORBIDDEN_GLOBALS.has(name) &&
          !moduleBindings.has(name) &&
          !nextScopes.some((s) => s.has(name))
        ) {
          violations.push(
            `[shared-env-agnostic] ${rel}:${lineOf(sf, node)} references environment global "${name}" inside packages/shared.`,
          );
        }
      }
      ts.forEachChild(node, (child) => walk(child, nextScopes));
    }
    walk(sf, []);
  }
}

function checkInjectScriptsVanilla(root, violations) {
  const injectDir = path.join(root, 'app', 'chrome-extension', 'inject-scripts');
  if (!fs.existsSync(injectDir)) return;
  const files = walkFiles(injectDir, (full) => full.endsWith('.js'));
  for (const file of files) {
    const rel = relPath(root, file);
    const sf = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    function walk(node) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (!spec.startsWith('./') && !spec.startsWith('../')) {
          violations.push(
            `[inject-scripts-vanilla] ${rel}:${lineOf(sf, node)} imports external module "${spec}"; inject-scripts must stay zero-dependency vanilla JS.`,
          );
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require'
      ) {
        violations.push(
          `[inject-scripts-vanilla] ${rel}:${lineOf(sf, node)} calls require(); inject-scripts must stay zero-dependency vanilla JS.`,
        );
      }
      ts.forEachChild(node, walk);
    }
    walk(sf);
  }
}

function checkGitWhitespace(root, violations) {
  if (!fs.existsSync(path.join(root, '.git'))) return;
  const res = spawnSync('git', ['diff', '--check'], { cwd: root, encoding: 'utf8' });
  if (res.status !== 0) {
    const detail = (res.stdout || res.stderr || '').trim().split(/\r?\n/).slice(0, 10).join('\n');
    violations.push(`[git-diff-check] Whitespace or conflict-marker issues found:\n${detail}`);
  }
}

export function checkInvariants(root = repoRoot, options = {}) {
  const violations = [];

  const extDir = path.join(root, 'app', 'chrome-extension');
  if (fs.existsSync(extDir)) {
    const extFiles = walkFiles(extDir, (full) => {
      const rel = relPath(root, full);
      return (
        full.endsWith('.ts') &&
        !full.endsWith('.d.ts') &&
        !full.endsWith('.test.ts') &&
        !rel.includes('/tests/')
      );
    });
    for (const file of extFiles) {
      const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      checkExtensionFile(sf, relPath(root, file), violations);
    }
  }

  checkNativeStdoutHygiene(root, violations);
  checkSharedEnvAgnostic(root, violations);
  checkInjectScriptsVanilla(root, violations);
  if (options.checkGit !== false) {
    checkGitWhitespace(root, violations);
  }

  return { ok: violations.length === 0, violations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const result = checkInvariants(repoRoot);
  if (!result.ok) {
    console.error(`Invariant check failed with ${result.violations.length} violation(s):`);
    for (const v of result.violations) {
      console.error(`- ${v}`);
    }
    process.exit(1);
  }
  console.log('All static code and security invariants PASSED.');
}
