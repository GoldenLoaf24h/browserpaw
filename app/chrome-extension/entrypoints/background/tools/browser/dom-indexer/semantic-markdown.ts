import { getShadowRoot } from './composed-dom';

export interface SemanticMarkdownOptions {
  includeLinks?: boolean;
  fit?: boolean;
}

export interface SemanticMarkdownResult {
  markdown: string;
}

export interface MarkdownCandidateScore {
  tag: string;
  role?: string;
  score: number;
  textLength: number;
}

export interface MarkdownExtractionReport {
  rootSelector?: string;
  rootTag?: string;
  rootScore?: number;
  droppedSelectors: string[];
  droppedFormCount: number;
  keptFormCount: number;
  candidateScores: MarkdownCandidateScore[];
}

let lastMarkdownExtractionReport: MarkdownExtractionReport = {
  droppedSelectors: [],
  droppedFormCount: 0,
  keptFormCount: 0,
  candidateScores: [],
};

export function getLastMarkdownExtractionReport(): MarkdownExtractionReport {
  return {
    ...lastMarkdownExtractionReport,
    droppedSelectors: [...lastMarkdownExtractionReport.droppedSelectors],
    candidateScores: lastMarkdownExtractionReport.candidateScores.map((candidate) => ({
      ...candidate,
    })),
  };
}

function setLastMarkdownExtractionReport(report: MarkdownExtractionReport): void {
  lastMarkdownExtractionReport = report;
  try {
    (window as any).__mcpMarkdownTrim = report;
  } catch {}
}

export function inPageExtractMarkdown(includeLinks = true, fit = false): string {
  const droppedTags = new Set([
    'script',
    'style',
    'head',
    'meta',
    'link',
    'title',
    'noscript',
    'template',
    'svg',
  ]);

  const candidateSelector =
    'main, [role="main"], article, [role="article"], #content, .content, [role="form"], form';
  const structuralNoiseSelector =
    'nav, header, footer, aside, [role="banner"], [role="complementary"], ' +
    '[role="navigation"], [role="contentinfo"], [aria-hidden="true"]';
  const measureNoiseTags = new Set(['aside', 'nav', 'footer', 'script', 'style']);
  const measureNoiseRoles = new Set(['complementary', 'navigation', 'contentinfo']);
  const auxiliaryTextRe = /(search|newsletter|subscribe|login|sign\s*in)/i;

  function getRoleToken(el: Element): string {
    const raw = el.getAttribute('role') || '';
    return (raw.trim().split(/\s+/)[0] || '').toLowerCase();
  }

  function isVisible(el: Element): boolean {
    if (!(el instanceof HTMLElement)) return true;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (parseFloat(style.opacity || '1') <= 0) return false;
    return true;
  }

  function measureTextLength(root: Element): number {
    let length = 0;
    function walk(node: Node): void {
      if (node.nodeType === Node.TEXT_NODE) {
        length += (node.textContent || '').length;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (measureNoiseTags.has(tag)) return;
      if (measureNoiseRoles.has(getRoleToken(el))) return;
      if (el.getAttribute('aria-hidden') === 'true') return;
      const shadow = getShadowRoot(el);
      if (shadow) {
        for (const child of Array.from(shadow.childNodes)) walk(child);
        return;
      }
      for (const child of Array.from(el.childNodes)) walk(child);
    }
    walk(root);
    return length;
  }

  function describeElement(el: Element): string {
    const tag = el.tagName.toLowerCase();
    let selector = tag;
    const id = el.getAttribute('id');
    if (id) {
      selector += `#${id}`;
    } else {
      const classes = Array.from(el.classList)
        .filter((name) => /^[a-zA-Z0-9_-]+$/.test(name))
        .slice(0, 2);
      if (classes.length > 0) selector += `.${classes.join('.')}`;
    }
    const role = getRoleToken(el);
    if (role) selector += `[role="${role}"]`;
    return selector;
  }

  function describeRoot(el: Element): string {
    const tag = el.tagName.toLowerCase();
    const id = el.getAttribute('id');
    if (id) return `#${id}`;
    const role = getRoleToken(el);
    if (role === 'main') return '[role="main"]';
    if (tag === 'main') return 'main';
    if (tag === 'article') return 'article';
    if (el.classList.contains('content')) return '.content';
    return tag;
  }

  function hasNoiseAncestor(el: Element): boolean {
    let current: Element | null = el;
    while (current && current !== document.body) {
      const tag = current.tagName.toLowerCase();
      if (tag === 'aside' || tag === 'nav' || tag === 'footer') return true;
      const role = getRoleToken(current);
      if (role === 'complementary' || role === 'navigation') return true;
      current = current.parentElement;
    }
    return false;
  }

  function countFormControls(form: Element): number {
    return form.querySelectorAll('input:not([type="hidden"]), select, textarea, button').length;
  }

  function hasSearchField(form: Element): boolean {
    if (getRoleToken(form) === 'search') return true;
    const inputs = Array.from(form.querySelectorAll('input, textarea'));
    for (const input of inputs) {
      const type = (input.getAttribute('type') || '').toLowerCase();
      if (type === 'search') return true;
      if ((input.getAttribute('role') || '').toLowerCase() === 'searchbox') return true;
      const name = input.getAttribute('name') || '';
      const placeholder = input.getAttribute('placeholder') || '';
      if (auxiliaryTextRe.test(name) || auxiliaryTextRe.test(placeholder)) return true;
    }
    return false;
  }

  function isFormInsideStructuralNoise(
    form: Element,
    root: Element,
    structuralNoise: Set<Element>,
  ): boolean {
    let current: Element | null = form.parentElement;
    while (current && current !== root.parentElement) {
      if (structuralNoise.has(current)) return true;
      current = current.parentElement;
    }
    return false;
  }

  function containsPrimaryContent(form: Element, root: Element, bodyTextLength: number): boolean {
    if (root !== document.body && (form === root || form.contains(root))) return true;
    const formTextLength = measureTextLength(form);
    return formTextLength >= 200 && bodyTextLength > 0 && formTextLength >= bodyTextLength * 0.6;
  }

  // fit mode: score semantic main-content candidates before crawling, so a long
  // sidebar article cannot mask <main> and substantial forms survive trimming.
  let fitRoot: ParentNode | Element = document;
  const fitNoise = new Set<Element>();
  let report: MarkdownExtractionReport = {
    droppedSelectors: [],
    droppedFormCount: 0,
    keptFormCount: 0,
    candidateScores: [],
  };

  if (fit) {
    try {
      const bodyElement = document.body || document.documentElement;
      const seen = new Set<Element>();
      const candidates: Array<{
        el: Element;
        tag: string;
        role?: string;
        rank: number;
        base: number;
        textLength: number;
        score: number;
        isMain: boolean;
        contentHint: boolean;
      }> = [];

      document.querySelectorAll(candidateSelector).forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        const tag = el.tagName.toLowerCase();
        const roleToken = getRoleToken(el);
        const role = roleToken || undefined;
        const isMain = tag === 'main' || roleToken === 'main';
        const isArticle = tag === 'article' || roleToken === 'article';
        const base = isMain ? 1000 : isArticle ? 500 : 100;
        const rank = isMain ? 3 : isArticle ? 2 : 1;
        const textLength = measureTextLength(el);
        const contentHint = el.getAttribute('id') === 'content' || el.classList.contains('content');
        candidates.push({
          el,
          tag,
          role,
          rank,
          base,
          textLength,
          score: 0,
          isMain,
          contentHint,
        });
      });

      const maxTextLength = candidates.reduce(
        (best, candidate) => Math.max(best, candidate.textLength),
        0,
      );
      for (const candidate of candidates) {
        let bonus = 0;
        if (candidate.el.parentElement === bodyElement) bonus += 200;
        if (
          candidate.textLength > 0 &&
          candidate.textLength === maxTextLength &&
          maxTextLength >= 200
        ) {
          bonus += 150;
        }
        if (candidate.contentHint) bonus += 50;
        const penalty = hasNoiseAncestor(candidate.el) ? 600 : 0;
        candidate.score = Math.round(candidate.base + candidate.textLength + bonus - penalty);
      }

      // Nested semantic candidates (for example article inside main, or form
      // inside main) are represented by their outermost enclosing candidate.
      const eligible = candidates.filter(
        (candidate) =>
          !candidates.some(
            (other) =>
              other !== candidate &&
              other.rank >= candidate.rank &&
              other.el.contains(candidate.el),
          ),
      );
      const scoredPool = eligible.length > 0 ? eligible : candidates;
      let best: (typeof candidates)[number] | null = null;
      for (const candidate of scoredPool) {
        if (!best || candidate.score > best.score) best = candidate;
      }

      let selectedRoot: Element = bodyElement;
      if (best && !(best.textLength < 200 && !best.isMain)) {
        selectedRoot = best.el;
      }
      fitRoot = selectedRoot;

      const structuralNoise = new Set<Element>();
      selectedRoot.querySelectorAll(structuralNoiseSelector).forEach((el) => {
        if (el === selectedRoot) return;
        structuralNoise.add(el);
        fitNoise.add(el);
        report.droppedSelectors.push(describeElement(el));
      });

      const bodyTextLength = measureTextLength(bodyElement);
      const formCandidates = new Set<Element>();
      selectedRoot.querySelectorAll('form, [role="form"]').forEach((el) => {
        formCandidates.add(el);
      });
      if (selectedRoot.tagName.toLowerCase() === 'form' || getRoleToken(selectedRoot) === 'form') {
        formCandidates.add(selectedRoot);
      }

      for (const form of formCandidates) {
        if (structuralNoise.has(form)) continue;
        if (isFormInsideStructuralNoise(form, selectedRoot, structuralNoise)) {
          continue;
        }
        if (form === selectedRoot || containsPrimaryContent(form, selectedRoot, bodyTextLength)) {
          report.keptFormCount++;
          continue;
        }
        const controls = countFormControls(form);
        const formTextLength = measureTextLength(form);
        const auxiliary = hasSearchField(form) || (controls < 3 && formTextLength < 200);
        if (auxiliary) {
          fitNoise.add(form);
          report.droppedFormCount++;
          report.droppedSelectors.push(describeElement(form));
        } else {
          report.keptFormCount++;
        }
      }

      report = {
        rootSelector: describeRoot(selectedRoot),
        rootTag: selectedRoot.tagName.toLowerCase(),
        rootScore: best && selectedRoot === best.el ? best.score : undefined,
        droppedSelectors: report.droppedSelectors,
        droppedFormCount: report.droppedFormCount,
        keptFormCount: report.keptFormCount,
        candidateScores: candidates.map((candidate) => ({
          tag: candidate.tag,
          role: candidate.role,
          score: candidate.score,
          textLength: candidate.textLength,
        })),
      };
    } catch {}
  }

  if (!fit) {
    const body = document.body;
    report = {
      rootSelector: body ? 'body' : undefined,
      rootTag: body ? 'body' : undefined,
      droppedSelectors: [],
      droppedFormCount: 0,
      keptFormCount: 0,
      candidateScores: [],
    };
  }
  setLastMarkdownExtractionReport(report);

  const visited = new Set<Node>();

  function serializeChildren(node: Node): string {
    let res = '';
    for (const child of Array.from(node.childNodes)) {
      res += serializeNode(child);
    }
    return res;
  }

  function serializeNode(node: Node): string {
    if (visited.has(node)) return '';
    visited.add(node);
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent || '').replace(/\r\n/g, '\n');
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return '';
    }

    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (droppedTags.has(tag)) return '';
    if (fitNoise.size > 0 && fitNoise.has(el)) return '';
    if (!isVisible(el)) return '';

    // Handle image elements
    if (tag === 'img') {
      const src = (el as HTMLImageElement).src || el.getAttribute('src') || '';
      const alt = el.getAttribute('alt') || '';
      if (!src) return '';
      return alt ? `![${alt}](${src})` : `![](${src})`;
    }

    // Handle horizontal rule and line break
    if (tag === 'hr') return '\n\n---\n\n';
    if (tag === 'br') return '\n';

    let inner = '';
    if (tag === 'slot') {
      const assigned =
        typeof (el as HTMLSlotElement).assignedNodes === 'function'
          ? (el as HTMLSlotElement).assignedNodes({ flatten: true })
          : [];
      if (assigned.length > 0) {
        return assigned.map((n) => serializeNode(n)).join('');
      }
      return serializeChildren(el);
    }
    const shadow = getShadowRoot(el);
    if (shadow) {
      for (const child of Array.from(shadow.childNodes)) {
        inner += serializeNode(child);
      }
    } else {
      inner = serializeChildren(el);
    }

    const trimmed = inner.trim();

    // Preserve whitespace around inline formatting tokens
    const leadingSpace = inner.match(/^\s*/)?.[0] || '';
    const trailingSpace = inner.match(/\s*$/)?.[0] || '';

    switch (tag) {
      case 'h1':
        return trimmed ? `\n\n# ${trimmed}\n\n` : '';
      case 'h2':
        return trimmed ? `\n\n## ${trimmed}\n\n` : '';
      case 'h3':
        return trimmed ? `\n\n### ${trimmed}\n\n` : '';
      case 'h4':
        return trimmed ? `\n\n#### ${trimmed}\n\n` : '';
      case 'h5':
        return trimmed ? `\n\n##### ${trimmed}\n\n` : '';
      case 'h6':
        return trimmed ? `\n\n###### ${trimmed}\n\n` : '';
      case 'p':
        return trimmed ? `\n\n${trimmed}\n\n` : '';
      case 'a': {
        const href = (el as HTMLAnchorElement).href || el.getAttribute('href');
        if (includeLinks && href && trimmed) {
          return `${leadingSpace}[${trimmed}](${href})${trailingSpace}`;
        }
        return `${leadingSpace}${trimmed}${trailingSpace}`;
      }
      case 'strong':
      case 'b':
        return trimmed ? `${leadingSpace}**${trimmed}**${trailingSpace}` : '';
      case 'em':
      case 'i':
        return trimmed ? `${leadingSpace}*${trimmed}*${trailingSpace}` : '';
      case 'code':
        return trimmed ? `${leadingSpace}\`${trimmed}\`${trailingSpace}` : '';
      case 'pre': {
        const codeText = (el.textContent || '').trim();
        return codeText ? `\n\n\`\`\`\n${codeText}\n\`\`\`\n\n` : '';
      }
      case 'blockquote':
        return trimmed ? `\n\n> ${trimmed.replace(/\n/g, '\n> ')}\n\n` : '';
      case 'li': {
        const parentTag = el.parentElement?.tagName.toLowerCase();
        if (parentTag === 'ol') {
          const siblings = Array.from(el.parentElement?.children || []).filter(
            (c) => c.tagName.toLowerCase() === 'li',
          );
          const idx = siblings.indexOf(el) + 1;
          return `\n${idx > 0 ? idx : 1}. ${trimmed}`;
        }
        return trimmed ? `\n- ${trimmed}` : '';
      }
      case 'ul':
      case 'ol':
        return trimmed ? `\n\n${trimmed}\n\n` : '';
      case 'button':
        return trimmed ? `[Button: ${trimmed}]` : '';
      case 'table':
        return trimmed ? `\n\n${trimmed}\n\n` : '';
      case 'tr': {
        const cells = Array.from(el.children).filter(
          (c) => c.tagName.toLowerCase() === 'td' || c.tagName.toLowerCase() === 'th',
        );
        if (cells.length === 0) return '';
        const expandedCells: string[] = [];
        for (const cell of cells) {
          const cellText = (cell.textContent || '')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/\|/g, '\\|');
          expandedCells.push(cellText);
          const colspan = Number(cell.getAttribute('colspan'));
          if (Number.isInteger(colspan) && colspan >= 2 && colspan <= 20) {
            for (let extra = 1; extra < colspan; extra++) expandedCells.push('');
          }
        }
        const rowStr = '| ' + expandedCells.join(' | ') + ' |';
        const isHeaderRow =
          cells.every((c) => c.tagName.toLowerCase() === 'th') ||
          el.parentElement?.tagName.toLowerCase() === 'thead';
        if (isHeaderRow) {
          const sep = '| ' + expandedCells.map(() => '---').join(' | ') + ' |';
          return `\n${rowStr}\n${sep}`;
        }
        return `\n${rowStr}`;
      }
      case 'td':
      case 'th':
        return trimmed;
      case 'thead':
      case 'tbody':
      case 'tfoot':
        return inner;
      case 'div':
      case 'section':
      case 'article':
      case 'main':
      case 'header':
      case 'footer':
      case 'aside':
      case 'nav':
        return trimmed ? `\n\n${trimmed}\n\n` : '';
      default:
        return inner;
    }
  }

  const rawSource: Node = fit ? fitRoot : (document.body as Node);
  const raw = rawSource ? serializeNode(rawSource) : '';

  const hasNaturalLanguageOutsideJson = (line: string): boolean => {
    const withoutStrings = line.replace(/"(?:\\.|[^"\\])*"/g, ' ');
    const words = withoutStrings
      .replace(/[^A-Za-z\u3400-\u9fff]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    return words.join('').length >= 20 && words.length >= 3;
  };

  const isSpaNoiseLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (trimmed.length <= 100) return false;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') return true;
      } catch {}
    }
    const hydrationMarker = /"\$type"\s*:/.test(trimmed) || /"__NEXT_DATA__"\s*:/.test(trimmed);
    const jsonStateShape = /"\w+"\s*:/.test(trimmed) && /[{}[\]]/.test(trimmed);
    if (
      (hydrationMarker || jsonStateShape) &&
      !hasNaturalLanguageOutsideJson(trimmed) &&
      (trimmed.startsWith('{') || trimmed.startsWith('['))
    ) {
      return true;
    }
    return false;
  };

  const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  let fenceChar = '';
  let fenceLength = 0;
  let inFence = false;
  const filteredLines: string[] = [];
  let previousBlankOutsideFence = false;
  for (const line of raw.split('\n')) {
    if (inFence) {
      filteredLines.push(line);
      const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (closing && closing[1][0] === fenceChar && closing[1].length >= fenceLength) {
        inFence = false;
        fenceChar = '';
        fenceLength = 0;
      }
      continue;
    }

    const opening = fencePattern.exec(line);
    if (opening && (opening[1][0] === '~' || !opening[2].includes('`'))) {
      inFence = true;
      fenceChar = opening[1][0];
      fenceLength = opening[1].length;
      filteredLines.push(line);
      previousBlankOutsideFence = false;
      continue;
    }

    if (isSpaNoiseLine(line)) continue;
    const trimmed = line.trim();
    if (!trimmed) {
      if (previousBlankOutsideFence) continue;
      previousBlankOutsideFence = true;
      filteredLines.push('');
      continue;
    }
    previousBlankOutsideFence = false;
    filteredLines.push(line.trimEnd());
  }

  try {
    delete (window as any).__mcpFitNoise__;
  } catch {}

  let start = 0;
  let end = filteredLines.length;
  while (start < end && filteredLines[start].trim() === '') start++;
  while (end > start && filteredLines[end - 1].trim() === '') end--;
  return filteredLines.slice(start, end).join('\n');
}
