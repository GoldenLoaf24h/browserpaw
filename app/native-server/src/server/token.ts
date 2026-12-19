import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { assertNoLinks } from '../cli-files';

export const TOKEN_DIR = path.resolve(
  process.env.BROWSERPAW_HOME || path.join(os.homedir(), '.browserpaw'),
);
export const TOKEN_FILE = path.join(TOKEN_DIR, 'token');

const TOKEN_PATTERN = /^[0-9a-fA-F]{48}$|^[0-9a-fA-F]{64}$/;
const TOKEN_READ_LIMIT = 128;
const TOKEN_READ_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

const TOKEN_RETRY_DELAY_MS = 20;
const TOKEN_READ_RETRIES = 5;
const TOKEN_CREATE_READ_RETRIES = 10;
// Tokens are 48 or 64 hex characters. A read shorter than the full generated
// length may be a concurrent writer that has not finished, so retry instead of
// declaring the file corrupt.
const EXPECTED_TOKEN_LENGTH = 64;

function sleepSyncMs(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function isPlausibleTokenPrefix(token: string): boolean {
  return token.length < EXPECTED_TOKEN_LENGTH && /^[0-9a-fA-F]*$/.test(token);
}

export function isValidTokenFormat(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token.trim());
}

let cachedToken: string | null = null;
let initializeChain: Promise<unknown> = Promise.resolve();

/**
 * Serialize initialization within this process and publish the token file
 * atomically so a crash mid-write can never leave a truncated/empty token.
 */
export function initializeBridgeToken(): Promise<string> {
  const next = initializeChain.then(
    () => initializeBridgeTokenLocked(),
    () => initializeBridgeTokenLocked(),
  );
  initializeChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Read the on-disk token, tolerating a concurrent writer that has created the
 * file but not yet finished writing. Returns null only when the file is absent.
 */
async function readExistingTokenAsync(): Promise<string | null> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(TOKEN_FILE, TOKEN_READ_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error('Bridge token must be a regular file with one link');
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      await handle.chmod(0o600);
    }
    const bytes = Buffer.alloc(TOKEN_READ_LIMIT);
    for (let attempt = 0; attempt <= TOKEN_CREATE_READ_RETRIES; attempt++) {
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const token = bytesRead >= bytes.length ? '' : bytes.toString('utf8', 0, bytesRead).trim();
      const shortRead = bytesRead > 0 && stat.size > bytesRead;
      if (!shortRead && isValidTokenFormat(token)) return token;
      // Non-empty, stable content that is neither a valid token nor a
      // plausible short prefix means the file is permanently corrupt.
      if (!shortRead && token && !isPlausibleTokenPrefix(token)) {
        throw new Error('Corrupt bridge token in ' + TOKEN_FILE + ': format invalid');
      }
      if (attempt < TOKEN_CREATE_READ_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, TOKEN_RETRY_DELAY_MS));
      }
    }
    throw new Error('Corrupt bridge token in ' + TOKEN_FILE + ': format invalid');
  } finally {
    await handle.close();
  }
}

/**
 * Create the token file only when it does not already exist. Returns true when
 * this call created the file (and wrote `token`), false when another process
 * already owns it (EEXIST).
 */
async function createTokenExclusive(token: string): Promise<boolean> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(TOKEN_FILE, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  let closed = false;
  try {
    await handle.writeFile(token, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    closed = true;
    return true;
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await fs.promises.rm(TOKEN_FILE, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function initializeBridgeTokenLocked(): Promise<string> {
  assertNoLinks(TOKEN_DIR);
  await fs.promises.mkdir(TOKEN_DIR, { recursive: true, mode: 0o700 });
  assertNoLinks(TOKEN_FILE);
  if (process.platform !== 'win32') {
    const directory = await fs.promises.open(
      TOKEN_DIR,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY,
    );
    try {
      const stat = await directory.stat();
      if ((stat.mode & 0o077) !== 0) await directory.chmod(0o700);
    } finally {
      await directory.close();
    }
  }

  const existing = await readExistingTokenAsync();
  if (existing !== null) {
    cachedToken = existing;
    return existing;
  }

  const freshToken = crypto.randomBytes(32).toString('hex');
  if (await createTokenExclusive(freshToken)) {
    cachedToken = freshToken;
    return freshToken;
  }

  // Another host won the exclusive-create race. Converge on the winner's token
  // so both processes share the exact same value instead of overwriting it.
  const winner = await readExistingTokenAsync();
  if (winner === null) {
    throw new Error('Corrupt bridge token in ' + TOKEN_FILE + ': format invalid');
  }
  cachedToken = winner;
  return winner;
}

export function readBridgeToken(homeDir?: string): string {
  const tokenFile = homeDir ? path.join(path.resolve(homeDir), 'token') : TOKEN_FILE;
  for (let attempt = 0; attempt <= TOKEN_READ_RETRIES; attempt++) {
    let token: string;
    let truncated = false;
    try {
      assertNoLinks(tokenFile);
      const descriptor = fs.openSync(tokenFile, TOKEN_READ_FLAGS);
      try {
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1) {
          throw new Error('Bridge token must be a regular file with one link');
        }
        const bytes = Buffer.alloc(TOKEN_READ_LIMIT);
        const count = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
        token = count === bytes.length ? '' : bytes.toString('utf8', 0, count).trim();
        // A read shorter than the on-disk size means a concurrent
        // truncate/rewrite: retry briefly before declaring corruption.
        truncated = count > 0 && count < stat.size && count < bytes.length;
      } finally {
        fs.closeSync(descriptor);
      }
    } catch (err: any) {
      throw new Error('Bridge token not found or unreadable at ' + tokenFile + ': ' + err.message);
    }
    if (!truncated && isValidTokenFormat(token)) return token;
    if (!truncated && token && !isPlausibleTokenPrefix(token)) {
      // Stable, non-empty content that is still invalid is permanent corruption.
      throw new Error('Corrupt bridge token in ' + tokenFile + ': format invalid');
    }
    if (attempt < TOKEN_READ_RETRIES) sleepSyncMs(TOKEN_RETRY_DELAY_MS);
  }
  throw new Error('Corrupt bridge token in ' + tokenFile + ': format invalid');
}

export function getBridgeToken(): string {
  if (!cachedToken) {
    throw new Error('Bridge token not initialized. Native server must initialize the token first.');
  }
  return cachedToken;
}

export function clearBridgeTokenCache(): void {
  cachedToken = null;
}

export function isValidBridgeToken(provided?: string | null): boolean {
  if (!provided || typeof provided !== 'string') return false;
  let expected: string;
  try {
    expected = getBridgeToken();
  } catch {
    return false;
  }
  const pBuf = Buffer.from(provided);
  const eBuf = Buffer.from(expected);
  if (pBuf.length !== eBuf.length) return false;
  return crypto.timingSafeEqual(pBuf, eBuf);
}
