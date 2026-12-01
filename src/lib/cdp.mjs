import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export async function waitForDevToolsActivePort(profileDir, proc = null, timeoutMs = 20000) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const startedAt = Date.now();

  let stderrWsUrl = null;
  let stderrText = '';
  const onStderr = (chunk) => {
    const text = chunk.toString('utf8');
    stderrText += text;
    const match = stderrText.match(/DevTools listening on (ws:\/\/[^\s\r\n]+)/);
    if (match) stderrWsUrl = match[1];
  };
  proc?.stderr?.on('data', onStderr);

  let exited = false;
  let exitInfo = '';
  const onExit = (code, signal) => {
    exited = true;
    exitInfo = `code=${code} signal=${signal}`;
  };
  proc?.once('exit', onExit);

  try {
    while (Date.now() - startedAt < timeoutMs) {
      if (stderrWsUrl) {
        const parsed = new URL(stderrWsUrl);
        return {
          port: Number(parsed.port),
          wsPath: parsed.pathname,
          wsUrl: stderrWsUrl,
        };
      }
      if (existsSync(portFile)) {
        try {
          const lines = readFileSync(portFile, 'utf8')
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (lines.length >= 2 && /^\d+$/.test(lines[0])) {
            const port = Number(lines[0]);
            const wsPath = lines[1].startsWith('/') ? lines[1] : `/${lines[1]}`;
            return {
              port,
              wsPath,
              wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
            };
          }
        } catch {
          // File may still be flushing
        }
      }
      if (exited) {
        throw new Error(`Chromium exited before DevTools became ready (${exitInfo}): ${stderrText.slice(-500)}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for Chromium DevTools endpoint.`);
  } finally {
    proc?.stderr?.off('data', onStderr);
    proc?.off('exit', onExit);
  }
}

export class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (msg.id !== undefined) {
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error) {
          waiter.reject(new Error(`CDP ${waiter.method}: ${msg.error.message}`));
        } else {
          waiter.resolve(msg.result);
        }
        return;
      }

      if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const handler of [...set]) {
            try {
              handler(msg.params || {}, msg);
            } catch {
              // Isolate listener errors
            }
          }
        }
      }
    });

    const handleClose = () => {
      this.closed = true;
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`CDP connection closed while awaiting ${waiter.method}`));
      }
      this.pending.clear();
    };

    ws.addEventListener('close', handleClose);
    ws.addEventListener('error', handleClose);
  }

  static connect(wsUrl, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        reject(new Error(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Failed to connect to CDP WebSocket: ${err?.message || wsUrl}`));
      });
    });
  }

  // defaultTimeoutMs lets the engine widen every call during a turn with a huge prompt.
  send(method, params = {}, timeoutMs = this.defaultTimeoutMs || 20000) {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot send ${method}: CDP connection is closed`));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timed out (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Reject every in-flight call now (e.g. the target crashed and will never answer). */
  failPending(err) {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
  }

  on(method, handler) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  once(method, predicate = () => true, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      let off = () => {};
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out awaiting CDP event ${method}`));
      }, timeoutMs);
      off = this.on(method, (params, msg) => {
        if (predicate(params, msg)) {
          clearTimeout(timer);
          off();
          resolve(params);
        }
      });
    });
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // Ignore already closed socket
    }
  }
}

export async function fetchJsonTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new Error(`CDP /json/list returned HTTP ${res.status}`);
  return res.json();
}
