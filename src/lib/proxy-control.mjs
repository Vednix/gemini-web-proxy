// Pause the installed background proxy while a sign-in browser is open, and bring it back after.
//
// The running proxy keeps each account's browser profile open (a clean-profile sign-in then fails
// with EPERM on Windows), and on small servers two Chromes at once ran a 2 GB VM out of memory.
// Pausing happens only around an actual sign-in, so browsing the menus and going back never
// restarts the proxy.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INSTALL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LINUX_UNIT = 'gemini-web-proxy.service';

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** PowerShell that lists the pids of the installed proxy (its start-proxy.ps1 loop and node). */
export function windowsProxyQuery(installDir = INSTALL_DIR) {
  const proxyPath = path.join(installDir, 'src', 'proxy.mjs');
  const launcher = path.join(installDir, 'start-proxy.ps1');
  return [
    // Only single quotes: double quotes get mangled when this travels through command lines.
    "$p = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -in 'node.exe','powershell.exe' };",
    `$p | Where-Object { $_.CommandLine -and (([string]$_.CommandLine).Contains(${psQuote(proxyPath)}) -or ([string]$_.CommandLine).Contains(${psQuote(launcher)})) }`,
    // the start-proxy.ps1 loop first, so it cannot respawn node in between
    "| Sort-Object { if ($_.Name -eq 'powershell.exe') { 0 } else { 1 } } | ForEach-Object { $_.ProcessId }",
  ].join(' ');
}

function runPowerShell(command) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

const platforms = {
  linux: {
    isRunning: () => spawnSync('systemctl', ['--user', 'is-active', '--quiet', LINUX_UNIT]).status === 0,
    stop: () => spawnSync('systemctl', ['--user', 'stop', LINUX_UNIT]),
    start: () => spawnSync('systemctl', ['--user', 'start', LINUX_UNIT]),
  },
  win32: {
    pids: () =>
      String(runPowerShell(windowsProxyQuery()).stdout || '')
        .split(/\s+/)
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid),
    isRunning() {
      return existsSync(path.join(INSTALL_DIR, 'start-proxy.ps1')) && this.pids().length > 0;
    },
    stop() {
      for (const pid of this.pids()) runPowerShell(`Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`);
    },
    start() {
      // Same as install.ps1 Start-Proxy: a hidden, detached start-proxy.ps1 loop.
      const launcher = path.join(INSTALL_DIR, 'start-proxy.ps1');
      const cmd = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${launcher}"`;
      runPowerShell(
        `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(cmd)} } | Out-Null`,
      );
    },
  },
};

/**
 * Run `fn` (a sign-in) with the installed proxy paused; it is started again afterwards whether the
 * sign-in succeeded, failed or was cancelled. No-op where no installed proxy is running.
 */
export async function withProxyPaused(fn, { log = () => {}, platform = process.platform, impl = platforms[platform] } = {}) {
  const running = Boolean(impl?.isRunning());
  if (running) {
    log('   pausing the proxy while you sign in...');
    impl.stop();
  }
  try {
    return await fn();
  } finally {
    if (running) {
      log('   starting the proxy again...');
      impl.start();
    }
  }
}
