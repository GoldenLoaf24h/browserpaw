import { AsyncLocalStorage } from 'node:async_hooks';

export type CommandTabReserver = (tabId: number) => boolean;

export const commandTabReservation = new AsyncLocalStorage<CommandTabReserver>();
export const commandDisplayAgent = new AsyncLocalStorage<string | undefined>();

const activeTabReservations = new Map<number, symbol>();

function reserveTabInProcess(tabId: number, owned: Map<number, symbol>): boolean {
  if (owned.has(tabId)) return true;
  if (activeTabReservations.has(tabId)) return false;
  const token = Symbol(String(tabId));
  activeTabReservations.set(tabId, token);
  owned.set(tabId, token);
  return true;
}

export async function withCommandTabReservation<T>(operation: () => Promise<T>): Promise<T> {
  if (commandTabReservation.getStore()) return operation();
  const owned = new Map<number, symbol>();
  try {
    return await commandTabReservation.run((tabId) => reserveTabInProcess(tabId, owned), operation);
  } finally {
    for (const [tabId, token] of owned) {
      if (activeTabReservations.get(tabId) === token) activeTabReservations.delete(tabId);
    }
  }
}

export function reserveCommandTab(tabId: number): boolean {
  return commandTabReservation.getStore()?.(tabId) ?? false;
}

export function getActiveTabReservationCount(): number {
  return activeTabReservations.size;
}
