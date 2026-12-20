import { describe, expect, it } from '@jest/globals';
import {
  commandContext,
  commandHelp,
  commandLockKeys,
  parseCommand,
  searchCommands,
} from 'chrome-mcp-shared';
import { createCommandContext } from './command-context';

describe('structured command metadata', () => {
  it('rejects context flags that a command does not consume', () => {
    expect(() => parseCommand(['setup', '--task', 'abc'])).toThrow('does not accept --task');
    expect(() => parseCommand(['search', 'alpha', '--tab', '12'])).toThrow('does not accept --tab');
    expect(() => parseCommand(['recipe', 'find', '--tab', '12'])).toThrow('does not accept --tab');
    expect(() => parseCommand(['cdp', 'Page.getLayoutMetrics', '--task', 'abc'])).toThrow(
      'cdp does not accept --task',
    );
    expect(parseCommand(['cdp', 'Page.getLayoutMetrics', '--tab', '12']).options.tab).toBe('12');
    expect(() =>
      createCommandContext(
        parseCommand(['cdp', 'Page.getLayoutMetrics']),
        new AbortController().signal,
      ),
    ).toThrow('Select a tab with --tab ID.');
    expect(commandContext('setup')).toEqual({});
    expect(commandContext('cdp')).toEqual({ tab: true });
    expect(commandContext('click')).toMatchObject({ task: true, tab: true, frame: true });
  });

  it('allows saved recipe validation to use the task or tab it verifies', () => {
    expect(parseCommand(['recipe', 'validate', 'example', '--task', 'abc']).options.task).toBe(
      'abc',
    );
    expect(parseCommand(['recipe', 'validate', 'example', '--tab', '12']).options.tab).toBe('12');
  });

  it('declares tabs --windows and select --list as real options', () => {
    expect(parseCommand(['tabs', '--windows']).name).toBe('window list');
    expect(parseCommand(['select', '12', '--list'])).toMatchObject({
      name: 'select',
      operands: ['12'],
    });
  });

  it('rejects retired dispatcher-only flags that are absent from command metadata', () => {
    expect(() => parseCommand(['console', '--wait', '100'])).toThrow('Unknown option');
    expect(() => parseCommand(['emulate', '--reset'])).toThrow('Unknown option');
    expect(() => parseCommand(['scroll', '--pixels', '240'])).toThrow('Unknown option');
  });

  it('shows accurate common options in command help', () => {
    const setup = commandHelp('setup');
    expect(setup).toContain('Common options: --json');
    expect(setup).not.toContain('--task');
    const click = commandHelp('click');
    expect(click).toContain('--task ID');
    expect(click).toContain('--tab ID');
    expect(click).toContain('--frame ID');
  });

  it('returns every explicit tab resource for lock resolution', () => {
    expect(commandLockKeys(parseCommand(['click', '4', '--tab', '01']).options)).toEqual(['tab:1']);
    expect(
      commandLockKeys(
        parseCommand(['tab', 'move', '42', '0']).options,
        'tab move',
        parseCommand(['tab', 'move', '42', '0']).operands,
      ),
    ).toEqual(['profile:tab', 'tab:42']);
    expect(
      commandLockKeys(
        parseCommand(['tab', 'close', '42', '43']).options,
        'tab close',
        parseCommand(['tab', 'close', '42', '43']).operands,
      ),
    ).toEqual(['tab:42', 'tab:43']);
    expect(
      commandLockKeys(
        parseCommand(['group', 'create', '12', '13']).options,
        'group create',
        parseCommand(['group', 'create', '12', '13']).operands,
      ),
    ).toEqual(['profile:group', 'tab:12', 'tab:13']);
    expect(
      commandLockKeys(
        parseCommand(['group', 'ungroup', '14', '15']).options,
        'group ungroup',
        parseCommand(['group', 'ungroup', '14', '15']).operands,
      ),
    ).toEqual(['profile:group', 'tab:14', 'tab:15']);
  });

  it('ranks screenshot first for English and Chinese intent queries', () => {
    expect(searchCommands('如何截图')[0]?.name).toBe('screenshot');
    expect(searchCommands('how to capture a screenshot')[0]?.name).toBe('screenshot');
    expect(searchCommands('截图')[0]?.name).toBe('screenshot');
    expect(searchCommands('screenshot')[0]?.name).toBe('screenshot');
  });

  it('validates context command metadata and bilingual discovery', () => {
    expect(searchCommands('自动路由')[0]?.name).toBe('route');
    expect(searchCommands('切换标签页')[0]?.name).toBe('tab focus');
    expect(searchCommands('下载视频')[0]?.name).toBe('download');
    expect(searchCommands('资源探测')[0]?.name).toBe('text');
    expect(commandHelp('routing')).toContain('route URL');
    expect(commandContext('context')).toEqual({ task: true, tab: true });
    expect(commandContext('context memory')).toEqual({});
    expect(commandContext('context clear')).toEqual({});
    expect(() => parseCommand(['context', '--frame', '0'])).toThrow('does not accept --frame');
    expect(() => parseCommand(['context', 'memory', '--tab', '12'])).toThrow(
      'does not accept --tab',
    );
    expect(() => parseCommand(['context', 'clear', '--task', 'abc'])).toThrow(
      'does not accept --task',
    );
    expect(
      parseCommand(['webfetch', 'https://example.com', '--no-memory']).options['no-memory'],
    ).toBe(true);
    expect(parseCommand(['websearch', 'test', '--no-memory']).options['no-memory']).toBe(true);
    expect(searchCommands('context awareness')[0]?.name).toBe('context');
    expect(searchCommands('站点记忆').some((item) => item.name === 'context memory')).toBe(true);
  });

  it('parses plugin and media dependency management commands', () => {
    expect(parseCommand(['plugin', 'install', 'x-post-detail', '--yes'])).toMatchObject({
      name: 'plugin install',
      operands: ['x-post-detail'],
      options: { yes: true },
    });
    expect(
      parseCommand(['plugin', 'media', 'check', 'x-post-detail', '--intent', 'download']),
    ).toMatchObject({
      name: 'plugin media check',
      operands: ['x-post-detail'],
      options: { intent: 'download' },
    });
    expect(
      parseCommand([
        'plugin',
        'media',
        'check',
        'x-post-detail',
        '--intent',
        'read',
        '--task',
        'task-alpha',
      ]),
    ).toMatchObject({
      name: 'plugin media check',
      operands: ['x-post-detail'],
      options: { intent: 'read', task: 'task-alpha' },
    });
    expect(
      parseCommand([
        'plugin',
        'media',
        'uninstall',
        'x-post-detail',
        '--tool',
        'gallery-dl',
        '--yes',
      ]),
    ).toMatchObject({
      name: 'plugin media uninstall',
      operands: ['x-post-detail'],
      options: { tool: 'gallery-dl', yes: true },
    });
  });
});
