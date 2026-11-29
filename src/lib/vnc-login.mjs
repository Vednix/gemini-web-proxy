import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import readline from 'node:readline';

export function isHeadlessLinuxEnvironment(env = process.env, platform = process.platform) {
  return platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;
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
    '',
    `Then connect any VNC viewer to: localhost:${vncPort}`,
  ];
  if (noVncPort) {
    lines.push(`Or open in your local browser (noVNC): http://localhost:${noVncPort}/vnc.html`);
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

    const chromeProc = spawn(chromeExe, chromeArgs, {
      env: { ...process.env, DISPLAY: display },
      stdio: 'ignore',
    });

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
