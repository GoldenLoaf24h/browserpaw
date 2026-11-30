import fs from 'node:fs';
import path from 'node:path';
import { BUNDLED_RECIPE_ROUTES } from './bundled-recipe-routes';

const HOST_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const PLACEHOLDER_PATTERN = /\{\{([a-zA-Z0-9_-]+)\}\}/g;

describe('bundled recipe route table', () => {
  it('keeps unique recipe IDs that correspond to bundled recipe files', () => {
    const ids = Object.keys(BUNDLED_RECIPE_ROUTES);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThan(0);

    const recipesDir = path.resolve(__dirname, '../../../skills/browserpaw/assets/recipes');
    for (const id of ids) {
      const candidates = [`${id}.json`, `${id}.md`].map((name) => path.join(recipesDir, name));
      expect(candidates.some((file) => fs.existsSync(file))).toBe(true);
    }
  });

  it('uses valid host names and URL path templates', () => {
    for (const routes of Object.values(BUNDLED_RECIPE_ROUTES)) {
      expect(Array.isArray(routes)).toBe(true);
      expect(routes!.length).toBeGreaterThan(0);

      for (const route of routes!) {
        expect(route.hosts.length).toBeGreaterThan(0);
        expect(new Set(route.hosts).size).toBe(route.hosts.length);
        expect(new Set(route.paths).size).toBe(route.paths.length);

        for (const host of route.hosts) {
          expect(host).toMatch(HOST_PATTERN);
        }
        for (const routePath of route.paths) {
          expect(routePath).toMatch(/^\//);
          expect(routePath).not.toMatch(/\s|\\/);
          const openCount = (routePath.match(/\{\{/g) || []).length;
          const closeCount = (routePath.match(/\}\}/g) || []).length;
          expect(openCount).toBe(closeCount);
          for (const match of routePath.matchAll(PLACEHOLDER_PATTERN)) {
            expect(match[1]).toMatch(/^[a-zA-Z0-9_-]+$/);
          }
          const concretePath = routePath.replace(PLACEHOLDER_PATTERN, 'sample');
          const parsed = new URL(`https://${route.hosts[0]}${concretePath}`);
          expect(parsed.hostname).toBe(route.hosts[0]);
          expect(parsed.pathname.startsWith('/')).toBe(true);
        }
        for (const segment of route.excludedFirstSegments ?? []) {
          expect(segment).toBe(segment.toLowerCase());
          expect(segment).not.toMatch(/[/?#\s]/);
        }
      }
    }
  });
});
