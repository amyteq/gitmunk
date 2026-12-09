// Codex app-server v2 over the registered local Unix WebSocket. Only the server queues model work.
import { once } from 'node:events';
import { realpathSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, isAbsolute } from 'node:path';

export const isUuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

// Use the canonical path for the connection too. Other users must not be able to replace its endpoint.
function userSocket(path) {
  if (!isAbsolute(path)) throw new Error('expected an absolute local socket path');
  const canonical = realpathSync(path);
  const socket = statSync(canonical);
  const uid = process.getuid();
  if (!socket.isSocket() || socket.uid !== uid) throw new Error('expected a same-user Unix socket');
  for (let dir = dirname(canonical); ; dir = dirname(dir)) {
    const { uid: owner, mode } = statSync(dir);
    if ((owner !== uid && owner !== 0) || ((mode & 0o022) && !(mode & 0o1000))) {
      throw new Error('socket directory permits another user to replace the endpoint');
    }
    if (dir === '/') break;
  }
  return { socket: canonical, socketId: `${socket.dev}:${socket.ino}` };
}

export async function withServer(binding, action) {
  const { default: WebSocket } = await import('ws');
  const endpoint = userSocket(binding.socket);
  if (binding.socketId && binding.socketId !== endpoint.socketId) throw new Error('registered socket was replaced');
  const ws = new WebSocket('ws://localhost/', {
    createConnection: () => connect({ path: endpoint.socket }), handshakeTimeout: 5000, perMessageDeflate: false,
  });
  // A close, malformed reply or timeout fails the current request. Ignore notifications and server
  // requests: this client never answers approval requests on behalf of Desktop.
  let id = 0;
  let pending;
  const fail = () => pending?.reject(new Error('app-server connection lost'));
  ws.on('error', fail).on('close', fail);
  ws.on('message', (bytes) => {
    let msg;
    try { msg = JSON.parse(bytes); } catch { return fail(); }
    if (!msg || typeof msg !== 'object') return fail();
    if (!pending || msg.method || msg.id !== id) return;
    if (msg.error || !msg.result) pending.reject(new Error('app-server refused ' + pending.method));
    else pending.resolve(msg.result);
  });
  async function request(method, params) {
    if (ws.readyState !== WebSocket.OPEN) throw new Error('app-server unavailable');
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending = { method, resolve, reject };
        timer = setTimeout(() => reject(new Error('app-server timed out')), 5000);
        ws.send(JSON.stringify({ id: ++id, method, params }));
      });
    } finally { clearTimeout(timer); pending = null; }
  }
  try {
    await once(ws, 'open');
    await request('initialize', { clientInfo: { name: 'dev-batch-wake', version: '1' }, capabilities: { experimentalApi: true } });
    ws.send(JSON.stringify({ method: 'initialized' }));
    return await action(request, endpoint);
  } finally { ws.terminate(); }
}

export async function readCoordinator(request, { threadId, cwd }, { requireLoaded = true } = {}) {
  const { thread } = await request('thread/read', { threadId, includeTurns: false });
  if (!isUuid(threadId) || thread?.id !== threadId) throw new Error('thread identity mismatch');
  if (!isAbsolute(cwd) || thread.cwd !== cwd || !statSync(cwd).isDirectory()) throw new Error('thread checkout mismatch');
  const status = thread.status?.type;
  if (requireLoaded && status !== 'idle' && status !== 'active') throw new Error('thread is not loaded on this server');
  return status;
}
