import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import readline from 'node:readline';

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
        '  [2] Built-in Xvnc + browser noVNC over SSH tunnel',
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
      '  [1] Built-in Xvnc + browser noVNC via SSH tunnel (works with PuTTY, Windows Terminal, OpenSSH) [Recommended]',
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
    'Complete Google Sign-In inside the Chrome window, wait until https://gemini.google.com/app loads,',
    'then close the Chrome window (or press ENTER here) to save cookies and switch to headless mode.',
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
}) {
  const tools = detectLinuxDisplayTools();
  const children = [];

  const cleanupChildren = () => {
    for (const child of children.reverse()) {
      if (child && child.exitCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {}
      }
    }
  };

  try {
    if (tools.xtigervnc || tools.xvnc) {
      const bin = tools.xtigervnc ? 'Xtigervnc' : 'Xvnc';
      const vncProc = spawn(
        bin,
        [
          display,
          '-geometry',
          '1280x860',
          '-depth',
          '24',
          '-localhost',
          'yes',
          '-SecurityTypes',
          'None',
          '-rfbport',
          String(vncPort),
        ],
        { stdio: 'ignore' },
      );
      children.push(vncProc);
    } else if (tools.xvfb && tools.x11vnc) {
      const xvfbProc = spawn(
        'Xvfb',
        [display, '-screen', '0', '1280x860x24', '-nolisten', 'tcp'],
        { stdio: 'ignore' },
      );
      children.push(xvfbProc);
      await waitForXSocket(display, 6000);
      const x11Proc = spawn(
        'x11vnc',
        [
          '-display',
          display,
          '-localhost',
          '-nopw',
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
      const wsProc = spawn(
        'websockify',
        ['--web=/usr/share/novnc', `127.0.0.1:${noVncPort}`, `127.0.0.1:${vncPort}`],
        { stdio: 'ignore' },
      );
      children.push(wsProc);
      activeNoVnc = noVncPort;
    }

    process.stderr.write(buildSshTunnelHint({ vncPort, noVncPort: activeNoVnc }));

    const chromeProc = spawn(
      chromeExe,
      ['--window-size=1280,860', '--window-position=0,0', ...chromeArgs],
      {
        env: { ...process.env, DISPLAY: display },
        stdio: 'ignore',
      },
    );

    await new Promise((resolve, reject) => {
      let rl = null;
      const done = () => {
        if (rl) {
          rl.close();
          rl = null;
        }
        resolve();
      };

      chromeProc.once('error', (err) => {
        if (rl) rl.close();
        reject(err);
      });
      chromeProc.once('exit', done);

      if (process.stdin.isTTY) {
        rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        rl.once('line', () => {
          if (chromeProc.exitCode === null) {
            try {
              chromeProc.kill('SIGTERM');
            } catch {}
          }
          setTimeout(done, 800);
        });
      }
    });
  } finally {
    cleanupChildren();
  }
}
