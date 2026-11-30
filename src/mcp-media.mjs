#!/usr/bin/env node
import { loadConfig } from './lib/config.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { createMcpDispatcher, McpStdioTransport, resolveMcpOutputDir } from './lib/mcp.mjs';

loadEnvFiles();

const args = new Set(process.argv.slice(2));
const config = loadConfig();

const baseUrl = process.env.GEMINI_WEB_MCP_BASE_URL || '';
const apiKey = process.env.GEMINI_WEB_MCP_API_KEY || config.apiKey || '';
const resolvedBase = (baseUrl || `http://${config.host}:${config.port}/v1`).replace(/\/+$/, '');

if (args.has('--codex-config')) {
  const execPath = process.execPath.replace(/\\/g, '/');
  const scriptPath = new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const envEntries = [
    `GEMINI_WEB_MCP_BASE_URL = ${JSON.stringify(resolvedBase)}`,
    ...(apiKey ? [`GEMINI_WEB_MCP_API_KEY = ${JSON.stringify(apiKey)}`] : []),
  ];
  console.log(`[mcp_servers.gemini-web-media]
command = ${JSON.stringify(execPath)}
args = [${JSON.stringify(scriptPath)}]
tool_timeout_sec = 300
env = { ${envEntries.join(', ')} }`);
  process.exit(0);
}

const targetDesc = resolvedBase;

if (args.has('--help') || args.has('-h')) {
  console.error(`Usage: gemini-web-mcp [--codex-config]

Starts the stdio MCP media server backed by gemini-web-proxy at ${targetDesc}.
Proxy stays stateless on disk; client saves output locally (default: ./generated-images, disable with GEMINI_WEB_MCP_OUTPUT_DIR=none).`);
  process.exit(0);
}

const dispatch = createMcpDispatcher({
  config: {
    ...config,
    baseUrl,
    apiKey,
    autoSaveDir: resolveMcpOutputDir(process.env),
  },
});
const transport = new McpStdioTransport(process.stdin, process.stdout, dispatch);
transport.start();
