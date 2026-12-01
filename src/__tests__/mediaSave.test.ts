/**
 * mcp.HUB_FILES (monorepo kext/features/mcp/mcp.feature.yaml) — the hub writes large files the extension sends in
 * chunks: safe names, private folders, the size/SHA-256 check, atomic rename, cleanup, and no collisions.
 */
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MEDIA_SAVE_CHUNK_BYTES, MEDIA_SAVE_IDLE_MS, MEDIA_SAVE_TTL_MS, MediaSaveStore, sanitizeFilename } from '../mediaSave';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const quiet = () => undefined;
let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaption-hub-test-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  jest.useRealTimers();
});

/** Send `file` through the store the way the extension does; returns the commit ack. */
function send(store: MediaSaveStore, file: Buffer, opts: { transfer?: string; filename?: unknown; owner?: string; sha256?: string } = {}) {
  const transfer = opts.transfer ?? 't1';
  const owner = opts.owner ?? 's1';
  const begin = store.handle(owner, { op: 'begin', transfer, call: 'req_1', filename: opts.filename ?? 'report.pdf', mimetype: 'application/pdf', message_id: 'true_15555550101@c.us_ABCDEF0123', size: file.length, sha256: opts.sha256 ?? sha(file) });
  if (!begin.ok) return begin;
  let index = 0;
  for (let offset = 0; offset < file.length; offset += MEDIA_SAVE_CHUNK_BYTES, index++) {
    const data = file.subarray(offset, offset + MEDIA_SAVE_CHUNK_BYTES).toString('base64');
    const ack = store.handle(owner, { op: 'chunk', transfer, index, offset, data });
    if (!ack.ok) return ack;
  }
  return store.handle(owner, { op: 'commit', transfer });
}

describe('mcp.HUB_FILES.3 file names', () => {
  it.each([
    ['../../etc/passwd', 'passwd'],
    ['..\\..\\Windows\\system32\\evil.dll', 'evil.dll'],
    ['/abs/path/report.pdf', 'report.pdf'],
    ['..', null],
    ['.hidden', 'hidden'],
    ['a\u0000b\u001fc.pdf', 'abc.pdf'],
    ['what?<is>|"this":*.pdf', 'what__is___this___.pdf'],
    ['CON.txt', '_CON.txt'],
    ['  spaced  name .pdf  ', 'spaced name .pdf'],
    ['‮fdp.exe', '_fdp.exe'],
  ])('%j → %j', (raw, expected) => {
    const name = sanitizeFilename(raw, 'true_1@c.us_ABCDEF0123', 'application/pdf');
    if (expected === null) expect(name).toBe('kaption-ABCDEF0123.pdf');
    else expect(name).toBe(expected);
    expect(name).not.toMatch(/[\\/]/);
    expect(name.startsWith('.')).toBe(false);
  });

  it('caps at 120 bytes and keeps the extension (multi-byte safe)', () => {
    const name = sanitizeFilename(`${'é'.repeat(200)}.docx`);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(120);
    expect(name.endsWith('.docx')).toBe(true);
    expect(name).not.toContain('�');
  });

  it('no name: kaption-<message hex>.<mimetype extension>', () => {
    expect(sanitizeFilename(null, 'false_123@g.us_3EB0C5680ABC_456@lid', 'video/mp4')).toBe('kaption-3EB0C5680ABC.mp4');
    expect(sanitizeFilename('', 'x', 'application/x-unknown-thing')).toMatch(/^kaption-[a-z0-9]+\.bin$/);
  });
});

describe('mcp.HUB_FILES.2, 4 private folders, checks and the atomic rename', () => {
  it('a 21 MB file lands byte for byte in <tmp>/kaption-media/<uuid>/<name>, 0700 / 0600, no .part left', () => {
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: null, log: quiet });
    const file = randomBytes(21 * 1024 * 1024 + 17);
    const ack = send(store, file);
    expect(ack).toMatchObject({ ok: true, op: 'commit', filename: 'report.pdf' });
    const saved = ack.saved_to!;
    expect(path.dirname(path.dirname(saved))).toBe(path.join(tmp, 'kaption-media'));
    expect(path.basename(path.dirname(saved))).toMatch(/^[0-9a-f-]{36}$/);
    expect(sha(fs.readFileSync(saved))).toBe(sha(file));
    expect(fs.readdirSync(path.dirname(saved))).toEqual(['report.pdf']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.dirname(saved)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
    }
    expect(ack.expires_hint).toMatch(/24 hours/);
    expect(store.active).toBe(0);
  });

  it('a traversal name never leaves the per-download folder', () => {
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: null, log: quiet });
    const ack = send(store, randomBytes(1000), { filename: '../../../outside.txt' });
    expect(path.dirname(path.dirname(ack.saved_to!))).toBe(path.join(tmp, 'kaption-media'));
    expect(fs.existsSync(path.join(tmp, 'outside.txt'))).toBe(false);
  });

  it('two downloads of the same name never collide', () => {
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: null, log: quiet });
    const a = send(store, randomBytes(5000), { transfer: 'a' });
    const b = send(store, randomBytes(6000), { transfer: 'b' });
    expect(a.saved_to).not.toBe(b.saved_to);
    expect(fs.statSync(a.saved_to!).size).toBe(5000);
    expect(fs.statSync(b.saved_to!).size).toBe(6000);
  });

  it('a SHA-256 mismatch deletes the partial file and its folder', () => {
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: null, log: quiet });
    const ack = send(store, randomBytes(9000), { sha256: 'ab'.repeat(32) });
    expect(ack).toMatchObject({ ok: false, op: 'commit' });
    expect(fs.readdirSync(path.join(tmp, 'kaption-media'))).toEqual([]);
  });

  it('an out-of-order chunk, a chunk past the size or a stranger session is refused and cleaned up', () => {
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: null, log: quiet });
    const file = randomBytes(5 * 1024 * 1024);
    expect(store.handle('s1', { op: 'begin', transfer: 'x', size: file.length, sha256: sha(file), filename: 'a.bin' }).ok).toBe(true);
    expect(store.handle('s2', { op: 'chunk', transfer: 'x', index: 0, offset: 0, data: file.toString('base64') }).ok).toBe(false);
    expect(store.handle('s1', { op: 'chunk', transfer: 'x', index: 1, offset: 0, data: 'AAAA' }).ok).toBe(false);
    expect(store.active).toBe(0);
    expect(fs.readdirSync(path.join(tmp, 'kaption-media'))).toEqual([]);
    expect(store.handle('s1', { op: 'begin', transfer: 'y', size: 3, sha256: sha(Buffer.from('abc')) }).ok).toBe(true);
    expect(store.handle('s1', { op: 'chunk', transfer: 'y', index: 0, offset: 0, data: Buffer.from('abcd').toString('base64') }).ok).toBe(false);
  });

  it('refuses a size over 2 GB or a bad sha256 at begin', () => {
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: null, log: quiet });
    expect(store.handle('s1', { op: 'begin', transfer: 'z', size: 3 * 1024 ** 3, sha256: 'ab'.repeat(32) }).ok).toBe(false);
    expect(store.handle('s1', { op: 'begin', transfer: 'z', size: 10, sha256: 'nothex' }).ok).toBe(false);
  });

  it('abort and a dropped socket delete the partial file', () => {
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: null, log: quiet });
    store.handle('s1', { op: 'begin', transfer: 'a', size: 10, sha256: 'ab'.repeat(32) });
    store.handle('s1', { op: 'begin', transfer: 'b', size: 10, sha256: 'ab'.repeat(32) });
    store.handle('s1', { op: 'abort', transfer: 'a' });
    store.dropOwner('s1');
    expect(store.active).toBe(0);
    expect(fs.readdirSync(path.join(tmp, 'kaption-media'))).toEqual([]);
  });

  it('2 minutes without a message drops the transfer', () => {
    jest.useFakeTimers();
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: null, log: quiet });
    store.handle('s1', { op: 'begin', transfer: 'a', size: 10, sha256: 'ab'.repeat(32) });
    jest.advanceTimersByTime(MEDIA_SAVE_IDLE_MS + 1);
    expect(store.active).toBe(0);
    expect(fs.readdirSync(path.join(tmp, 'kaption-media'))).toEqual([]);
  });
});

describe('mcp.HUB_FILES.5 cleanup', () => {
  it('deletes per-download folders older than 24 h, keeps newer ones', () => {
    let now = Date.now();
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: null, log: quiet, now: () => now });
    const old = send(store, randomBytes(100), { transfer: 'old' });
    const oldDir = path.dirname(old.saved_to!);
    const past = new Date(now - MEDIA_SAVE_TTL_MS - 60_000);
    fs.utimesSync(oldDir, past, past);
    const fresh = send(store, randomBytes(100), { transfer: 'new' });
    expect(store.sweep()).toBe(1);
    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(fresh.saved_to!)).toBe(true);
    now += 1;
  });
});

describe('mcp.HUB_FILES.6 KAPTION_MEDIA_DIR', () => {
  it('a writable folder is used directly; the same name becomes "name (2)"', () => {
    const dir = path.join(tmp, 'mine');
    fs.mkdirSync(dir);
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: dir, log: quiet });
    const a = send(store, randomBytes(100), { transfer: 'a' });
    const b = send(store, randomBytes(200), { transfer: 'b' });
    expect(a.saved_to).toBe(path.join(dir, 'report.pdf'));
    expect(b.saved_to).toBe(path.join(dir, 'report (2).pdf'));
    expect(fs.readdirSync(dir).sort()).toEqual(['report (2).pdf', 'report.pdf']);
    expect(a.expires_hint).toMatch(/does not delete/);
  });

  it('a missing folder falls back to the temp folder and says why', () => {
    const log = jest.fn();
    const store = new MediaSaveStore({ tmpDir: tmp, customDir: path.join(tmp, 'nope'), log });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('KAPTION_MEDIA_DIR is not a writable folder'));
    const a = send(store, randomBytes(100));
    expect(a.saved_to!.startsWith(path.join(tmp, 'kaption-media'))).toBe(true);
  });
});
