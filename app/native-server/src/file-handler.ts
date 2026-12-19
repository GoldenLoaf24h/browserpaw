import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import * as net from 'net';
import * as http from 'http';
import * as https from 'https';

import * as dns from 'dns';
import { isPrivateOrLoopbackIp, isPublicHostnameForFakeIp } from 'chrome-mcp-shared';
import { FileLeaseStore } from './file-lease-store';

/**
 * Reject symbolic links and Windows junctions before a path is created or used.
 * Missing paths are allowed; every other lstat failure is propagated.
 */
function assertNotLinkOrJunction(target: string): void {
  try {
    if (fs.lstatSync(target).isSymbolicLink()) {
      throw new Error(`Refusing to use a linked or junctioned temporary path: ${target}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Check whether an IP string belongs to private, loopback, or link-local ranges.
 */
export function isPrivateOrBlockedIp(
  ip: string,
  options?: { allowBenchmarkRange?: boolean },
): boolean {
  return isPrivateOrLoopbackIp(ip, options);
}

/**
 * Validate URL to prevent SSRF against internal/cloud metadata addresses (synchronous format check).
 */
export function assertSafeUrl(fileUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(fileUrl);
  } catch {
    throw new Error(`Invalid file URL: ${fileUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `SSRF Protection: Disallowed protocol '${parsed.protocol}'. Only http: and https: are permitted.`,
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const cleanHost =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

  if (
    cleanHost === 'localhost' ||
    cleanHost.endsWith('.localhost') ||
    cleanHost.endsWith('.local') ||
    cleanHost.endsWith('.localdomain') ||
    cleanHost.endsWith('.internal') ||
    cleanHost.endsWith('.lan') ||
    cleanHost.endsWith('.home.arpa')
  ) {
    throw new Error(`SSRF Protection: Access to local domain '${hostname}' is forbidden.`);
  }

  if (isPrivateOrBlockedIp(cleanHost)) {
    throw new Error(
      `SSRF Protection: Access to private/internal IP address '${hostname}' is forbidden.`,
    );
  }

  return parsed;
}

/**
 * Validate URL and asynchronously resolve hostname to block DNS-rebinding and domain-cloaked SSRF.
 */
export async function assertSafeUrlAsync(fileUrl: string): Promise<URL> {
  const parsed = assertSafeUrl(fileUrl);
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const cleanHost =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

  if (!net.isIP(cleanHost)) {
    try {
      const addresses = await dns.promises.lookup(cleanHost, { all: true });
      const allowBenchmarkRange = isPublicHostnameForFakeIp(cleanHost, {
        strictBenchmarkIp: process.env.BROWSERPAW_STRICT_BENCHMARK_IP === '1',
      });
      for (const record of addresses) {
        if (isPrivateOrBlockedIp(record.address, { allowBenchmarkRange })) {
          throw new Error(
            `SSRF Protection: Hostname '${cleanHost}' resolves to private/internal IP address '${record.address}'.`,
          );
        }
      }
    } catch (err: any) {
      if (err.message?.includes('SSRF Protection:')) {
        throw err;
      }
      throw new Error(`SSRF Protection: Could not resolve hostname '${cleanHost}': ${err.message}`);
    }
  }

  return parsed;
}

/**
 * Maximum download / file upload size limit (50MB).
 */
export const MAX_DOWNLOAD_SIZE = 50 * 1024 * 1024;

const SENSITIVE_PATH_ERROR = 'Access to sensitive directories is prohibited';
const SYMLINK_PATH_ERROR = 'Access to symlinked paths is prohibited';
const SENSITIVE_PATH_PATTERN = new RegExp(
  [
    String.raw`[/\\](?:\.ssh|\.aws|\.gnupg|\.config|\.chrome-mcp|\.browserpaw|\.kube|\.docker|\.env|\.npmrc|\.netrc|\.pypirc|\.git-credentials)(?:[/\\]|$|\.)`,
    String.raw`[/\\]\.config[/\\]gcloud(?:[/\\]|$)`,
    String.raw`[/\\]appdata[/\\]roaming[/\\]gcloud(?:[/\\]|$)`,
    String.raw`[/\\]\.gcloud(?:[/\\]|$)`,
    String.raw`[/\\]library[/\\]keychains[/\\]`,
    String.raw`[/\\]library[/\\]application support[/\\]firefox[/\\]profiles[/\\]`,
    String.raw`[/\\]appdata[/\\]roaming[/\\]mozilla[/\\]firefox[/\\]profiles[/\\]`,
    String.raw`^\/etc\/shadow(?:\/|$)`,
    String.raw`^\/proc\/[^/]+\/environ(?:\/|$)`,
    String.raw`[/\\]snap[/\\]chromium[/\\]common[/\\]chromium[/\\]`,
    String.raw`[/\\]\.var[/\\]app[/\\][^/\\]+[/\\]config[/\\]`,
  ].join('|'),
  'i',
);
const BROWSER_PROFILE_ROOT =
  /\/(?:appdata\/local\/(?:google\/chrome(?: beta| dev| sxs)?|chromium|microsoft\/edge(?: beta| dev| sxs)?|bravesoftware\/brave-browser(?:-beta|-nightly)?|vivaldi)\/user data|library\/application support\/(?:google\/chrome(?: beta| dev| canary)?|chromium|microsoft edge(?: beta| dev| canary)?|bravesoftware\/brave-browser(?:-beta|-nightly)?|vivaldi))\//i;
const BROWSER_CREDENTIAL_FILE =
  /\/(?:local state|login data(?: for account)?|cookies|web data)(?:-(?:journal|wal|shm))?$/i;

function sensitivePathVariants(candidatePath: string): string[] {
  const normalized = path.posix.normalize(candidatePath.replace(/\\/g, '/'));
  const variants = [normalized];
  const withoutDrive = normalized.replace(/^[a-z]:\//i, '/');
  if (withoutDrive !== normalized) variants.push(withoutDrive);
  return variants;
}

export function isSensitivePath(candidatePath: string): boolean {
  if (!candidatePath) return false;
  return sensitivePathVariants(candidatePath).some(
    (normalized) =>
      SENSITIVE_PATH_PATTERN.test(normalized) ||
      (BROWSER_PROFILE_ROOT.test(normalized) && BROWSER_CREDENTIAL_FILE.test(normalized)),
  );
}

function lstatIfExists(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

export function assertNotSensitivePath(candidatePath: string): void {
  const resolved = path.resolve(candidatePath);
  if (isSensitivePath(resolved)) {
    throw new Error(SENSITIVE_PATH_ERROR);
  }

  let existing = resolved;
  let existingStats = lstatIfExists(existing);
  if (existingStats?.isSymbolicLink()) {
    throw new Error(SYMLINK_PATH_ERROR);
  }

  const nonExistentTail: string[] = [];
  while (!existingStats) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    nonExistentTail.unshift(path.basename(existing));
    existing = parent;
    existingStats = lstatIfExists(existing);
  }

  let canonicalBase = existing;
  try {
    canonicalBase = fs.realpathSync(existing);
  } catch {
    // Best-effort resolution: unreadable paths fall through to the caller's own checks.
  }
  const canonicalResolved =
    nonExistentTail.length > 0 ? path.join(canonicalBase, ...nonExistentTail) : canonicalBase;
  if (isSensitivePath(canonicalResolved)) {
    throw new Error(SENSITIVE_PATH_ERROR);
  }
}

/**
 * Custom DNS lookup for HTTP/HTTPS agents that validates resolved IP addresses
 * immediately when the TCP connection is initiated, eliminating TOCTOU DNS rebinding windows.
 */
export function safeLookup(
  hostname: string,
  options: dns.LookupOptions | number,
  callback: (err: NodeJS.ErrnoException | null, address?: any, family?: number) => void,
): void {
  const cb = typeof options === 'function' ? options : callback;
  const opts =
    typeof options === 'function'
      ? {}
      : typeof options === 'number'
        ? { family: options }
        : options || {};

  const cleanHost = hostname
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[|\]$/g, '');
  if (
    cleanHost === 'localhost' ||
    cleanHost.endsWith('.localhost') ||
    cleanHost.endsWith('.local') ||
    cleanHost.endsWith('.localdomain') ||
    cleanHost.endsWith('.internal') ||
    cleanHost.endsWith('.lan') ||
    cleanHost.endsWith('.home.arpa')
  ) {
    cb(
      new Error(`SSRF Protection: Access to local domain '${hostname}' is forbidden.`),
      '' as any,
      4,
    );
    return;
  }
  if (net.isIP(cleanHost) && isPrivateOrBlockedIp(cleanHost)) {
    cb(
      new Error(
        `SSRF Protection: Access to private/internal IP address '${hostname}' is forbidden.`,
      ),
      '' as any,
      4,
    );
    return;
  }

  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) {
      cb(err, '' as any, 4);
      return;
    }
    const records = Array.isArray(addresses) ? addresses : [addresses];
    if (!records || records.length === 0) {
      const notFoundErr: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
      notFoundErr.code = 'ENOTFOUND';
      cb(notFoundErr, '' as any, 4);
      return;
    }
    const allowBenchmarkRange = isPublicHostnameForFakeIp(cleanHost, {
      strictBenchmarkIp: process.env.BROWSERPAW_STRICT_BENCHMARK_IP === '1',
    });
    for (const record of records) {
      const addr = typeof record === 'string' ? record : record?.address;
      if (!addr || isPrivateOrBlockedIp(addr, { allowBenchmarkRange })) {
        cb(
          new Error(
            `SSRF Protection: Hostname '${hostname}' resolves to private/internal IP address '${addr || 'unknown'}'.`,
          ),
          '' as any,
          4,
        );
        return;
      }
    }
    if (opts && typeof opts === 'object' && (opts as any).all) {
      cb(null, addresses as any, 4);
      return;
    }
    const first = records[0];
    const addr = typeof first === 'string' ? first : first?.address;
    const fam = typeof first === 'string' ? 4 : first?.family || 4;
    cb(null, addr, fam);
  });
}

const safeHttpAgent = new http.Agent({ lookup: safeLookup, keepAlive: false });
const safeHttpsAgent = new https.Agent({ lookup: safeLookup, keepAlive: false });

export function getSafeAgent(parsedUrl: URL): http.Agent | https.Agent {
  return parsedUrl.protocol === 'https:' ? safeHttpsAgent : safeHttpAgent;
}

interface NativeDownloadResponse {
  status: number;
  statusText: string;
  ok: boolean;
  headers: { get(name: string): string | null };
  body: http.IncomingMessage;
}

/**
 * Minimal GET client built on Node's native http/https stack. node-fetch@2
 * pulled whatwg-url/tr46 into the bundled host and emitted a DEP0040 punycode
 * warning on every invocation; the native client keeps the same SSRF-safe
 * agent/lookup and manual redirect handling without that dependency.
 */
function requestDownload(url: string, signal: AbortSignal): Promise<NativeDownloadResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'https:' ? https : http;
    const request = client.request(
      parsed,
      {
        method: 'GET',
        agent: getSafeAgent(parsed),
        signal,
        headers: {
          'user-agent': 'BrowserPaw',
          accept: '*/*',
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        resolve({
          status,
          statusText: response.statusMessage || `HTTP ${status}`,
          ok: status >= 200 && status < 300,
          headers: {
            get(name: string) {
              const value = response.headers[name.toLowerCase()];
              return Array.isArray(value) ? value.join(', ') : (value ?? null);
            },
          },
          body: response,
        });
      },
    );
    request.on('error', reject);
    request.end();
  });
}

export interface FileHandlerOptions {
  tempDir?: string;
  now?: () => number;
  downloadTimeoutMs?: number;
}

/**
 * File handler for managing file uploads through the native messaging host
 */
export class FileHandler {
  private tempDir: string;
  private leaseStore: FileLeaseStore;
  private now: () => number;
  private downloadTimeoutMs: number;

  constructor(options: FileHandlerOptions = {}) {
    // Create a temp directory for file operations
    this.tempDir = path.resolve(options.tempDir || path.join(os.tmpdir(), 'chrome-mcp-uploads'));
    this.now = options.now || Date.now;
    this.downloadTimeoutMs =
      Number.isFinite(options.downloadTimeoutMs) && Number(options.downloadTimeoutMs) > 0
        ? Number(options.downloadTimeoutMs)
        : 30000;
    assertNotLinkOrJunction(this.tempDir);
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true, mode: 0o700 });
    } else if (process.platform !== 'win32') {
      fs.chmodSync(this.tempDir, 0o700);
    }
    this.leaseStore = new FileLeaseStore({
      rootDir: this.tempDir,
      now: this.now,
    });
    // Clean up old temporary files upon startup and schedule periodic cleanup
    try {
      this.cleanupOldFiles();
    } catch {}
    const cleanupTimer = setInterval(() => this.cleanupOldFiles(), 30 * 60 * 1000);
    cleanupTimer.unref();
  }

  getLeaseRecoveryError(): string | null {
    return this.leaseStore.getMetadataError();
  }

  getActiveLeaseStatus(): { count: number; uncertain: boolean } {
    if (this.leaseStore.getMetadataError()) {
      return { count: 0, uncertain: true };
    }
    try {
      this.leaseStore.cleanupExpired();
      return { count: this.leaseStore.list().length, uncertain: false };
    } catch {
      return { count: 0, uncertain: true };
    }
  }

  /**
   * Helper to compute safe destination path inside this.tempDir, forbidding path traversal
   */
  private getSafeTempFilePath(
    fileName?: string,
    defaultPrefix = 'upload',
  ): { filePath: string; fileName: string } {
    let rawName = fileName;
    if (rawName) {
      // Normalize both POSIX and Windows separators for cross-platform traversal prevention
      const sanitized = rawName.trim().replace(/\\/g, '/');
      rawName = path.basename(sanitized);
    }
    if (!rawName || rawName === '.' || rawName === '..') {
      rawName = `${defaultPrefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.bin`;
    }

    const resolvedTempDir = path.resolve(this.tempDir);
    // Isolate each request inside its own unique subdirectory using randomUUID
    // to preserve the original filename/extension on disk without collision across concurrent requests.
    assertNotLinkOrJunction(resolvedTempDir);
    const requestDir = path.join(resolvedTempDir, crypto.randomUUID());
    assertNotLinkOrJunction(requestDir);
    fs.mkdirSync(requestDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(requestDir, 0o700);

    const resolvedPath = path.resolve(requestDir, rawName);

    const normTempDir =
      process.platform === 'win32' ? resolvedTempDir.toLowerCase() : resolvedTempDir;
    const normPath = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;

    if (!normPath.startsWith(normTempDir + path.sep)) {
      throw new Error(
        'Access denied: target path must reside strictly within the temporary directory',
      );
    }

    return { filePath: resolvedPath, fileName: rawName };
  }

  /**
   * Handle file preparation request from the extension
   */
  async handleFileRequest(request: any): Promise<any> {
    const {
      action,
      fileUrl,
      base64Data,
      fileName,
      filePath,
      assetId,
      leaseId,
      delivery,
      keep,
      consumer,
      tabId,
      documentId,
      leases,
      leaseIds,
    } = request;

    try {
      switch (action) {
        case 'prepareFile': {
          let prepared: any;
          if (fileUrl) {
            prepared = await this.downloadFile(fileUrl, fileName);
          } else if (typeof base64Data === 'string') {
            prepared = await this.saveBase64File(base64Data, fileName);
          } else if (filePath) {
            prepared = await this.verifyFile(filePath);
          }
          return prepared
            ? this.attachLease(prepared, fileName)
            : { success: false, error: 'No file source provided' };
        }

        case 'readBase64File': {
          if (!filePath) return { success: false, error: 'filePath is required' };
          return await this.readBase64File(filePath);
        }

        case 'cleanupFile':
          return await this.cleanupFile(filePath);

        case 'retainFileLease':
        case 'retain':
          return this.leaseStore.retain({
            assetId,
            leaseId,
            delivery,
            keep: keep || consumer?.keep,
            consumer: consumer || { tabId, documentId, keep },
          });

        case 'renewFileLease':
        case 'renew':
          return this.leaseStore.renew({ assetId, leaseId });

        case 'releaseFileLease':
        case 'release':
          return this.leaseStore.release({ assetId, leaseId });

        case 'reconcileFileLeases':
        case 'reconcile':
          return this.leaseStore.reconcile({
            leases,
            leaseIds,
          });

        default:
          return {
            success: false,
            error: `Unknown file action: ${action}`,
          };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private attachLease(prepared: any, requestedName?: string): any {
    if (!prepared?.success || !prepared.filePath || !this.leaseStore.contains(prepared.filePath)) {
      return prepared;
    }
    try {
      const lease = this.leaseStore.create(
        prepared.filePath,
        prepared.fileName || requestedName || path.basename(prepared.filePath),
        Number(prepared.size) || 0,
      );
      return {
        ...prepared,
        assetId: lease.assetId,
        leaseId: lease.leaseId,
        handle: {
          assetId: lease.assetId,
          leaseId: lease.leaseId,
          filePath: lease.filePath,
          fileName: lease.fileName,
          size: lease.size,
        },
      };
    } catch (error) {
      try {
        fs.unlinkSync(prepared.filePath);
        const parent = path.dirname(path.resolve(prepared.filePath));
        if (parent !== path.resolve(this.tempDir)) fs.rmdirSync(parent);
      } catch {}
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Download a file from URL and save to temp directory
   */
  private async downloadFile(fileUrl: string, fileName?: string): Promise<any> {
    const DOWNLOAD_TIMEOUT_MS = this.downloadTimeoutMs;
    const controller = new AbortController();
    let response: any;
    let fileStream: ReturnType<typeof fs.createWriteStream> | undefined;
    let filePath: string | undefined;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      response?.body?.destroy?.();
      fileStream?.destroy();
      controller.abort();
    }, DOWNLOAD_TIMEOUT_MS);
    const assertSafeDownloadUrl = (url: string) =>
      new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(controller.signal.reason);
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        controller.signal.addEventListener('abort', onAbort, { once: true });
        void assertSafeUrlAsync(url)
          .then(() => resolve(), reject)
          .finally(() => {
            controller.signal.removeEventListener('abort', onAbort);
          });
      });

    try {
      let currentUrl = fileUrl;
      const MAX_REDIRECTS = 5;
      let redirectCount = 0;

      while (true) {
        await assertSafeDownloadUrl(currentUrl);
        response = await requestDownload(currentUrl, controller.signal);
        controller.signal.throwIfAborted();
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          try {
            response.body?.destroy?.();
          } catch {
            // ignore cleanup error
          }
          redirectCount++;
          if (redirectCount > MAX_REDIRECTS) {
            throw new Error(`Too many redirects (limit ${MAX_REDIRECTS})`);
          }
          const location = response.headers.get('location');
          if (!location) {
            throw new Error(`Redirect status ${response.status} missing Location header`);
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
        break;
      }

      if (!response.ok) {
        throw new Error(`Failed to download file: ${response.statusText}`);
      }

      // Early Content-Length check if provided by upstream server
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const contentLength = parseInt(contentLengthHeader, 10);
        if (!isNaN(contentLength) && contentLength > MAX_DOWNLOAD_SIZE) {
          throw new Error(`File size exceeds limit of ${MAX_DOWNLOAD_SIZE} bytes (50MB)`);
        }
      }

      const candidateName = fileName || this.generateFileName(currentUrl);
      const destination = this.getSafeTempFilePath(candidateName, 'download');
      const finalFilePath = destination.filePath;
      filePath = finalFilePath;
      const finalFileName = destination.fileName;
      if (!response.body) throw new Error('Download response has no body');

      // Stream response to disk with running size counter to avoid OOM and event loop blocking
      const stream = fs.createWriteStream(finalFilePath, { mode: 0o600 });
      fileStream = stream;
      let downloadedBytes = 0;

      await new Promise<void>((resolve, reject) => {
        let completed = false;
        const cleanup = () => {
          if (completed) return false;
          completed = true;
          controller.signal.removeEventListener('abort', onAbort);
          return true;
        };
        const fail = (error: unknown) => {
          if (!cleanup()) return;
          response.body.destroy();
          stream.destroy();
          controller.abort();
          reject(error);
        };
        const onAbort = () => fail(new Error(`Download timed out after ${DOWNLOAD_TIMEOUT_MS}ms`));

        response.body.on('data', (chunk: Buffer) => {
          downloadedBytes += chunk.length;
          if (downloadedBytes > MAX_DOWNLOAD_SIZE) {
            fail(
              new Error(
                `Download exceeded maximum allowed size of ${MAX_DOWNLOAD_SIZE} bytes (50MB)`,
              ),
            );
          }
        });

        response.body.on('error', (err: Error) => {
          fail(err);
        });

        stream.on('error', (err: Error) => {
          fail(err);
        });

        stream.on('finish', () => {
          if (cleanup()) resolve();
        });

        controller.signal.addEventListener('abort', onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
        response.body.pipe(stream);
      });

      return {
        success: true,
        filePath: finalFilePath,
        fileName: finalFileName,
        size: downloadedBytes,
      };
    } catch (error) {
      controller.abort();
      response?.body?.destroy?.();
      fileStream?.destroy();
      if (fileStream) {
        await new Promise<void>((resolve) => {
          if (fileStream!.closed) return resolve();
          fileStream!.once('close', () => resolve());
        });
      }
      if (filePath) {
        try {
          if (fs.existsSync(filePath)) await fs.promises.unlink(filePath);
          const parent = path.dirname(filePath);
          if (parent !== path.resolve(this.tempDir))
            await fs.promises.rmdir(parent).catch(() => {});
        } catch {}
      }
      throw new Error(
        `Failed to download file from URL: ${timedOut ? `Download timed out after ${DOWNLOAD_TIMEOUT_MS}ms` : error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Save base64 data as a file
   */
  private async saveBase64File(base64Data: string, fileName?: string): Promise<any> {
    try {
      // Remove data URL prefix if present
      const base64Content = base64Data.replace(/^data:.*?;base64,/, '');

      // Early fast rejection before allocating large buffers in memory
      const estimatedSize = Math.floor((base64Content.length * 3) / 4);
      if (estimatedSize > MAX_DOWNLOAD_SIZE + 1024) {
        throw new Error(`File size exceeds limit of ${MAX_DOWNLOAD_SIZE} bytes (50MB)`);
      }

      // Convert base64 to buffer
      const buffer = Buffer.from(base64Content, 'base64');
      if (buffer.length > MAX_DOWNLOAD_SIZE) {
        throw new Error(`File size exceeds limit of ${MAX_DOWNLOAD_SIZE} bytes (50MB)`);
      }

      const candidateName =
        fileName || `upload-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.bin`;
      const { filePath, fileName: finalFileName } = this.getSafeTempFilePath(
        candidateName,
        'upload',
      );

      // Save to file asynchronously to prevent blocking the event loop
      await fs.promises.writeFile(filePath, buffer, { mode: 0o600 });

      return {
        success: true,
        filePath: filePath,
        fileName: finalFileName,
        size: buffer.length,
      };
    } catch (error) {
      throw new Error(
        `Failed to save base64 file: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Verify that a file exists and is accessible
   */
  private async verifyFile(filePath: string): Promise<any> {
    try {
      assertNotSensitivePath(filePath);
      // Check if file exists
      if (!fs.existsSync(filePath)) {
        throw new Error(`File does not exist: ${filePath}`);
      }

      // Get file stats
      const stats = fs.statSync(filePath);

      // Check if it's actually a file
      if (!stats.isFile()) {
        throw new Error(`Path is not a file: ${filePath}`);
      }

      // Check if file is readable
      fs.accessSync(filePath, fs.constants.R_OK);

      return {
        success: true,
        filePath: filePath,
        fileName: path.basename(filePath),
        size: stats.size,
      };
    } catch (error) {
      throw new Error(`Failed to verify file: ${error}`);
    }
  }

  /**
   * Read file content and return as base64 string
   */
  private async readBase64File(filePath: string): Promise<any> {
    try {
      const resolvedPath = path.resolve(filePath);
      const resolvedTempDir = path.resolve(this.tempDir);
      const normalizedPath =
        process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
      const normalizedTempDir =
        process.platform === 'win32' ? resolvedTempDir.toLowerCase() : resolvedTempDir;
      if (!normalizedPath.startsWith(normalizedTempDir + path.sep)) {
        return {
          success: false,
          error: 'Access denied: filePath must be strictly within the temp directory',
        };
      }

      if (!fs.existsSync(resolvedPath)) {
        throw new Error(`File does not exist: ${filePath}`);
      }
      const stats = fs.statSync(resolvedPath);
      if (!stats.isFile()) {
        throw new Error(`Path is not a file: ${filePath}`);
      }
      if (stats.size > MAX_DOWNLOAD_SIZE) {
        throw new Error(`File size exceeds limit of ${MAX_DOWNLOAD_SIZE} bytes (50MB)`);
      }
      // Chrome Native Messaging pipe ceiling is 1MB. Base64 encoding inflates binary by 33%.
      // Files > 700KB produce > 933KB Base64 + JSON metadata > 1MB, which will crash the Native Messaging pipe.
      const MAX_PIPE_BASE64_BYTES = 700 * 1024;
      if (stats.size > MAX_PIPE_BASE64_BYTES) {
        throw new Error(
          `File size (${stats.size} bytes) exceeds limit of 700KB for native messaging base64 pipe. Access directly via filePath: "${resolvedPath}"`,
        );
      }
      const buf = await fs.promises.readFile(resolvedPath);
      const base64 = buf.toString('base64');
      return {
        success: true,
        filePath: resolvedPath,
        fileName: path.basename(resolvedPath),
        size: stats.size,
        base64Data: base64,
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Clean up a temporary file
   */
  private async cleanupFile(filePath: string): Promise<any> {
    try {
      // Only allow cleanup of files strictly inside our temp directory
      const resolvedPath = path.resolve(filePath);
      const resolvedTempDir = path.resolve(this.tempDir);
      const normalizedPath =
        process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
      const normalizedTempDir =
        process.platform === 'win32' ? resolvedTempDir.toLowerCase() : resolvedTempDir;
      if (!normalizedPath.startsWith(normalizedTempDir + path.sep)) {
        return {
          success: false,
          error: 'Can only cleanup files strictly within temp directory',
        };
      }
      if (this.leaseStore.isMetadataPath(resolvedPath)) {
        return { success: false, error: 'Cannot clean up lease metadata directly' };
      }

      const released = this.leaseStore.releaseByPath(resolvedPath);
      if (!released.success) return released;

      if (fs.existsSync(resolvedPath)) {
        await fs.promises.unlink(resolvedPath);
      }
      const parentDir = path.dirname(resolvedPath);
      if (parentDir !== resolvedTempDir) {
        const normParent = process.platform === 'win32' ? parentDir.toLowerCase() : parentDir;
        if (normParent.startsWith(normalizedTempDir + path.sep)) {
          // Only remove empty directory using rmdir; preserves any sibling files
          await fs.promises.rmdir(parentDir).catch(() => {});
        }
      }

      return {
        success: true,
        message: 'File cleaned up successfully',
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to cleanup file: ${error}`,
      };
    }
  }

  /**
   * Generate a filename from URL or create a unique one
   */
  private generateFileName(url?: string): string {
    if (url) {
      try {
        const urlObj = new URL(url);
        const pathname = urlObj.pathname;
        const basename = path.basename(pathname);
        if (basename && basename !== '/') {
          // Add random suffix to avoid collisions
          const ext = path.extname(basename);
          const name = path.basename(basename, ext);
          const randomSuffix = crypto.randomBytes(4).toString('hex');
          return `${name}-${randomSuffix}${ext}`;
        }
      } catch {
        // Invalid URL, fall through to generate random name
      }
    }

    // Generate random filename
    return `upload-${crypto.randomBytes(8).toString('hex')}.bin`;
  }

  /**
   * Clean up old temporary files (older than 1 hour)
   */
  cleanupOldFiles(): void {
    try {
      const metadataError = this.leaseStore.getMetadataError();
      if (metadataError) {
        console.error(
          'Automatic file cleanup skipped because lease metadata is unavailable:',
          metadataError,
        );
        return;
      }
      this.leaseStore.cleanupExpired();
      const now = this.now();
      const oneHour = 60 * 60 * 1000;
      const activeDirectories = new Set(
        this.leaseStore
          .list()
          .map((lease) => comparablePath(path.dirname(path.resolve(lease.filePath)))),
      );

      assertNotLinkOrJunction(this.tempDir);
      const entries = fs.readdirSync(this.tempDir);
      for (const entry of entries) {
        const entryPath = path.join(this.tempDir, entry);
        try {
          if (
            this.leaseStore.isMetadataPath(entryPath) ||
            activeDirectories.has(comparablePath(entryPath))
          ) {
            continue;
          }
          const lstats = fs.lstatSync(entryPath);
          if (lstats.isSymbolicLink()) {
            continue;
          }
          if (now - lstats.mtimeMs > oneHour) {
            const isUuidDir =
              lstats.isDirectory() &&
              /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry);
            if (isUuidDir) {
              fs.rmSync(entryPath, { recursive: true, force: true });
            } else if (lstats.isFile()) {
              fs.unlinkSync(entryPath);
            }
          }
        } catch {}
      }
    } catch (error) {
      console.error('Error cleaning up old files:', error);
    }
  }
}

export default new FileHandler();
