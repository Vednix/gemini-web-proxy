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

if (args.has('--help') || args.has('-h')) {
  console.error(`Usage: gemini-web-mcp [--codex-config]

Starts the stdio MCP media server backed by gemini-web-proxy on http://${config.host}:${config.port}.`);
  process.exit(0);
}

const dispatch = createMcpDispatcher({ config });
const transport = new McpStdioTransport(process.stdin, process.stdout, dispatch);
transport.start();
