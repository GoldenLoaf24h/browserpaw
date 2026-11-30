import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

export const TOKEN_DIR = path.resolve(
  process.env.BROWSERPAW_HOME || path.join(os.homedir(), '.browserpaw'),
);
export const TOKEN_FILE = path.join(TOKEN_DIR, 'token');

const TOKEN_PATTERN = /^[0-9a-fA-F]{48}$|^[0-9a-fA-F]{64}$/;
const TOKEN_READ_LIMIT = 128;
const TOKEN_READ_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const { assertNoLinks } = require('../cli-files.cjs') as {
  assertNoLinks(target: string): void;
};

export function isValidTokenFormat(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token.trim());
}

let cachedToken: string | null = null;

export async function initializeBridgeToken(): Promise<string> {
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

  try {
    const handle = await fs.promises.open(TOKEN_FILE, TOKEN_READ_FLAGS);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error('Bridge token must be a regular file with one link');
      }
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        await handle.chmod(0o600);
      }
      const bytes = Buffer.alloc(TOKEN_READ_LIMIT);
      let token = '';
      for (let attempt = 0; attempt <= 5; attempt++) {
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead === bytes.length) break;
        token = bytes.toString('utf8', 0, bytesRead).trim();
        if (token || attempt === 5) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!isValidTokenFormat(token)) {
        throw new Error('Corrupt bridge token in ' + TOKEN_FILE + ': format invalid');
      }
      cachedToken = token;
      return token;
    } finally {
      await handle.close();
    }
  } catch (err: any) {
    if (err.code !== 'ENOENT') {
      throw err;
    }
  }

  const freshToken = crypto.randomBytes(32).toString('hex');
  try {
    await fs.promises.writeFile(TOKEN_FILE, freshToken, {
      flag: 'wx',
      mode: 0o600,
      encoding: 'utf8',
    });
    cachedToken = freshToken;
    return cachedToken;
  } catch (writeErr: any) {
    if (writeErr.code === 'EEXIST') {
      return await initializeBridgeToken();
    }
    throw writeErr;
  }
}

export function readBridgeToken(): string {
  let token: string;
  try {
    assertNoLinks(TOKEN_FILE);
    const descriptor = fs.openSync(TOKEN_FILE, TOKEN_READ_FLAGS);
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error('Bridge token must be a regular file with one link');
      }
      const bytes = Buffer.alloc(TOKEN_READ_LIMIT);
      const count = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
      token = count === bytes.length ? '' : bytes.toString('utf8', 0, count).trim();
    } finally {
      fs.closeSync(descriptor);
    }
  } catch (err: any) {
    throw new Error('Bridge token not found or unreadable at ' + TOKEN_FILE + ': ' + err.message);
  }
  if (!isValidTokenFormat(token)) {
    throw new Error('Corrupt bridge token in ' + TOKEN_FILE + ': format invalid');
  }
  return token;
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
