import {
  commandTabReservation,
  reserveCommandTab,
  withCommandTabReservation,
} from './command-tab-reservation';

describe('command tab reservation', () => {
  it('fails closed when no command context is active', () => {
    expect(reserveCommandTab(41)).toBe(false);
  });

  it('delegates to the active context and rejects duplicate tab reservations', async () => {
    const reserved = new Set<number>();
    const reserve = (tabId: number) => {
      if (reserved.has(tabId)) return false;
      reserved.add(tabId);
      return true;
    };

    await commandTabReservation.run(reserve, async () => {
      expect(reserveCommandTab(41)).toBe(true);
      expect(reserveCommandTab(41)).toBe(false);
      expect(reserveCommandTab(42)).toBe(true);
      await Promise.resolve();
      expect(reserveCommandTab(41)).toBe(false);
    });

    expect(reserveCommandTab(41)).toBe(false);
  });

  it('rejects a concurrent tab reservation until the owner releases it', async () => {
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const owner = withCommandTabReservation(async () => {
      expect(reserveCommandTab(43)).toBe(true);
      expect(reserveCommandTab(43)).toBe(true);
      entered();
      await gate;
    });
    await enteredPromise;

    expect(await withCommandTabReservation(async () => reserveCommandTab(43))).toBe(false);
    release();
    await owner;
    expect(await withCommandTabReservation(async () => reserveCommandTab(43))).toBe(true);
  });
});
