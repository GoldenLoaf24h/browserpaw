import { describe, expect, it } from '@jest/globals';
import { assertNoPersistedSecrets } from './secret-scan';

describe('persisted secret scanning', () => {
  it.each([
    ['sk-proj-', 'sk-proj-abcDEF0123456789_-xy'],
    ['sk-', 'sk-abcDEF0123456789_-xy'],
    ['xoxb-', 'xoxb-1234567890-abcdefghij'],
    ['xoxp-', 'xoxp-1234567890-abcdefghij'],
    ['ghp_', 'ghp_1234567890abcdef'],
    ['github_pat_', 'github_pat_1234567890abcdef'],
  ])('blocks %s style credential values', (_label, value) => {
    expect(() => assertNoPersistedSecrets(`token is ${value}`, 'recipe')).toThrow(
      /Do not persist credential-like values/,
    );
  });

  it.each(['key', 'auth', 'oauth'])('blocks credential query parameter ?%s=', (key) => {
    expect(() =>
      assertNoPersistedSecrets(`https://example.com/path?${key}=value`, 'recipe'),
    ).toThrow(new RegExp(`Do not persist credential query parameter: ${key}`));
    expect(() =>
      assertNoPersistedSecrets(`https://example.com/path?${key}=value`, 'skill'),
    ).toThrow(/Skill URLs must not contain credential query parameters/);
  });

  it('allows ordinary URLs and values', () => {
    expect(() =>
      assertNoPersistedSecrets('https://example.com/path?theme=dark&lang=en', 'recipe'),
    ).not.toThrow();
    expect(() => assertNoPersistedSecrets('just some ordinary text', 'skill')).not.toThrow();
  });
});
