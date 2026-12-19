#!/usr/bin/env node
import { reserveStdoutForProtocol } from './stdout-guard';
import server from './server';
import host from './native-messaging-host';
import { getBrowserPawPort } from './constant';
import { claimTaskLedgerWriter, releaseTaskLedgerWriter } from './browser-task-ledger';

reserveStdoutForProtocol();
try {
  claimTaskLedgerWriter();
} catch (error) {
  const message =
    (error as NodeJS.ErrnoException).code === 'EBUSY'
      ? 'A Native Host already owns this BrowserPaw home. Use a separate BROWSERPAW_HOME for another installation.'
      : error;
  console.error('BrowserPaw host startup failed:', message);
  process.exit(1);
}
host.setServer(server);
host.start();

void Promise.resolve()
  .then(() => server.start(getBrowserPawPort(), host))
  .catch((error: unknown) => {
    console.error('BrowserPaw host startup failed:', error);
  });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void server.stop().finally(() => {
      releaseTaskLedgerWriter();
      process.exit(0);
    });
  });
}
