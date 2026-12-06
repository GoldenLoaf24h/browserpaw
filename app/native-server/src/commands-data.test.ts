import { parseCommand } from 'chrome-mcp-shared';
import { dispatchData, time } from './commands-data';

const run = jest.fn(async () => ({ content: [] }));
const dispatch = (...argv: string[]) => dispatchData(parseCommand(argv), run);

beforeEach(() => run.mockClear());

test('validates destructive scope before dispatch', () => {
  expect(() => dispatch('history', 'rm', '--since', '7d', '--until', '1d')).toThrow('--yes');
  expect(() => dispatch('history', 'rm', 'https://example.com', '--since', '7d')).toThrow();
  expect(() => dispatch('bookmark', 'dedupe', '--apply')).toThrow('--folder');
  expect(() => dispatch('cookies', 'list', '--values')).toThrow('scope');
  expect(run).not.toHaveBeenCalled();
});

test('maps bookmarks, tab storage, and cookie metadata without values', () => {
  dispatch('bookmark', 'mv', '12', '--folder', '/Bookmarks bar/Research', '--index', '0');
  expect(run).toHaveBeenLastCalledWith(
    'chrome_bookmarks',
    {
      action: 'mv',
      id: '12',
      folder: '/Bookmarks bar/Research',
      index: 0,
    },
    false,
  );
  dispatch('storage', 'set', 'key', '', '--session', '--tab', '42');
  expect(run).toHaveBeenLastCalledWith('chrome_storage', {
    action: 'set',
    key: 'key',
    value: '',
    area: 'session',
  });
  dispatch('cookies', 'list', '--url', 'https://example.com/path');
  expect(run).toHaveBeenLastCalledWith(
    'chrome_cookies',
    expect.objectContaining({ values: false }),
    false,
  );
  dispatch('cookies', 'list', '--url', 'https://example.com/path', '--values');
  expect(run).toHaveBeenLastCalledWith(
    'chrome_cookies',
    expect.objectContaining({ values: true }),
    false,
  );
  dispatch('bookmark', 'rm', '12', '--recursive');
  expect(run).toHaveBeenLastCalledWith(
    'chrome_bookmarks',
    expect.objectContaining({ action: 'rm', ids: ['12'], recursive: true }),
    false,
  );
});

test('relative history ranges use a common clock', () => {
  const now = Date.UTC(2026, 10, 20);
  expect(time('1d', now)).toBe(Date.UTC(2026, 10, 19));
  expect(time('7d', now)).toBe(Date.UTC(2026, 10, 13));
  expect(time('7d', now, 1)).toBe(Date.UTC(2026, 10, 27));
  expect(time('2026-11-19')).toBe(Date.UTC(2026, 10, 19));
  expect(time(String(Date.UTC(2026, 10, 25)), now, 1)).toBe(Date.UTC(2026, 10, 25));
  expect(() => time('unbounded', now)).toThrow();

  const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
  try {
    dispatch('history', 'search', 'example', '--since', '7d');
    expect(run).toHaveBeenLastCalledWith(
      'chrome_history',
      expect.objectContaining({
        action: 'search',
        since: Date.UTC(2026, 10, 13),
      }),
      false,
    );

    dispatch('cookies', 'set', 'https://example.com/', 'theme', 'dark', '--expires', '7d');
    expect(run).toHaveBeenLastCalledWith(
      'chrome_cookies',
      expect.objectContaining({
        action: 'set',
        name: 'theme',
        value: 'dark',
        expirationDate: Date.UTC(2026, 10, 27) / 1000,
      }),
      false,
    );
  } finally {
    nowSpy.mockRestore();
  }
});

test('rejects impossible calendar dates before destructive history dispatch', () => {
  expect(() => time('2026-02-30')).toThrow(/valid ISO calendar date/);
  expect(() => time('2025-02-29')).toThrow(/valid ISO calendar date/);
  expect(time('2024-02-29')).toBe(Date.UTC(2024, 1, 29));

  expect(() =>
    dispatch('history', 'rm', '--since', '2026-02-01', '--until', '2026-02-30', '--yes'),
  ).toThrow(/valid ISO calendar date/);
  expect(run).not.toHaveBeenCalled();
});
