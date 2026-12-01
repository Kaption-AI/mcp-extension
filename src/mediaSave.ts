import { createHash, randomUUID, type Hash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * mcp.HUB_FILES (monorepo kext/features/mcp/mcp.feature.yaml) — the local hub's side of download_media's save route
 * (mcp.LARGE_MEDIA.7): the extension sends a large file in chunks over the hub socket (`media_save` begin / chunk /
 * commit / abort) and the hub writes it to a private temporary folder, checks its size and SHA-256, and says where it
 * is. Only the hub writes; never the page. Nothing about the file (name, contents) is logged (HUB_FILES.8).
 */

const MiB = 1024 * 1024;
/** mcp.HUB_FILES.1 — what the hub offers on every download_media call. */
export const MEDIA_SAVE_CHUNK_BYTES = 4 * MiB;
export const MEDIA_SAVE_MAX_BYTES = 2 * 1024 * MiB;
/** mcp.HUB_FILES.4 — a transfer with no message for this long is dropped (its partial file deleted). */
export const MEDIA_SAVE_IDLE_MS = 2 * 60_000;
/** mcp.HUB_FILES.5 — saved files older than this are deleted (at start and every hour). */
export const MEDIA_SAVE_TTL_MS = 24 * 60 * 60_000;
export const MEDIA_SAVE_SWEEP_MS = 60 * 60_000;
/** mcp.HUB_FILES.3 — the longest file name, in UTF-8 bytes. */
export const MEDIA_NAME_MAX_BYTES = 120;
export const MEDIA_EXPIRES_HINT = 'Temporary file: Kaption deletes it after 24 hours. Copy it elsewhere to keep it.';
export const MEDIA_KEEP_HINT = 'Saved in the folder set by KAPTION_MEDIA_DIR; Kaption does not delete it.';

export interface MediaSaveOffer {
  v: 1;
  chunk_bytes: number;
  max_bytes: number;
}

export function mediaSaveOffer(): MediaSaveOffer {
  return { v: 1, chunk_bytes: MEDIA_SAVE_CHUNK_BYTES, max_bytes: MEDIA_SAVE_MAX_BYTES };
}

const MIME_EXT: Record<string, string> = {
  'application/pdf': 'pdf', 'application/zip': 'zip', 'application/x-zip-compressed': 'zip',
  'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt', 'text/csv': 'csv', 'application/json': 'json',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/3gpp': '3gp', 'video/webm': 'webm',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav',
  'application/octet-stream': 'bin',
};

/** The extension for a mimetype ("bin" when unknown). */
export function extensionOf(mimetype: unknown): string {
  const base = typeof mimetype === 'string' ? mimetype.split(';')[0].trim().toLowerCase() : '';
  if (MIME_EXT[base]) return MIME_EXT[base];
  const sub = base.split('/')[1] ?? '';
  return /^[a-z0-9]{1,8}$/.test(sub) ? sub : 'bin';
}

/** WhatsApp's hex id at the end of a message id (`true_<chat>_<HEX>` …), safe for a file name. */
function messageHex(messageId: unknown): string {
  if (typeof messageId !== 'string') return '';
  const parts = messageId.split('_');
  for (let i = parts.length - 1; i >= 0; i--) if (/^[A-Za-z0-9]{6,64}$/.test(parts[i])) return parts[i];
  return '';
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Cut a UTF-8 string to at most `max` bytes without splitting a character. */
function cutBytes(s: string, max: number): string {
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/**
 * mcp.HUB_FILES.3 — a safe file name: no path separators, no `..`, no control or reserved characters, no leading
 * dots, at most 120 bytes keeping the extension; otherwise `kaption-<message hex id>.<extension of the mimetype>`.
 */
export function sanitizeFilename(raw: unknown, messageId?: unknown, mimetype?: unknown): string {
  const fallback = () => {
    const hex = messageHex(messageId);
    return `kaption-${hex || Date.now().toString(36)}.${extensionOf(mimetype)}`;
  };
  if (typeof raw !== 'string') return fallback();
  let name = raw.normalize('NFC')
    // Only the last path segment counts.
    .split(/[\\/]/).pop()!
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[<>:"|?*‪-‮⁦-⁩]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name || name === '.' || name === '..') return fallback();
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  if (Buffer.byteLength(name) > MEDIA_NAME_MAX_BYTES) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
    name = cutBytes(ext ? name.slice(0, dot) : name, MEDIA_NAME_MAX_BYTES - Buffer.byteLength(ext)).trim() + ext;
  }
  return name || fallback();
}

/** "a.pdf" → "a (2).pdf". */
function numbered(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

export interface MediaSaveAck {
  transfer: string;
  op: string;
  index?: number;
  ok: boolean;
  saved_to?: string;
  filename?: string;
  expires_hint?: string;
  error?: string;
}

interface Transfer {
  owner: string;
  call: string | null;
  dir: string | null;
  partPath: string;
  name: string;
  fd: number;
  size: number;
  sha256: string;
  written: number;
  nextIndex: number;
  hash: Hash;
  idle: NodeJS.Timeout;
}

export interface MediaSaveOptions {
  /** The temp folder (default os.tmpdir()). */
  tmpDir?: string;
  /** mcp.HUB_FILES.6 — KAPTION_MEDIA_DIR (default process.env). */
  customDir?: string | null;
  now?: () => number;
  log?: (line: string) => void;
}

/** mcp.HUB_FILES.6 — the user's folder if it exists and is writable, else null (and why, logged). */
export function usableCustomDir(dir: string | null | undefined, log: (line: string) => void): string | null {
  if (!dir) return null;
  try {
    const resolved = path.resolve(dir);
    if (!fs.statSync(resolved).isDirectory()) throw new Error('not a folder');
    fs.accessSync(resolved, fs.constants.W_OK);
    return resolved;
  } catch (err) {
    log(`[Kaption AI MCP] KAPTION_MEDIA_DIR is not a writable folder (${(err as Error).message}); using the temp folder`);
    return null;
  }
}

/**
 * mcp.HUB_FILES.2-8 — the transfers in progress and the folder they land in. One instance per hub process.
 */
export class MediaSaveStore {
  readonly root: string;
  private readonly custom: string | null;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly transfers = new Map<string, Transfer>();
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: MediaSaveOptions = {}) {
    this.log = options.log ?? ((line) => console.error(line));
    this.now = options.now ?? Date.now;
    this.root = path.join(options.tmpDir ?? os.tmpdir(), 'kaption-media');
    this.custom = usableCustomDir(options.customDir === undefined ? process.env.KAPTION_MEDIA_DIR : options.customDir, this.log);
  }

  /** mcp.HUB_FILES.5 — delete old files now and every hour (the timer never keeps the process alive). */
  startSweeping(): void {
    this.sweep();
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), MEDIA_SAVE_SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const id of [...this.transfers.keys()]) this.drop(id);
  }

  /** mcp.HUB_FILES.5 — per-download folders under the temp root older than 24 h go (never the custom folder). */
  sweep(): number {
    let removed = 0;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true });
    } catch {
      return 0;
    }
    const busy = new Set([...this.transfers.values()].map((t) => t.dir));
    for (const entry of entries) {
      const full = path.join(this.root, entry.name);
      if (busy.has(full)) continue;
      try {
        const stat = fs.lstatSync(full);
        if (this.now() - stat.mtimeMs > MEDIA_SAVE_TTL_MS) {
          fs.rmSync(full, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // gone already
      }
    }
    if (removed > 0) this.log(`[Kaption AI MCP] Removed ${removed} saved media folder(s) older than 24 h`);
    return removed;
  }

  /** One `media_save` message from extension session `owner`; the answer is the ack to send back. */
  handle(owner: string, params: Record<string, unknown>): MediaSaveAck {
    const transfer = typeof params.transfer === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(params.transfer) ? params.transfer : '';
    const op = String(params.op ?? '');
    const index = typeof params.index === 'number' ? params.index : undefined;
    const ack = (ok: boolean, extra: Partial<MediaSaveAck> = {}): MediaSaveAck => ({ transfer, op, ...(index !== undefined ? { index } : {}), ok, ...extra });
    if (!transfer) return ack(false, { error: 'bad transfer id' });
    try {
      switch (op) {
        case 'begin': return this.begin(owner, transfer, params) ? ack(true) : ack(false, { error: 'refused' });
        case 'chunk': return this.chunk(owner, transfer, params) ? ack(true) : ack(false, { error: 'refused' });
        case 'commit': {
          const saved = this.commit(owner, transfer);
          return saved ? ack(true, saved) : ack(false, { error: 'size or sha256 mismatch' });
        }
        case 'abort':
          if (this.transfers.get(transfer)?.owner === owner) this.drop(transfer);
          return ack(true);
        default:
          return ack(false, { error: 'unknown op' });
      }
    } catch (err) {
      this.log(`[Kaption AI MCP] media save ${op} failed: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
      if (this.transfers.get(transfer)?.owner === owner) this.drop(transfer);
      return ack(false, { error: 'write failed' });
    }
  }

  /** The call a transfer belongs to (to keep that call open, HUB_FILES.7). */
  callOf(transfer: unknown): string | null {
    return typeof transfer === 'string' ? this.transfers.get(transfer)?.call ?? null : null;
  }

  /** mcp.HUB_FILES.4 — the extension's socket closed: its transfers go, partial files deleted. */
  dropOwner(owner: string): void {
    for (const [id, t] of this.transfers) if (t.owner === owner) this.drop(id);
  }

  get active(): number {
    return this.transfers.size;
  }

  private armIdle(id: string): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.log('[Kaption AI MCP] media save idle for 2 minutes; partial file deleted');
      this.drop(id);
    }, MEDIA_SAVE_IDLE_MS);
    timer.unref?.();
    return timer;
  }

  private begin(owner: string, id: string, p: Record<string, unknown>): boolean {
    if (this.transfers.has(id)) return false;
    const size = p.size;
    const sha256 = typeof p.sha256 === 'string' ? p.sha256.toLowerCase() : '';
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > MEDIA_SAVE_MAX_BYTES) return false;
    if (!/^[a-f0-9]{64}$/.test(sha256)) return false;
    const name = sanitizeFilename(p.filename, p.message_id, p.mimetype);
    // mcp.HUB_FILES.2 — a fresh private folder per download (0700), the file 0600; or the person's own folder.
    let dir: string | null = null;
    let base: string;
    if (this.custom) {
      base = this.custom;
    } else {
      fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
      dir = path.join(this.root, randomUUID());
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      base = dir;
    }
    const partPath = path.join(base, `${this.custom ? `.${randomUUID()}-` : ''}${name}.part`);
    const fd = fs.openSync(partPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    this.transfers.set(id, {
      owner, call: typeof p.call === 'string' ? p.call.slice(0, 64) : null, dir, partPath, name, fd, size, sha256,
      written: 0, nextIndex: 0, hash: createHash('sha256'), idle: this.armIdle(id),
    });
    this.log(`[Kaption AI MCP] media save started (${size} bytes)`);
    return true;
  }

  private chunk(owner: string, id: string, p: Record<string, unknown>): boolean {
    const t = this.transfers.get(id);
    if (!t || t.owner !== owner) return false;
    clearTimeout(t.idle);
    t.idle = this.armIdle(id);
    if (p.index !== t.nextIndex || p.offset !== t.written || typeof p.data !== 'string') {
      this.drop(id);
      return false;
    }
    const bytes = Buffer.from(p.data, 'base64');
    if (bytes.length === 0 || bytes.length > MEDIA_SAVE_CHUNK_BYTES * 2 || t.written + bytes.length > t.size) {
      this.drop(id);
      return false;
    }
    let off = 0;
    while (off < bytes.length) off += fs.writeSync(t.fd, bytes, off, bytes.length - off);
    t.hash.update(bytes);
    t.written += bytes.length;
    t.nextIndex++;
    return true;
  }

  private commit(owner: string, id: string): { saved_to: string; filename: string; expires_hint: string } | null {
    const t = this.transfers.get(id);
    if (!t || t.owner !== owner) return null;
    clearTimeout(t.idle);
    const digest = t.hash.digest('hex');
    fs.fsyncSync(t.fd);
    fs.closeSync(t.fd);
    t.fd = -1;
    if (t.written !== t.size || digest !== t.sha256) {
      this.log('[Kaption AI MCP] media save failed its size/SHA-256 check; partial file deleted');
      this.drop(id);
      return null;
    }
    // mcp.HUB_FILES.4 — atomic rename once checked; in the person's folder, never over an existing file.
    const base = path.dirname(t.partPath);
    let finalPath = path.join(base, t.name);
    if (this.custom) {
      for (let n = 2; ; n++) {
        try {
          fs.linkSync(t.partPath, finalPath);
          fs.unlinkSync(t.partPath);
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n > 999) throw err;
          finalPath = path.join(base, numbered(t.name, n));
        }
      }
    } else {
      fs.renameSync(t.partPath, finalPath);
    }
    fs.chmodSync(finalPath, 0o600);
    this.transfers.delete(id);
    this.log(`[Kaption AI MCP] media saved (${t.size} bytes)`);
    return { saved_to: finalPath, filename: path.basename(finalPath), expires_hint: this.custom ? MEDIA_KEEP_HINT : MEDIA_EXPIRES_HINT };
  }

  private drop(id: string): void {
    const t = this.transfers.get(id);
    if (!t) return;
    this.transfers.delete(id);
    clearTimeout(t.idle);
    if (t.fd >= 0) {
      try { fs.closeSync(t.fd); } catch { /* closed */ }
    }
    try { fs.rmSync(t.partPath, { force: true }); } catch { /* gone */ }
    if (t.dir) {
      try { fs.rmSync(t.dir, { recursive: true, force: true }); } catch { /* gone */ }
    }
  }
}
