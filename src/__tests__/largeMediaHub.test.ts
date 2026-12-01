/**
 * mcp.HUB_FILES.1, 4, 7 + mcp.LARGE_MEDIA.7 (monorepo kext/features/mcp/mcp.feature.yaml) — over real sockets: the
 * hub offers media_save on download_media, a fake extension streams a large file in chunks (one in flight, like the
 * extension's bridge), the hub writes it and the answer names the file with the same SHA-256. A second hub connected
 * as a relay client gets the same answer, its wait kept open by call_progress. An old extension (no media_save) is
 * unaffected.
 */
import type { AddressInfo } from 'net';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import WebSocket from 'ws';
import { Bridge } from '../bridge';
import { RelayBridge } from '../relayBridge';
import { createWebSocketServer } from '../wsServer';
import { MEDIA_SAVE_CHUNK_BYTES } from '../mediaSave';

jest.mock('../updateCheck', () => ({ getUpdateInfo: () => null, getCurrentVersion: () => '0.5.28-test', checkForUpdates: () => {} }));

const TOKEN = 'c'.repeat(64);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const sessions: any = {
  validateSession: async () => ({ id: 'sess_ext' }),
  createSession: async () => ({ id: 'sess_ext', token: 'tok', expiresAt: Date.now() + 3600_000 }),
};

/** A fake extension that answers download_media like the bridge's save route (LARGE_MEDIA.7). */
async function fakeExtension(url: string, file: Buffer, opts: { saveRoute: boolean }) {
  const ws = new WebSocket(url, { origin: 'chrome-extension://kaption' });
  await new Promise((r) => ws.once('open', r));
  const acks = new Map<string, (a: any) => void>();
  const seen: any[] = [];
  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.method === 'media_save_ack') {
      const key = `${msg.params.op}|${msg.params.index ?? ''}`;
      acks.get(key)?.(msg.params);
      return;
    }
    if (msg.method !== 'download_media') return;
    seen.push(msg);
    const meta = { message_id: 'true_15555550101@c.us_ABCDEF0123', conversation_id: '15555550101@c.us', type: 'document', mimetype: 'application/pdf', filename: 'big report.pdf' };
    if (!opts.saveRoute || !msg.kaption?.media_save) {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ...meta, size: 3, base64_data: 'AQID' } }));
      return;
    }
    const chunk = msg.kaption.media_save.chunk_bytes;
    const exchange = (params: any) => new Promise<any>((resolve) => {
      acks.set(`${params.op}|${params.op === 'chunk' ? params.index : ''}`, resolve);
      ws.send(JSON.stringify({ method: 'media_save', params: { transfer: 'tr1', ...params } }));
    });
    await exchange({ op: 'begin', call: msg.id, filename: meta.filename, mimetype: meta.mimetype, message_id: meta.message_id, size: file.length, sha256: sha(file) });
    for (let offset = 0, index = 0; offset < file.length; offset += chunk, index++) {
      const ack = await exchange({ op: 'chunk', index, offset, data: file.subarray(offset, offset + chunk).toString('base64') });
      expect(ack.ok).toBe(true);
    }
    const done = await exchange({ op: 'commit' });
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ...meta, size: file.length, sha256: sha(file), delivery: 'saved', saved_to: done.saved_to, expires_hint: done.expires_hint } }));
  });
  ws.send(JSON.stringify({ method: 'handshake', params: { auth: { session_id: 'sess_ext', session_token: 'tok' }, session: { phone: '15555550101', pushname: 'Test' } } }));
  await new Promise((r) => setTimeout(r, 50));
  return { ws, seen };
}

describe('mcp.HUB_FILES save route over real sockets', () => {
  let bridge: Bridge;
  let wss: Awaited<ReturnType<typeof createWebSocketServer>>;
  let url: string;
  const saved: string[] = [];

  beforeEach(async () => {
    bridge = new Bridge();
    wss = await createWebSocketServer(bridge, TOKEN, sessions, 0);
    url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise((r) => wss.close(r));
    for (const p of saved.splice(0)) fs.rmSync(require('path').dirname(p), { recursive: true, force: true });
  });

  it('mcp.HUB_FILES.1 + LARGE_MEDIA.7 a 21 MB file is written byte for byte; the answer names it', async () => {
    const file = randomBytes(21 * 1024 * 1024 + 99);
    const ext = await fakeExtension(url, file, { saveRoute: true });
    const res: any = await bridge.callTool('download_media', { message_id: 'm', conversation_id: 'c' });
    expect(ext.seen[0].kaption).toEqual({ media_save: { v: 1, chunk_bytes: MEDIA_SAVE_CHUNK_BYTES, max_bytes: 2 * 1024 ** 3 } });
    saved.push(res.data.saved_to);
    expect(res.data).toMatchObject({ delivery: 'saved', size: file.length, filename: 'big report.pdf' });
    expect(res.data.base64_data).toBeUndefined();
    expect(sha(fs.readFileSync(res.data.saved_to))).toBe(sha(file));
    ext.ws.close();
  });

  it('mcp.HUB_FILES.7 a relay client (second hub) gets the saved answer through the main hub', async () => {
    const file = randomBytes(9 * 1024 * 1024);
    const ext = await fakeExtension(url, file, { saveRoute: true });
    const relay = new RelayBridge();
    await relay.connect(url, TOKEN);
    const res: any = await relay.callTool('download_media', { message_id: 'm', conversation_id: 'c' });
    saved.push(res.data.saved_to);
    expect(sha(fs.readFileSync(res.data.saved_to))).toBe(sha(file));
    (relay as any).ws?.removeAllListeners('close');
    (relay as any).ws?.close();
    ext.ws.close();
  });

  it('an old extension (no media_save) answers inline as before', async () => {
    const ext = await fakeExtension(url, Buffer.alloc(0), { saveRoute: false });
    const res: any = await bridge.callTool('download_media', { message_id: 'm', conversation_id: 'c' });
    expect(res.data.base64_data).toBe('AQID');
    ext.ws.close();
  });

  it('mcp.HUB_FILES.4 the extension disconnecting mid-transfer deletes the partial file', async () => {
    const ws = new WebSocket(url, { origin: 'chrome-extension://kaption' });
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ method: 'handshake', params: { auth: { session_id: 'sess_ext', session_token: 'tok' }, session: { phone: '1' } } }));
    await new Promise((r) => setTimeout(r, 30));
    ws.send(JSON.stringify({ method: 'media_save', params: { op: 'begin', transfer: 'cut', size: 10_000_000, sha256: 'ab'.repeat(32), filename: 'x.bin' } }));
    await new Promise((r) => setTimeout(r, 30));
    expect(bridge.mediaSave.active).toBe(1);
    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(bridge.mediaSave.active).toBe(0);
  });
});
