type Root = Document | ShadowRoot;
type RootSlice = {
  root: Root;
  start: number;
  end: number;
  hasPopover: boolean;
  hasDialog: boolean;
  hasOpenable: boolean;
  hasValidityControl: boolean;
  hasCustomOrIs: boolean;
};
type Entry = { key: string; state: string; value: unknown; registry: unknown; indexCount?: number };

const MAX_OBSERVED_NODES = 5000;
const MAX_CSS_PROBE_CHARS = 512 * 1024;
const MAX_CONTROL_PROBE_CHARS = 64_000;
const MAX_CONTROL_FILES = 100;
const MAX_PSEUDO_MATCH_CALLS = 2000;

const ANIMATED_OR_MEDIA_TAG_RE = /^(animate|animatemotion|animatetransform|set|audio|video)$/i;
const FORM_CONTROL_TAGS = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'BUTTON',
  'FIELDSET',
  'OUTPUT',
  'PROGRESS',
  'METER',
]);
const OPEN_PSEUDO_TAGS = new Set(['DETAILS', 'DIALOG', 'SELECT', 'INPUT']);
const VALIDITY_PSEUDO_TAGS = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'BUTTON',
  'FIELDSET',
  'OUTPUT',
]);
const SENSITIVE_INPUT_TYPES = new Set(['password', 'hidden', 'file']);

class StateHasher {
  private hashA = 0x811c9dc5;
  private hashB = 0x9e3779b9;
  private tokens = 0;

  mix(word: number): void {
    const value = word | 0;
    this.hashA = Math.imul(this.hashA ^ value, 0x01000193) | 0;
    this.hashB = Math.imul((this.hashB ^ (value + 0x9e3779b9)) | 0, 0x85ebca6b) | 0;
    this.hashB ^= this.hashB >>> 13;
    this.tokens++;
  }

  addBool(value: boolean | undefined): void {
    this.mix(value === undefined ? 0x101 : value ? 0x203 : 0x305);
  }

  addNumber(value: number | undefined | null): void {
    if (value === undefined || value === null) {
      this.mix(0x5f3759df);
      return;
    }
    if (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) {
      this.mix((value | 0) ^ 0x2c1b3c6d);
      return;
    }
    this.addString(String(value));
  }

  addString(value: string | undefined | null): void {
    if (value === undefined || value === null) {
      this.mix(0x6b2f1d93);
      return;
    }
    this.mix(value.length ^ 0x4a5b6c7d);
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      this.hashA = Math.imul(this.hashA ^ code, 0x01000193) | 0;
      this.hashB = Math.imul((this.hashB ^ ((code << 7) | (index & 0x7f))) | 0, 0x85ebca6b) | 0;
    }
    this.tokens++;
  }

  digest(nodeCount: number, cssLength: number, controlChars: number): string {
    return `${(this.hashA >>> 0).toString(36)}:${(this.hashB >>> 0).toString(36)}:${this.tokens}:${nodeCount}:${cssLength}:${controlChars}`;
  }
}

const EMPTY_ELEMENT_SET: ReadonlySet<Element> = new Set<Element>();

const AGENT_OVERLAY_SYMBOL = Symbol.for('__browserpaw_agent_overlay__');
const AGENT_FAVICON_LINKS_SYMBOL = Symbol.for('__browserpaw_agent_favicon_links__');
const AGENT_FAVICON_ORIGINALS_SYMBOL = Symbol.for('__browserpaw_agent_favicon_originals__');

export function isIgnoredAgentNode(node: Node): boolean {
  // The cursor supplies its actual closed-shadow node in this extension's isolated world.
  const overlay = (globalThis as any)[AGENT_OVERLAY_SYMBOL] as Element | undefined;
  return Boolean(overlay?.contains(node));
}

export function isIgnoredAgentMutation(record: MutationRecord): boolean {
  if (isIgnoredAgentNode(record.target)) return true;
  if (record.type === 'childList') {
    const injected = (globalThis as any)[AGENT_FAVICON_LINKS_SYMBOL] as WeakSet<Node> | undefined;
    if (!injected || record.addedNodes.length + record.removedNodes.length === 0) return false;
    for (let index = 0; index < record.addedNodes.length; index++) {
      if (!injected.has(record.addedNodes[index])) return false;
    }
    for (let index = 0; index < record.removedNodes.length; index++) {
      if (!injected.has(record.removedNodes[index])) return false;
    }
    return true;
  }
  if (record.type === 'attributes') {
    const originals = (globalThis as any)[AGENT_FAVICON_ORIGINALS_SYMBOL] as
      WeakSet<Node> | undefined;
    if (!originals?.has(record.target)) return false;
    const attr = record.attributeName;
    if (attr === 'data-browserpaw-original-favicon' || attr === 'data-browserpaw-original-rel') {
      return true;
    }
    if (attr === 'rel') {
      const rel = (record.target as HTMLLinkElement).rel || '';
      return !/\bstylesheet\b/i.test(rel);
    }
  }
  return false;
}

function queryPseudoSet(root: Root, selector: string): ReadonlySet<Element> | null {
  try {
    const list = root.querySelectorAll(selector);
    return list.length === 0 ? EMPTY_ELEMENT_SET : new Set(list);
  } catch {
    return null;
  }
}

/** One result per document. Uncertainty always falls back to the original collector. */
export class DocumentObservationCache {
  private observer: MutationObserver;
  private roots: Root[] = [];
  private rootSlices: RootSlice[] = [];
  private nodes: Element[] = [];
  private shadows = new Map<Element, ShadowRoot | null>();
  private identities = new WeakMap<object, number>();
  private nextIdentity = 0;
  private dirty = true;
  private hasAnimatedOrMediaNode = false;
  private entry?: Entry;
  reused = false;
  private readonly pseudoStates: string[];

  constructor(
    private readonly doc: Document,
    private readonly shadowOf: (element: Element) => ShadowRoot | null,
  ) {
    this.pseudoStates = [
      ':defined',
      ':open',
      ':focus-visible',
      ':modal',
      ':popover-open',
      ':fullscreen',
      ':picture-in-picture',
      ':user-valid',
      ':user-invalid',
      ':autofill',
    ].filter((selector) => doc.defaultView?.CSS?.supports?.(`selector(${selector})`));
    this.observer = new MutationObserver((records) => {
      if (records.some((record) => !isIgnoredAgentMutation(record))) {
        this.dirty = true;
        this.entry = undefined;
      }
    });
  }

  private ignored(node: Node): boolean {
    return isIgnoredAgentNode(node);
  }

  private changed(): boolean {
    return this.observer.takeRecords().some((record) => !isIgnoredAgentMutation(record));
  }

  dispose(): void {
    this.observer.disconnect();
    this.entry = undefined;
    this.nodes = [];
    this.roots = [];
    this.rootSlices = [];
    this.shadows.clear();
    this.hasAnimatedOrMediaNode = false;
    this.dirty = true;
  }

  private refresh(): void {
    this.observer.disconnect();
    this.roots = [this.doc];
    this.rootSlices = [];
    this.nodes = [];
    this.shadows.clear();
    this.hasAnimatedOrMediaNode = false;
    for (let rootIndex = 0; rootIndex < this.roots.length; rootIndex++) {
      const root = this.roots[rootIndex];
      this.observer.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      const sliceStart = this.nodes.length;
      let hasPopover = false;
      let hasDialog = false;
      let hasOpenable = false;
      let hasValidityControl = false;
      let hasCustomOrIs = false;
      const elements = root.querySelectorAll('*');
      for (let elementIndex = 0; elementIndex < elements.length; elementIndex++) {
        const element = elements[elementIndex];
        if (this.ignored(element)) continue;
        this.nodes.push(element);
        if (this.nodes.length > MAX_OBSERVED_NODES) {
          this.rootSlices.push({
            root,
            start: sliceStart,
            end: this.nodes.length,
            hasPopover,
            hasDialog,
            hasOpenable,
            hasValidityControl,
            hasCustomOrIs,
          });
          this.dirty = false;
          return;
        }
        const tag = element.tagName.toUpperCase();
        if (!this.hasAnimatedOrMediaNode && ANIMATED_OR_MEDIA_TAG_RE.test(tag)) {
          this.hasAnimatedOrMediaNode = true;
        }
        const isCustom = tag.includes('-');
        if (!hasPopover && element.hasAttribute('popover')) hasPopover = true;
        if (!hasDialog && tag === 'DIALOG') hasDialog = true;
        if (!hasOpenable && (isCustom || OPEN_PSEUDO_TAGS.has(tag))) hasOpenable = true;
        if (!hasValidityControl && (isCustom || VALIDITY_PSEUDO_TAGS.has(tag))) {
          hasValidityControl = true;
        }
        if (!hasCustomOrIs && (isCustom || element.hasAttribute('is'))) hasCustomOrIs = true;
        const shadow = this.shadowOf(element);
        this.shadows.set(element, shadow);
        if (shadow) this.roots.push(shadow);
      }
      this.rootSlices.push({
        root,
        start: sliceStart,
        end: this.nodes.length,
        hasPopover,
        hasDialog,
        hasOpenable,
        hasValidityControl,
        hasCustomOrIs,
      });
    }
    this.dirty = false;
  }

  private canProbeDocument(): boolean {
    const view = this.doc.defaultView;
    if (!view || this.doc.readyState !== 'complete' || !this.doc.getAnimations) return false;
    if (this.doc.fonts?.status === 'loading') return false;
    return true;
  }

  private ensureObserved(): boolean {
    if (!this.canProbeDocument()) return false;
    if (this.changed()) this.dirty = true;
    if (!this.dirty) {
      if (this.nodes.length > MAX_OBSERVED_NODES) return false;
      for (let index = 0; index < this.nodes.length; index++) {
        const element = this.nodes[index];
        if (this.shadowOf(element) !== this.shadows.get(element)) {
          this.dirty = true;
          break;
        }
      }
    }
    if (this.dirty) {
      this.entry = undefined;
      this.refresh();
    }
    return this.nodes.length <= MAX_OBSERVED_NODES;
  }

  private pseudoRelevant(
    selector: string,
    element: Element,
    tag: string,
    isCustom: boolean,
    rootActive: Element | null,
    rootFullscreen: Element | null,
    docPip: Element | null,
  ): boolean {
    switch (selector) {
      case ':defined':
        return isCustom || element.hasAttribute('is');
      case ':focus-visible':
        return element === rootActive;
      case ':fullscreen':
        return element === rootFullscreen;
      case ':picture-in-picture':
        return element === docPip || tag === 'VIDEO';
      case ':popover-open':
        return element.hasAttribute('popover');
      case ':modal':
        return tag === 'DIALOG' || element === rootFullscreen;
      case ':open':
        return isCustom || OPEN_PSEUDO_TAGS.has(tag);
      case ':user-valid':
      case ':user-invalid':
      case ':autofill':
        return isCustom || VALIDITY_PSEUDO_TAGS.has(tag);
      default:
        return true;
    }
  }

  private state(): string | null {
    const view = this.doc.defaultView;
    if (!view || !this.ensureObserved()) return null;
    if (this.hasAnimatedOrMediaNode) return null;
    if (
      this.roots.some(
        (root) =>
          !root.getAnimations ||
          root.getAnimations().some((animation) => {
            const target = (animation.effect as KeyframeEffect | null)?.target;
            return !target || !this.ignored(target);
          }),
      )
    )
      return null;

    const hasher = new StateHasher();
    hasher.addString(this.doc.URL);
    hasher.addString(this.doc.designMode);
    hasher.addString(this.doc.baseURI);
    hasher.addString(this.doc.title);
    hasher.addNumber(view.innerWidth);
    hasher.addNumber(view.innerHeight);
    hasher.addNumber(view.scrollX);
    hasher.addNumber(view.scrollY);
    hasher.addNumber(view.devicePixelRatio);
    hasher.addNumber(view.visualViewport?.width);
    hasher.addNumber(view.visualViewport?.height);
    hasher.addNumber(view.visualViewport?.scale);
    hasher.addString(
      String((globalThis as any)[Symbol.for('__browser_use_index_namespace__')] ?? ''),
    );

    if (this.doc.fonts) {
      for (const font of this.doc.fonts) {
        hasher.addNumber(this.identity(font));
        hasher.addString(font.family);
        hasher.addString(font.style);
        hasher.addString(font.weight);
        hasher.addString(font.status);
      }
    }

    const importing = new Set<CSSStyleSheet>();
    const inspected = new Set<CSSStyleSheet>();
    let cssLength = 0;
    const conditions = (rules: CSSRuleList): void => {
      for (const rule of rules) {
        if ('media' in rule)
          hasher.addBool(view.matchMedia((rule as CSSMediaRule).media.mediaText).matches);
        if ('styleSheet' in rule) {
          const imported = (rule as CSSImportRule).styleSheet;
          if (!imported) throw new Error('Stylesheet import is not ready');
          addSheet(imported);
        }
        if ('cssRules' in rule) conditions((rule as CSSGroupingRule).cssRules);
      }
    };
    const addSheet = (sheet: CSSStyleSheet): void => {
      if (importing.has(sheet)) throw new Error('Cyclic stylesheet import');
      hasher.addNumber(this.identity(sheet));
      if (inspected.has(sheet)) return;
      importing.add(sheet);
      const media = sheet.media?.mediaText || '';
      hasher.addString(sheet.href);
      hasher.addBool(sheet.disabled);
      hasher.addString(media);
      hasher.addBool(media ? view.matchMedia(media).matches : true);
      const rules = sheet.cssRules;
      for (const rule of rules) {
        const text = rule.cssText;
        if (/:state\(/i.test(text)) throw new Error('Custom element states require full capture');
        cssLength += text.length;
        if (cssLength > MAX_CSS_PROBE_CHARS)
          throw new Error('Stylesheet exceeds reuse probe budget');
        hasher.addString(text);
      }
      conditions(rules);
      importing.delete(sheet);
      inspected.add(sheet);
    };
    // CSSOM changes are not MutationObserver records. Opaque sheets cannot be reused safely.
    for (const sheet of this.doc.styleSheets || []) {
      if (sheet.href && !sheet.cssRules) return null;
    }
    for (const root of this.roots) {
      hasher.mix(0x726f6f74);
      hasher.addNumber(root.activeElement ? this.identity(root.activeElement) : 0);
      if (!(root as Document).styleSheets && root.querySelector('style,link[rel="stylesheet"]'))
        return null;
      for (const sheet of (root as Document).styleSheets || []) addSheet(sheet);
      for (const sheet of root.adoptedStyleSheets || []) addSheet(sheet);
    }

    let controlChars = 0;
    let pseudoMatchCalls = 0;
    for (let sliceIndex = 0; sliceIndex < this.rootSlices.length; sliceIndex++) {
      const slice = this.rootSlices[sliceIndex];
      const root = slice.root;
      const rootActive = root.activeElement ?? null;
      const rootFullscreen =
        (root as Document & { fullscreenElement?: Element | null }).fullscreenElement ?? null;
      const rootPip =
        (root as Document & { pictureInPictureElement?: Element | null }).pictureInPictureElement ??
        null;
      const hoveredSet = queryPseudoSet(root, ':hover');
      const activeSet = queryPseudoSet(root, ':active');
      const pseudoResolvers: Array<
        | { kind: 'single'; target: Element | null; matched: boolean }
        | { kind: 'set'; set: ReadonlySet<Element>; invert: boolean }
        | { kind: 'fallback'; selector: string }
      > = new Array(this.pseudoStates.length);
      for (let pseudoIndex = 0; pseudoIndex < this.pseudoStates.length; pseudoIndex++) {
        const selector = this.pseudoStates[pseudoIndex];
        if (selector === ':focus-visible') {
          let matched = false;
          if (rootActive) {
            if (++pseudoMatchCalls > MAX_PSEUDO_MATCH_CALLS) return null;
            matched = rootActive.matches(selector);
          }
          pseudoResolvers[pseudoIndex] = { kind: 'single', target: rootActive, matched };
        } else if (selector === ':fullscreen') {
          let matched = false;
          if (rootFullscreen) {
            if (++pseudoMatchCalls > MAX_PSEUDO_MATCH_CALLS) return null;
            matched = rootFullscreen.matches(selector);
          }
          pseudoResolvers[pseudoIndex] = { kind: 'single', target: rootFullscreen, matched };
        } else if (selector === ':picture-in-picture') {
          let matched = false;
          if (rootPip) {
            if (++pseudoMatchCalls > MAX_PSEUDO_MATCH_CALLS) return null;
            matched = rootPip.matches(selector);
          }
          pseudoResolvers[pseudoIndex] = { kind: 'single', target: rootPip, matched };
        } else if (selector === ':defined') {
          if (!slice.hasCustomOrIs) {
            pseudoResolvers[pseudoIndex] = { kind: 'set', set: EMPTY_ELEMENT_SET, invert: true };
          } else {
            const undefinedSet = queryPseudoSet(root, ':not(:defined)');
            pseudoResolvers[pseudoIndex] =
              undefinedSet !== null
                ? { kind: 'set', set: undefinedSet, invert: true }
                : { kind: 'fallback', selector };
          }
        } else if (
          (selector === ':popover-open' && !slice.hasPopover) ||
          (selector === ':modal' && !slice.hasDialog && !rootFullscreen) ||
          (selector === ':open' && !slice.hasOpenable) ||
          ((selector === ':user-valid' ||
            selector === ':user-invalid' ||
            selector === ':autofill') &&
            !slice.hasValidityControl)
        ) {
          pseudoResolvers[pseudoIndex] = { kind: 'set', set: EMPTY_ELEMENT_SET, invert: false };
        } else {
          const matchedSet = queryPseudoSet(root, selector);
          pseudoResolvers[pseudoIndex] =
            matchedSet !== null
              ? { kind: 'set', set: matchedSet, invert: false }
              : { kind: 'fallback', selector };
        }
      }

      for (let nodeIndex = slice.start; nodeIndex < slice.end; nodeIndex++) {
        const element = this.nodes[nodeIndex];
        const rect = element.getBoundingClientRect();
        const html = element as HTMLElement;
        hasher.addNumber(rect.x);
        hasher.addNumber(rect.y);
        hasher.addNumber(rect.width);
        hasher.addNumber(rect.height);
        hasher.addNumber(html.scrollTop);
        hasher.addNumber(html.scrollLeft);
        hasher.addNumber(html.scrollWidth);
        hasher.addNumber(html.scrollHeight);
        hasher.addNumber(html.clientWidth);
        hasher.addNumber(html.clientHeight);

        const tag = element.tagName.toUpperCase();
        const isCustom = tag.includes('-');
        if (FORM_CONTROL_TAGS.has(tag) || isCustom) {
          const control = element as HTMLInputElement;
          const type = control.type;
          const value = SENSITIVE_INPUT_TYPES.has(type) ? undefined : control.value;
          const validation = control.validationMessage;
          controlChars +=
            (typeof value === 'string' ? value.length : 0) + (validation?.length || 0);
          const files = control.files;
          if (controlChars > MAX_CONTROL_PROBE_CHARS || (files?.length ?? 0) > MAX_CONTROL_FILES) {
            throw new Error('Control exceeds reuse probe budget');
          }
          hasher.addString(typeof value === 'string' ? value : undefined);
          hasher.addBool(control.checked);
          hasher.addBool(control.indeterminate);
          hasher.addNumber((element as HTMLSelectElement).selectedIndex);
          hasher.addBool((element as HTMLOptionElement).selected);
          hasher.addBool(control.validity?.valid);
          hasher.addString(validation);
          if (files) {
            hasher.addNumber(files.length);
            for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
              const file = files[fileIndex];
              hasher.addString(file.name);
              hasher.addNumber(file.size);
              hasher.addNumber(file.lastModified);
            }
          }
        } else if (tag === 'IMG') {
          hasher.addString((element as HTMLImageElement).currentSrc);
        }

        if (hoveredSet !== null) {
          hasher.addBool(hoveredSet.has(element));
        } else {
          if (++pseudoMatchCalls > MAX_PSEUDO_MATCH_CALLS) return null;
          hasher.addBool(element.matches(':hover'));
        }

        if (activeSet !== null) {
          hasher.addBool(activeSet.has(element));
        } else {
          if (++pseudoMatchCalls > MAX_PSEUDO_MATCH_CALLS) return null;
          hasher.addBool(element.matches(':active'));
        }

        for (let pseudoIndex = 0; pseudoIndex < this.pseudoStates.length; pseudoIndex++) {
          const resolver = pseudoResolvers[pseudoIndex];
          if (resolver.kind === 'single') {
            hasher.addBool(resolver.matched && element === resolver.target);
          } else if (resolver.kind === 'set') {
            const inSet = resolver.set.has(element);
            hasher.addBool(resolver.invert ? !inSet : inSet);
          } else {
            const selector = resolver.selector;
            if (
              this.pseudoRelevant(
                selector,
                element,
                tag,
                isCustom,
                rootActive,
                rootFullscreen,
                rootPip,
              )
            ) {
              if (++pseudoMatchCalls > MAX_PSEUDO_MATCH_CALLS) return null;
              hasher.addBool(element.matches(selector));
            } else {
              hasher.addBool(selector === ':defined');
            }
          }
        }

        if (tag === 'SLOT') {
          const assigned = (element as HTMLSlotElement).assignedNodes();
          hasher.addNumber(assigned.length);
          for (let assignedIndex = 0; assignedIndex < assigned.length; assignedIndex++) {
            hasher.addNumber(this.identity(assigned[assignedIndex]));
          }
        }
      }
    }
    return hasher.digest(this.nodes.length, cssLength, controlChars);
  }

  private identity(node: object): number {
    let id = this.identities.get(node);
    if (id === undefined) {
      id = ++this.nextIdentity;
      this.identities.set(node, id);
    }
    return id;
  }

  read<T>(mode: 'standard' | 'fast', options: unknown, collect: () => T): T {
    this.reused = false;
    const highlight = (options as { highlight?: boolean } | undefined)?.highlight;
    const provided = Object.fromEntries(
      Object.entries((options ?? {}) as Record<string, unknown>).filter(
        ([, value]) => value !== undefined,
      ),
    );
    const effective =
      mode === 'standard'
        ? {
            viewportThreshold: 1000,
            highlight: false,
            startingIndex: 1,
            maxTextLength: 120,
            format: 'compact',
            ...provided,
          }
        : provided;
    const key = JSON.stringify([
      mode,
      Object.entries(effective).sort(([a], [b]) => a.localeCompare(b)),
    ]);
    const cacheableRequest = !highlight && !('hint' in provided) && !/:state\(/i.test(key);
    const registry = (globalThis as any)[Symbol.for('__browser_use_isolated_index_map__')];
    const lastMode = (globalThis as any)[Symbol.for('__browser_use_last_snapshot_type__')];
    const canReuse =
      cacheableRequest &&
      this.entry !== undefined &&
      this.entry.key === key &&
      lastMode === mode &&
      this.entry.registry === registry &&
      this.entry.indexCount === registry?.size;

    let state: string | null = null;
    let stateComputed = false;
    let eligibleForCache = false;
    if (canReuse) {
      stateComputed = true;
      try {
        state = this.state();
      } catch {
        state = null;
      }
      if (state !== null && this.entry && this.entry.state === state) {
        this.reused = true;
        return structuredClone(this.entry.value) as T;
      }
      eligibleForCache = state !== null;
    } else if (cacheableRequest) {
      try {
        eligibleForCache = this.ensureObserved() && !this.hasAnimatedOrMediaNode;
      } catch {
        this.dirty = true;
        eligibleForCache = false;
      }
    }

    this.entry = undefined;
    const value = collect();
    const changedDuringCapture = this.changed();
    if (changedDuringCapture) this.dirty = true;
    if (cacheableRequest && eligibleForCache && !changedDuringCapture) {
      if (!stateComputed) {
        try {
          state = this.state();
        } catch {
          state = null;
        }
      }
      if (state !== null) {
        const activeRegistry = (globalThis as any)[
          Symbol.for('__browser_use_isolated_index_map__')
        ];
        this.entry = {
          key,
          state,
          value: structuredClone(value),
          registry: activeRegistry,
          indexCount: activeRegistry?.size,
        };
      }
    }
    return value;
  }
}
