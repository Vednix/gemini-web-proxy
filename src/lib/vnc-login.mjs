import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

/** Thrown when the user cancels an interactive sign-in; callers treat it as "nothing changed". */
export function createSignInCancelledError() {
  const err = new Error('Sign-in cancelled; nothing was changed.');
  err.code = 'signin_cancelled';
  return err;
}

/**
 * Wait until the sign-in browser is done. Enter (or closing Chrome) finishes and saves;
 * "c" + Enter or Ctrl+C cancels. Chrome is closed either way. Resolves 'done' | 'cancelled'.
 */
export function waitForSignInBrowser(
  chromeProc,
  { input = process.stdin, output = process.stderr, platform = process.platform } = {},
) {
  return new Promise((resolve, reject) => {
    let rl = null;
    let settled = false;
    const closeChrome = () => {
      if (chromeProc.exitCode === null && chromeProc.signalCode === null) {
        try {
          chromeProc.kill('SIGTERM');
        } catch {}
      }
    };
    // Ctrl+C, a dropped SSH session (SIGHUP) or a kill (SIGTERM) all cancel: otherwise Chrome,
    // Xvnc and websockify outlive us (seen live: a lost SSH session left them running until the
    // 2 GB VM ran out of memory).
    const STOP_SIGNALS = process.platform === 'win32' ? ['SIGINT'] : ['SIGINT', 'SIGHUP', 'SIGTERM'];
    const removeSignalHandlers = () => {
      for (const sig of STOP_SIGNALS) process.removeListener(sig, onStopSignal);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      removeSignalHandlers();
      if (rl) {
        rl.close();
        rl = null;
      }
      if (result === 'cancelled') closeChrome();
      resolve(result);
    };
    const onStopSignal = () => {
      output.write('\n');
      finish('cancelled');
    };
    for (const sig of STOP_SIGNALS) process.once(sig, onStopSignal);
    chromeProc.once('error', (err) => {
      if (settled) return;
      settled = true;
      removeSignalHandlers();
      if (rl) rl.close();
      reject(err);
    });
    chromeProc.once('exit', () => finish('done'));
    if (input?.isTTY) {
      // Windows can only kill Chrome abruptly (cookies may not be flushed), so there the user
      // closes the window to finish; elsewhere SIGTERM lets Chrome save its profile cleanly.
      const enterFinishes = platform !== 'win32';
      output.write(
        enterFinishes
          ? 'Press Enter when you are signed in, or type c + Enter (or Ctrl+C) to cancel.\n'
          : 'Close the Chrome window when you are signed in, or type c + Enter (or Ctrl+C) to cancel.\n',
      );
      // terminal: false keeps the TTY in cooked mode, so Ctrl+C stays a real SIGINT (in raw mode
      // readline swallowed it and nothing was cancelled); the rl SIGINT event is a second path.
      rl = readline.createInterface({ input, output, terminal: false });
      rl.on('SIGINT', onStopSignal);
      rl.on('line', (line) => {
        if (/^\s*(c|cancel|q|quit|0)\s*$/i.test(line)) {
          finish('cancelled');
          return;
        }
        if (!enterFinishes) {
          output.write('Close the Chrome window to finish (or type c + Enter to cancel).\n');
          return;
        }
        closeChrome();
        setTimeout(() => finish('done'), 800);
      });
    }
  });
}

/** Non-loopback IPv4 addresses of this machine, for the "open from another device" link. */
export function lanAddresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const list of Object.values(interfaces || {})) {
    for (const a of list || []) {
      if (a && (a.family === 'IPv4' || a.family === 4) && !a.internal) out.push(a.address);
    }
  }
  return out;
}

/** First X display number from `start` with no socket or lock file (another sign-in may hold :99). */
export function findFreeDisplay(start = 99, exists = existsSync) {
  for (let n = start; n < start + 50; n++) {
    if (!exists(`/tmp/.X11-unix/X${n}`) && !exists(`/tmp/.X${n}-lock`)) return `:${n}`;
  }
  return `:${start}`;
}

function canListen(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
}

/** First port from `start` that `host` can bind, so two sign-ins never fight over 5999/6080. */
export async function findFreePort(start, host = '127.0.0.1', probe = canListen) {
  for (let p = start; p < start + 50; p++) {
    if (await probe(p, host)) return p;
  }
  return start;
}

/** 8 characters: VNC password authentication only uses the first eight. */
export function makeVncPassword() {
  return randomBytes(9).toString('base64url').slice(0, 8);
}

/**
 * Where the noVNC sign-in page may be opened from: 'local' (127.0.0.1, via an SSH tunnel) or
 * 'network' (any device that reaches this machine, protected by a one-time password; the port
 * only stays open during the sign-in). GEMINI_WEB_VNC_PUBLIC=1 picks 'network' without asking.
 */
export async function chooseVncExposure({
  env = process.env,
  force = null,
  isTTY = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  askLine = defaultAskLine,
} = {}) {
  if (force === 'local' || force === 'network') return force;
  if (/^(1|true|yes|on)$/i.test(String(env.GEMINI_WEB_VNC_PUBLIC || ''))) return 'network';
  if (!isTTY) return 'local';
  process.stderr.write(
    [
      '',
      'Where will you open the sign-in screen (noVNC in your browser)?',
      '  [1] On this computer only, through an SSH tunnel (ssh -L 6080:127.0.0.1:6080 ...)',
      '  [2] From any device on the network, no tunnel (one-time password; closes after sign-in)',
    ].join('\n') + '\n',
  );
  const ans = (await askLine('Choose [1/2] (default 1): ')).trim().toLowerCase();
  return ans === '2' || ans === 'network' || ans === 'lan' ? 'network' : 'local';
}

export function isHeadlessLinuxEnvironment(env = process.env, platform = process.platform) {
  return platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

export function detectLinuxGuiMode(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return 'native';
  const hasDisplay = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  const hasSsh = Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
  if (hasDisplay && !hasSsh) return 'local-desktop';
  if (hasDisplay && hasSsh) return 'ssh-x11';
  return 'headless-ssh';
}

function defaultAskLine(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(String(answer || '').trim());
    });
  });
}

export async function chooseLinuxSignInTransport({
  env = process.env,
  platform = process.platform,
  forceVnc = false,
  forceX11 = false,
  isTTY = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  askLine = defaultAskLine,
} = {}) {
  if (forceVnc && forceX11) {
    throw new Error('Cannot pass both --vnc and --x11 at the same time.');
  }

  const guiMode = detectLinuxGuiMode(env, platform);

  if (guiMode === 'native' || guiMode === 'local-desktop') {
    return {
      guiMode,
      transport: forceVnc ? 'vnc' : 'direct',
    };
  }

  if (forceVnc) {
    return { guiMode, transport: 'vnc' };
  }

  if (forceX11) {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      throw new Error(
        [
          'Cannot use --x11 because DISPLAY / WAYLAND_DISPLAY is not set in this shell.',
          'Connect with X11 forwarding (e.g. `ssh -X <user>@<server>` or MobaXterm) or use `--vnc` for noVNC.',
        ].join('\n'),
      );
    }
    return { guiMode, transport: 'x11' };
  }

  if (guiMode === 'ssh-x11') {
    if (!isTTY) return { guiMode, transport: 'x11' };
    process.stderr.write(
      [
        '',
        `SSH X11 forwarding detected (DISPLAY=${env.DISPLAY || env.WAYLAND_DISPLAY}).`,
        'Choose how to display Chrome for Google Sign-In:',
        '  [1] X11 window directly on your computer (MobaXterm / ssh -X) [Recommended]',
        '  [2] Built-in Xvnc + noVNC in your browser (SSH tunnel or a network link)',
      ].join('\n') + '\n',
    );
    const ans = (await askLine('Select display method [1/2] (default 1): ')).trim().toLowerCase();
    return {
      guiMode,
      transport: ans === '2' || ans === 'vnc' || ans === 'novnc' ? 'vnc' : 'x11',
    };
  }

  // guiMode === 'headless-ssh'
  if (!isTTY) return { guiMode, transport: 'vnc' };
  process.stderr.write(
    [
      '',
      'Headless Linux SSH session detected (no DISPLAY / WAYLAND_DISPLAY).',
      'Choose how to open Chrome for Google Sign-In:',
      '  [1] Built-in Xvnc + noVNC in your browser (SSH tunnel or a network link) [Recommended]',
      '  [2] Cancel and use SSH X11 forwarding instead (MobaXterm / `ssh -X`)',
    ].join('\n') + '\n',
  );
  const ans = (await askLine('Select display method [1/2] (default 1): ')).trim().toLowerCase();
  if (ans === '2' || ans === 'x11') {
    throw new Error(
      [
        'X11 sign-in selected, but this SSH shell has no DISPLAY.',
        'Reconnect with MobaXterm or `ssh -X <user>@<server>` and run:',
        '  gemini-web-login --x11',
      ].join('\n'),
    );
  }
  return { guiMode, transport: 'vnc' };
}

function commandExists(name) {
  if (process.platform === 'win32') return false;
  const res = spawnSync('sh', ['-c', `command -v ${name} >/dev/null 2>&1`]);
  return res.status === 0;
}

export function detectLinuxDisplayTools() {
  return {
    xtigervnc: commandExists('Xtigervnc'),
    xvnc: commandExists('Xvnc'),
    xvfb: commandExists('Xvfb'),
    x11vnc: commandExists('x11vnc'),
    websockify: commandExists('websockify'),
    noVncWeb: existsSync('/usr/share/novnc'),
  };
}

/** Instructions for the network mode: links per LAN address with the one-time password embedded. */
export function buildNetworkVncHint({ noVncPort, password, addresses = lanAddresses() }) {
  const hosts = addresses.length ? addresses : ['<this-server-ip>'];
  return [
    '',
    '=== Sign-In Screen Ready (open from any device on the network) ===',
    'Open one of these links in your browser:',
    ...hosts.map((h) => `  http://${h}:${noVncPort}/vnc.html?autoconnect=true&password=${password}`),
    `One-time password (already in the link): ${password}`,
    `Only port ${noVncPort} is opened, and only until this sign-in ends. If a firewall blocks it, use the SSH tunnel mode instead.`,
    'Complete Google Sign-In inside the Chrome window and wait until https://gemini.google.com/app loads.',
    '========================================',
    '',
  ].join('\n');
}

export function buildSshTunnelHint({ vncPort = 5999, noVncPort = null } = {}) {
  const forwards = [`-L ${vncPort}:127.0.0.1:${vncPort}`];
  if (noVncPort) forwards.push(`-L ${noVncPort}:127.0.0.1:${noVncPort}`);

  const lines = [
    '',
    '=== Headless Linux VNC Sign-In Ready ===',
    `VNC server bound strictly to 127.0.0.1:${vncPort} (localhost-only).`,
    'From your local computer, open an SSH tunnel:',
    `  ssh ${forwards.join(' ')} <user>@<server-ip>`,
  ];
  if (noVncPort) {
    lines.push(
      `PuTTY users: Connection -> SSH -> Tunnels -> Source ${noVncPort}, Destination 127.0.0.1:${noVncPort} (Add)`,
      '',
      `Open directly in your local browser (no VNC app needed): http://localhost:${noVncPort}/vnc.html?autoconnect=true`,
      `Or connect any native VNC viewer to: localhost:${vncPort}`,
    );
  } else {
    lines.push('', `Then connect any VNC viewer to: localhost:${vncPort}`);
  }
  lines.push(
    'Complete Google Sign-In inside the Chrome window and wait until https://gemini.google.com/app loads.',
    '========================================',
    '',
  );
  return lines.join('\n');
}

async function waitForXSocket(display = ':99', timeoutMs = 8000) {
  const displayNum = String(display).replace(/^:/, '');
  const socketPath = `/tmp/.X11-unix/X${displayNum}`;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(socketPath)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

export async function runHeadlessVncSignIn({
  chromeExe,
  chromeArgs = [],
  vncPort = 5999,
  noVncPort = 6080,
  display = ':99',
  exposure = 'local',
}) {
  const tools = detectLinuxDisplayTools();
  const children = [];
  const network = exposure === 'network';
  let secretDir = null;
  // Another sign-in (or a leftover one) may already hold :99, 5999 or 6080: take the next free ones,
  // otherwise this Chrome would open inside someone else's VNC screen.
  display = findFreeDisplay(Number(String(display).replace(/^:/, '')) || 99);
  vncPort = await findFreePort(vncPort, '127.0.0.1');
  noVncPort = await findFreePort(noVncPort, network ? '0.0.0.0' : '127.0.0.1');

  const cleanupChildren = () => {
    for (const child of children.reverse()) {
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {}
      }
    }
    if (secretDir) rmSync(secretDir, { recursive: true, force: true });
  };

  try {
    // The raw VNC port always stays on 127.0.0.1; in network mode only the noVNC web port is
    // exposed, and the VNC session then requires a one-time password.
    const password = network ? makeVncPassword() : null;
    if (network && !(tools.websockify && tools.noVncWeb)) {
      throw new Error('Network sign-in needs noVNC + websockify (sudo apt-get install -y novnc python3-websockify).');
    }

    if (tools.xtigervnc || tools.xvnc) {
      const bin = tools.xtigervnc ? 'Xtigervnc' : 'Xvnc';
      const security = ['-SecurityTypes', 'None'];
      if (network) {
        const hashed = spawnSync('vncpasswd', ['-f'], { input: `${password}\n` });
        if (hashed.status !== 0 || !hashed.stdout?.length) {
          throw new Error('Could not create the one-time VNC password (vncpasswd missing?). Use the SSH tunnel mode instead.');
        }
        secretDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-vnc-'));
        const passwordFile = path.join(secretDir, 'passwd');
        writeFileSync(passwordFile, hashed.stdout, { mode: 0o600 });
        security.splice(0, security.length, '-SecurityTypes', 'VncAuth', '-PasswordFile', passwordFile);
      }
      const vncProc = spawn(
        bin,
        [display, '-geometry', '1280x860', '-depth', '24', '-localhost', 'yes', ...security, '-rfbport', String(vncPort)],
        { stdio: 'ignore' },
      );
      children.push(vncProc);
    } else if (tools.xvfb && tools.x11vnc) {
      const xvfbProc = spawn('Xvfb', [display, '-screen', '0', '1280x860x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
      children.push(xvfbProc);
      await waitForXSocket(display, 6000);
      const x11Proc = spawn(
        'x11vnc',
        [
          '-display',
          display,
          '-localhost',
          ...(network ? ['-passwd', password] : ['-nopw']),
          '-forever',
          '-shared',
          '-rfbport',
          String(vncPort),
        ],
        { stdio: 'ignore' },
      );
      children.push(x11Proc);
    } else {
      throw new Error(
        [
          'Headless Linux sign-in requires a lightweight VNC display server, but none was found.',
          'Install TigerVNC on Debian/Ubuntu with:',
          '  sudo apt-get update && sudo apt-get install -y tigervnc-standalone-server',
          'Or export an existing session with `gemini-web-login --export` / `--import`.',
        ].join('\n'),
      );
    }

    await waitForXSocket(display, 6000);

    let activeNoVnc = null;
    if (tools.websockify && tools.noVncWeb) {
      const listen = `${network ? '0.0.0.0' : '127.0.0.1'}:${noVncPort}`;
      const wsProc = spawn('websockify', ['--web=/usr/share/novnc', listen, `127.0.0.1:${vncPort}`], { stdio: 'ignore' });
      children.push(wsProc);
      activeNoVnc = noVncPort;
    }

    process.stderr.write(
      network ? buildNetworkVncHint({ noVncPort, password }) : buildSshTunnelHint({ vncPort, noVncPort: activeNoVnc }),
    );

    const chromeProc = spawn(chromeExe, ['--window-size=1280,860', '--window-position=0,0', ...chromeArgs], {
      env: { ...process.env, DISPLAY: display },
      stdio: 'ignore',
    });

    return await waitForSignInBrowser(chromeProc);
  } finally {
    cleanupChildren();
  }
}
