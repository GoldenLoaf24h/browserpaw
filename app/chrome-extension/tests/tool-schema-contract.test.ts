import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { INTERNAL_TOOL_NAMES, TOOL_NAMES, TOOL_SCHEMAS } from 'chrome-mcp-shared';
import { handleCallTool } from '../entrypoints/background/tools';
import * as browserTools from '../entrypoints/background/tools/browser';

/**
 * Schema/implementation contract checks for capabilities that used to be
 * invisible to the agent:
 * - chrome_interact_index implements drag (action + end/steps/holdMs/dnd) but
 *   the schema only listed 4 actions, so the capability was undiscoverable.
 * - chrome_handle_dialog accepted free-form strings for
 *   action, so an invalid value could only be caught at runtime.
 */
const byName = new Map(TOOL_SCHEMAS.map((t: any) => [t.name, t]));
const propsOf = (name: string) => (byName.get(name) as any).inputSchema.properties;

describe('tool schema contract', () => {
  beforeEach(() => {
    vi.spyOn(chrome.storage.local, 'get').mockResolvedValue({});
    vi.spyOn(chrome.storage.session, 'get').mockResolvedValue({});
  });

  afterEach(() => vi.restoreAllMocks());

  it('pairs each bridge schema with one public executor or native service', async () => {
    const publicNames = [...Object.values(TOOL_NAMES.BROWSER), ...Object.values(TOOL_NAMES.NATIVE)];
    const schemaNames = TOOL_SCHEMAS.map((tool) => tool.name);
    expect(schemaNames.toSorted()).toEqual(publicNames.toSorted());
    expect(new Set(schemaNames).size).toBe(schemaNames.length);

    const executors = Object.values(browserTools).flatMap((value) =>
      'name' in value && 'execute' in value && typeof value.execute === 'function' ? [value] : [],
    );
    expect(executors.map((executor) => executor.name).toSorted()).toEqual(
      Object.values(TOOL_NAMES.BROWSER).toSorted(),
    );

    for (const executor of executors) {
      const receipt = { content: [], isError: false };
      const execute = vi.spyOn(executor, 'execute').mockResolvedValue(receipt);
      try {
        expect(await handleCallTool({ name: executor.name, args: {} })).toBe(receipt);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        execute.mockRestore();
      }
    }

    for (const name of [
      ...Object.values(INTERNAL_TOOL_NAMES),
      ...Object.values(TOOL_NAMES.NATIVE),
    ]) {
      expect(await handleCallTool({ name, args: {} })).toMatchObject({ isError: true });
    }
  });

  it('coerces typed bridge properties while preserving string IDs and values', async () => {
    const receipt = { content: [], isError: false };
    const history = vi.spyOn(browserTools.historyTool, 'execute').mockResolvedValue(receipt);
    const bookmarks = vi.spyOn(browserTools.bookmarksTool, 'execute').mockResolvedValue(receipt);
    const debug = vi.spyOn(browserTools.debugTool, 'execute').mockResolvedValue(receipt);
    await handleCallTool({
      name: TOOL_NAMES.BROWSER.HISTORY,
      args: { action: 'search', limit: '12', query: '003' },
    });
    await handleCallTool({
      name: TOOL_NAMES.BROWSER.BOOKMARKS,
      args: { action: 'rm', ids: ['42'], recursive: 'false' },
    });
    await handleCallTool({
      name: TOOL_NAMES.BROWSER.DEBUG,
      args: { action: 'pdf', landscape: 'true', margin: '0.5' },
    });

    expect(history).toHaveBeenCalledWith({ action: 'search', limit: 12, query: '003' }, undefined);
    expect(bookmarks).toHaveBeenCalledWith(
      { action: 'rm', ids: ['42'], recursive: false },
      undefined,
    );
    expect(debug).toHaveBeenCalledWith({ action: 'pdf', landscape: true, margin: 0.5 }, undefined);
  });

  describe('chrome_interact_index drag support', () => {
    it('exposes drag in the action enum', () => {
      expect(propsOf('chrome_interact_index').action.enum).toContain('drag');
    });

    it('declares every parameter the drag implementation consumes', () => {
      const props = propsOf('chrome_interact_index');

      for (const key of ['end', 'steps', 'holdMs', 'dnd']) {
        expect(props[key], `${key} must be declared`).toBeTruthy();
      }
      // end must be usable both by index and by raw coordinate.
      expect(props.end.properties.index).toBeTruthy();
      expect(props.end.properties.coordinate).toBeTruthy();
    });

    it('keeps the four original actions working', () => {
      const enumValues = propsOf('chrome_interact_index').action.enum;

      for (const action of ['click', 'hover', 'double_click', 'right_click']) {
        expect(enumValues).toContain(action);
      }
    });
  });

  describe('action enums replace free-form strings', () => {
    it('chrome_handle_dialog.action is a closed enum', () => {
      const action = propsOf('chrome_handle_dialog').action;

      expect(action.enum).toEqual(['accept', 'dismiss']);
    });
  });

  describe('polymorphic coordinate schemas', () => {
    it('allows array coordinates and does not restrict outer type to object', () => {
      const tools = [
        { tool: 'chrome_interact_index', prop: 'coordinate' },
        { tool: 'chrome_smart_scroll', prop: 'coordinate' },
      ];

      for (const { tool, prop } of tools) {
        const schema = propsOf(tool)[prop];
        expect(schema.type, `${tool}.${prop} should not have outer type object`).toBeUndefined();
        expect(schema.oneOf, `${tool}.${prop} must specify oneOf`).toBeDefined();
        const hasArrayBranch = schema.oneOf.some((b: any) => b.type === 'array');
        expect(hasArrayBranch, `${tool}.${prop} must support array in oneOf`).toBe(true);
      }

      // Verified polymorphic coordinate schemas across active tools
    });
  });

  describe('chrome_batch_actions schema parity', () => {
    it('exposes fields, selector, ref, clear in batch action items', () => {
      const itemProps = propsOf('chrome_batch_actions').actions.items.properties;
      expect(itemProps.ref).toBeDefined();
      expect(itemProps.selector).toBeDefined();
      expect(itemProps.clear).toBeDefined();
      expect(itemProps.fields).toBeDefined();

      const batchItemCoordinate = itemProps.coordinate;
      expect(batchItemCoordinate.type).toBeUndefined();
      expect(batchItemCoordinate.oneOf.some((b: any) => b.type === 'array')).toBe(true);
    });
  });

  describe('chrome_task prune support', () => {
    it('declares the prune action and its cleanup options', () => {
      const props = propsOf('chrome_task');

      expect(props.action.enum).toContain('prune');
      expect(props.olderThanHours).toBeDefined();
      expect(props.olderThanHours.minimum).toBe(1);
      expect(props.olderThanHours.maximum).toBe(8760);
      expect(props.includeStaleActive).toBeDefined();
      expect(props.includeStaleActive.type).toBe('boolean');
      expect(props.dryRun).toBeDefined();
      expect(props.dryRun.type).toBe('boolean');
    });
  });
});
