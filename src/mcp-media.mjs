#!/usr/bin/env node
import { loadConfig } from './lib/config.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { createMcpDispatcher, McpStdioTransport } from './lib/mcp.mjs';

loadEnvFiles();

const args = new Set(process.argv.slice(2));
const config = loadConfig();

if (args.has('--codex-config')) {
  const execPath = process.execPath.replace(/\\/g, '/');
  const scriptPath = new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  console.log(`[mcp_servers.gemini-web-media]
command = "${execPath}"
args = ["${scriptPath}"]
`);
  process.exit(0);
}

const baseUrl = process.env.GEMINI_WEB_MCP_BASE_URL || '';
const apiKey = process.env.GEMINI_WEB_MCP_API_KEY || config.apiKey || '';
const targetDesc = baseUrl || `http://${config.host}:${config.port}`;

if (args.has('--help') || args.has('-h')) {
  console.error(`Usage: gemini-web-mcp [--codex-config]

Starts the stdio MCP media server backed by gemini-web-proxy at ${targetDesc}.`);
  process.exit(0);
}

const dispatch = createMcpDispatcher({
  config: {
    ...config,
    baseUrl,
    apiKey,
    autoSaveDir: 'generated-media',
  },
});
const transport = new McpStdioTransport(process.stdin, process.stdout, dispatch);
transport.start();
