import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export const MEDIA_TOOLS = [
  {
    name: 'list_media_capabilities',
    description: 'List unlocked Gemini Web image and video generation models and supported aspect ratios.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'generate_image',
    description: 'Generate an image using Google Gemini Web and optionally save it to disk.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'Image generation prompt' },
        aspect_ratio: {
          type: 'string',
          enum: ['1:1', '16:9', '9:16', '4:3', '3:4'],
          description: 'Desired image aspect ratio',
        },
        size: { type: 'string', description: 'OpenAI size alias (e.g. 1024x1024, 1792x1024)' },
        model: { type: 'string', description: 'Optional Gemini model slug' },
        output_path: { type: 'string', description: 'Optional local file path to save the PNG/image' },
      },
    },
  },
  {
    name: 'edit_image',
    description: 'Edit an existing image using Google Gemini Web and optionally save the edited result.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'Edit instruction prompt' },
        image_path: { type: 'string', description: 'Local path to source image file' },
        image_base64: { type: 'string', description: 'Base64 or data URL of source image' },
        aspect_ratio: { type: 'string', enum: ['1:1', '16:9', '9:16', '4:3', '3:4'] },
        output_path: { type: 'string', description: 'Optional local file path to save the edited image' },
      },
    },
  },
  {
    name: 'generate_video',
    description: 'Generate a video clip using Google Gemini Web (when unlocked on the active Google account).',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'Video generation prompt' },
        aspect_ratio: { type: 'string', enum: ['16:9', '9:16'], default: '16:9' },
        image_path: { type: 'string', description: 'Optional reference start-frame image path' },
        output_path: { type: 'string', description: 'Optional local file path to save the MP4 video' },
      },
    },
  },
];

export function proxyJsonRequest({ host = '127.0.0.1', port = 3458, apiKey = '', method = 'GET', reqPath = '/health', body = null, timeoutMs = 420000 }) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }

    const req = http.request(
      { host, port, path: reqPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : {};
          } catch {
            json = { raw: text };
          }
          if ((res.statusCode || 500) >= 400) {
            const codePrefix = json?.error?.code ? `[${json.error.code}] ` : '';
            const msg = json?.error?.message || `Proxy HTTP ${res.statusCode}`;
            reject(new Error(`${codePrefix}${msg}`));
          } else {
            resolve(json);
          }
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Proxy request timed out (${reqPath})`));
    });
    req.on('error', (err) => {
      reject(new Error(`Failed to reach gemini-web-proxy at http://${host}:${port}: ${err.message}`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

export function createMcpDispatcher({ callProxy = proxyJsonRequest, config = {} } = {}) {
  const proxyTarget = (reqPath, method = 'GET', body = null) =>
    callProxy({
      host: config.host || '127.0.0.1',
      port: config.port || 3458,
      apiKey: config.apiKey || '',
      method,
      reqPath,
      body,
    });

  async function handleToolCall(name, args = {}) {
    if (name === 'list_media_capabilities') {
      const [images, videos, quota] = await Promise.all([
        proxyTarget('/v1/images/models', 'GET'),
        proxyTarget('/v1/videos/models', 'GET'),
        proxyTarget('/v1/quota', 'GET').catch(() => null),
      ]);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                images: images.data,
                videos: videos.data,
                tier: quota?.tier || null,
                quota: quota?.quota || null,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'generate_image') {
      const res = await proxyTarget('/v1/images/generations', 'POST', {
        prompt: args.prompt,
        aspect_ratio: args.aspect_ratio,
        size: args.size,
        model: args.model,
        response_format: 'b64_json',
      });
      const first = res.data?.[0];
      let savedTo = null;
      if (args.output_path && first?.b64_json) {
        savedTo = path.resolve(args.output_path);
        writeFileSync(savedTo, Buffer.from(first.b64_json, 'base64'));
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                url: first?.url || null,
                saved_to: savedTo,
                revised_prompt: first?.revised_prompt || null,
                count: res.data?.length || 0,
              },
              null,
              2,
            ),
          },
          ...(first?.b64_json ? [{ type: 'image', data: first.b64_json, mimeType: 'image/png' }] : []),
        ],
      };
    }

    if (name === 'edit_image') {
      let image = args.image_base64 || '';
      if (!image && args.image_path) {
        const buf = readFileSync(path.resolve(args.image_path));
        const ext = path.extname(args.image_path).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
        image = `data:${mime};base64,${buf.toString('base64')}`;
      }
      const res = await proxyTarget('/v1/images/edits', 'POST', {
        prompt: args.prompt,
        image,
        aspect_ratio: args.aspect_ratio,
        response_format: 'b64_json',
      });
      const first = res.data?.[0];
      let savedTo = null;
      if (args.output_path && first?.b64_json) {
        savedTo = path.resolve(args.output_path);
        writeFileSync(savedTo, Buffer.from(first.b64_json, 'base64'));
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ url: first?.url || null, saved_to: savedTo, count: res.data?.length || 0 }, null, 2),
          },
          ...(first?.b64_json ? [{ type: 'image', data: first.b64_json, mimeType: 'image/png' }] : []),
        ],
      };
    }

    if (name === 'generate_video') {
      let image = undefined;
      if (args.image_path) {
        const buf = readFileSync(path.resolve(args.image_path));
        image = `data:image/png;base64,${buf.toString('base64')}`;
      }
      const res = await proxyTarget('/v1/videos/generations', 'POST', {
        prompt: args.prompt,
        aspect_ratio: args.aspect_ratio || '16:9',
        image,
        response_format: args.output_path ? 'b64_json' : 'url',
      });
      const first = res.data?.[0];
      let savedTo = null;
      if (args.output_path && first?.b64_json) {
        savedTo = path.resolve(args.output_path);
        writeFileSync(savedTo, Buffer.from(first.b64_json, 'base64'));
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                url: first?.url || null,
                saved_to: savedTo,
                mime_type: first?.mime_type || 'video/mp4',
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }

  return async function dispatch(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;

    // Notifications (no id) require no response
    if (id === undefined || id === null) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'gemini-web-media', version: '0.1.0' },
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MEDIA_TOOLS } };
      }
      if (method === 'tools/call') {
        const result = await handleToolCall(params?.name, params?.arguments || {});
        return { jsonrpc: '2.0', id, result };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        },
      };
    }
  };
}

export class McpStdioTransport {
  constructor(input = process.stdin, output = process.stdout, onMessage) {
    this.input = input;
    this.output = output;
    this.onMessage = onMessage;
    this.buf = Buffer.alloc(0);
    this.useContentLength = false;
  }

  send(obj) {
    const json = JSON.stringify(obj);
    if (this.useContentLength) {
      const byteLen = Buffer.byteLength(json, 'utf8');
      this.output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      this.output.write(`${json}\n`);
    }
  }

  start() {
    this.input.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
      this._drain();
    });
  }

  _drain() {
    while (this.buf.length > 0) {
      const head = this.buf.subarray(0, Math.min(this.buf.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(head)) {
        this.useContentLength = true;
        const headerEnd = this.buf.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const headers = this.buf.subarray(0, headerEnd).toString('utf8');
        const lenMatch = headers.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) {
          this.buf = this.buf.subarray(headerEnd + 4);
          continue;
        }
        const len = Number(lenMatch[1]);
        const msgStart = headerEnd + 4;
        if (this.buf.length < msgStart + len) return;
        const body = this.buf.subarray(msgStart, msgStart + len).toString('utf8');
        this.buf = this.buf.subarray(msgStart + len);
        this._dispatchRaw(body);
        continue;
      }

      const nl = this.buf.indexOf('\n');
      if (nl < 0) return;
      const line = this.buf.subarray(0, nl).toString('utf8').trim();
      this.buf = this.buf.subarray(nl + 1);
      if (!line) continue;
      this._dispatchRaw(line);
    }
  }

  _dispatchRaw(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    Promise.resolve(this.onMessage(msg))
      .then((reply) => {
        if (reply) this.send(reply);
      })
      .catch(() => {});
  }
}
