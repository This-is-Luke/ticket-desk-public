import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SERVICE_NAME = 'ticket-desk'
const LAUNCHD_LABEL = 'com.ticket-desk.daemon'
const UNIT_PATH = `.config/systemd/user/${SERVICE_NAME}.service`
const PLIST_PATH = `Library/LaunchAgents/${LAUNCHD_LABEL}.plist`

/**
 * Which machine this is. WSL is its own answer, not Linux: its terminal and its login
 * service are both different. Anything else is `unsupported`, never a guess.
 */
export function detectPlatform({ platform = process.platform, env = process.env, readFile } = {}) {
  if (platform === 'darwin') return 'darwin'
  if (platform !== 'linux') return 'unsupported'
  const read = readFile ?? (() => fs.readFileSync('/proc/version', 'utf8'))
  try {
    if (/microsoft/i.test(String(read('/proc/version')))) return 'wsl'
  } catch {
    // No /proc/version to read: the environment is the only hint left.
    if (String(env.WSL_DISTRO_NAME ?? '').trim()) return 'wsl'
  }
  return 'linux'
}

/** A single-quoted shell word. Used only for the folder a window has to change into. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

// Linux terminals, best first. Each entry says how to ask for its own window, where to set
// the working directory, and how to hand over the command.
const LINUX_TERMINALS = [
  {
    file: 'ptyxis',
    args: ({ title, cwd, command }) => ['--new-window', '-T', title, '-d', cwd, '--', ...command],
  },
  {
    file: 'gnome-terminal',
    args: ({ title, cwd, command }) => [
      '--window',
      '--title',
      title,
      '--working-directory',
      cwd,
      '--',
      ...command,
    ],
  },
  {
    file: 'konsole',
    args: ({ title, cwd, command }) => [
      '--separate',
      '-p',
      `tabtitle=${title}`,
      '--workdir',
      cwd,
      '-e',
      ...command,
    ],
  },
  {
    file: 'xterm',
    // xterm has no working-directory option, so a shell changes into it first. The command
    // is passed as the shell's own arguments rather than inside the script, so nothing in it
    // needs quoting and the window is still recognisable by its argument list.
    args: ({ title, cwd, command }) => [
      '-title',
      title,
      '-e',
      'sh',
      '-c',
      `cd ${shellQuote(cwd)} && exec "$@"`,
      'sh',
      ...command,
    ],
  },
]

function checkWindow({ title, cwd, command }) {
  if (!Array.isArray(command) || command.length === 0 || command.some((arg) => typeof arg !== 'string')) {
    throw new Error('ticket-desk: a terminal window needs a command to run')
  }
  if (!path.isAbsolute(String(cwd ?? ''))) {
    throw new Error('ticket-desk: a terminal window needs an absolute working directory')
  }
  return { title: String(title ?? SERVICE_NAME), cwd: String(cwd), command }
}

/** A double-quoted AppleScript string. */
function appleQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * How to open one terminal window running `command` in `cwd`, or null when this machine has
 * no terminal to open. Nothing is spawned here; the caller does that.
 */
export function terminalCommand(platform, window, { which, env = process.env } = {}) {
  const { title, cwd, command } = checkWindow(window ?? {})

  if (platform === 'linux') {
    for (const terminal of LINUX_TERMINALS) {
      if (which?.(terminal.file)) {
        return { file: terminal.file, args: terminal.args({ title, cwd, command }) }
      }
    }
    return null
  }

  if (platform === 'wsl') {
    if (!which?.('wt.exe')) return null
    const distro = String(env?.WSL_DISTRO_NAME ?? '').trim()
    return {
      file: 'wt.exe',
      args: [
        'new-tab',
        '--title',
        title,
        'wsl.exe',
        ...(distro ? ['-d', distro] : []),
        '--cd',
        cwd,
        '--',
        ...command,
      ],
    }
  }

  if (platform === 'darwin') {
    const script = `cd ${shellQuote(cwd)} && exec ${command.map(shellQuote).join(' ')}`
    return {
      file: 'osascript',
      args: [
        '-e',
        `tell application "Terminal" to do script ${appleQuote(script)}`,
        '-e',
        `tell application "Terminal" to set custom title of front window to ${appleQuote(title)}`,
        '-e',
        'tell application "Terminal" to activate',
      ],
    }
  }

  return null
}

function checkField(name, value) {
  const text = String(value ?? '')
  if (!text.trim()) throw new Error(`ticket-desk: ${name} is required to write a service file`)
  if (/[\n\r]/.test(text)) {
    throw new Error(`ticket-desk: ${name} contains a newline and cannot go in a service file`)
  }
  return text
}

/** Paths in these files are single-quoted for a shell, so a quote of their own breaks them. */
function checkQuotable(name, value) {
  const text = checkField(name, value)
  if (/['"]/.test(text)) {
    throw new Error(`ticket-desk: ${name} contains a quote and cannot go in a service file`)
  }
  return text
}

/**
 * Where a per-user service file goes. The caller writes these paths as given, so they are
 * absolute: `homeDir` is there to be injected in tests, not to be left out.
 */
function homePath(homeDir, relative) {
  return path.join(homeDir || os.homedir(), relative)
}

function systemdUnit({ nodePath, repoDir, envFile, path: envPath }) {
  // systemd reads Environment= as whitespace-separated assignments, so an unquoted PATH is cut
  // off at its first space and the rest thrown away as an invalid assignment. On WSL the PATH
  // almost always holds Windows folders with spaces in them ("/mnt/c/Program Files/...").
  if (envPath.includes('"')) {
    throw new Error('ticket-desk: PATH contains a double quote and cannot be quoted in a service file')
  }
  return [
    `# Written by \`${SERVICE_NAME} service install\`. Edit the env file, not this unit.`,
    '[Unit]',
    'Description=Ticket desk (Slack -> Claude Code on this PC)',
    'After=network-online.target graphical-session.target',
    'Wants=network-online.target',
    '# A missing or wrong token is a configuration fault, not something to retry forever.',
    'StartLimitIntervalSec=300',
    'StartLimitBurst=5',
    '',
    '[Service]',
    'Type=simple',
    `EnvironmentFile=${envFile}`,
    `Environment="PATH=${envPath}"`,
    `WorkingDirectory=${repoDir}`,
    `ExecStart="${nodePath}" daemon.mjs`,
    'Restart=on-failure',
    'RestartSec=10',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

/** The shell line that loads the env file and starts the daemon. */
function startLine({ nodePath, envFile }) {
  return `set -a; . ${shellQuote(envFile)}; set +a; exec ${shellQuote(nodePath)} daemon.mjs`
}

function windowsStartupCmd({ nodePath, repoDir, envFile, distro }) {
  return [
    '@echo off',
    'rem Written by `ticket-desk service install`. Starts the desk inside WSL at login.',
    `start "" /min wsl.exe -d "${distro}" --cd "${repoDir}" -- /bin/sh -lc "${startLine({ nodePath, envFile })}"`,
    '',
  ].join('\r\n')
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function launchdPlist({ nodePath, repoDir, envFile, path: envPath }) {
  const args = ['/bin/sh', '-lc', startLine({ nodePath, envFile })]
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(LAUNCHD_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((arg) => `    <string>${xmlEscape(arg)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(repoDir)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${xmlEscape(envPath)}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/**
 * What to write, and what to run afterwards, to start the desk at login. Pure: it returns
 * descriptions and the caller writes them. `path` is the PATH the service runs with, which
 * has to include the folders holding `node`, `git` and `claude`.
 */
export function serviceFiles(platform, inputs = {}) {
  const fields = {
    nodePath: checkQuotable('nodePath', inputs.nodePath),
    repoDir: checkField('repoDir', inputs.repoDir),
    envFile: checkQuotable('envFile', inputs.envFile),
    path: checkField('path', inputs.path),
  }
  const homeDir = inputs.homeDir ? checkField('homeDir', inputs.homeDir) : null

  const systemd = () => ({
    kind: 'systemd',
    files: [{ path: homePath(homeDir, UNIT_PATH), content: systemdUnit(fields) }],
    enable: [
      // A --user manager is stopped when the person's last session ends, which on WSL means
      // closing the last Ubuntu window. Lingering is what makes "it keeps running in the
      // background" true. Self-lingering needs no root under the default policy; if it is
      // refused, the caller reports that line as failed rather than hiding it.
      ['loginctl', 'enable-linger'],
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', `${SERVICE_NAME}.service`],
    ],
  })

  if (platform === 'linux') return systemd()

  if (platform === 'wsl') {
    if (typeof inputs.systemd !== 'boolean') {
      throw new Error('ticket-desk: on WSL, say whether systemd is running (systemd: true or false)')
    }
    if (inputs.systemd) return systemd()
    const distro = String(inputs.distro ?? inputs.env?.WSL_DISTRO_NAME ?? '').trim()
    if (!distro) {
      throw new Error('ticket-desk: the WSL distro name is required (WSL_DISTRO_NAME) to start at login')
    }
    if (/["\r\n]/.test(distro)) throw new Error('ticket-desk: the WSL distro name contains a quote')
    const startupDir = String(inputs.startupDir ?? '').trim()
    if (!startupDir) {
      throw new Error(
        'ticket-desk: startupDir is required on WSL without systemd — the Windows Startup folder, ' +
          'reachable from here as /mnt/c/Users/<you>/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup'
      )
    }
    checkField('repoDir', fields.repoDir)
    if (/"/.test(fields.repoDir)) throw new Error('ticket-desk: repoDir contains a quote')
    return {
      kind: 'windows-startup',
      files: [
        {
          path: path.join(startupDir, `${SERVICE_NAME}.cmd`),
          content: windowsStartupCmd({ ...fields, distro }),
        },
      ],
      enable: [],
      // The Startup file only runs at the next Windows sign-in, so without this the desk is
      // written down as installed and nothing is running. The caller starts it detached, the
      // same line the login file uses, and says so — or says what to type instead.
      start: { file: '/bin/sh', args: ['-lc', startLine(fields)] },
    }
  }

  if (platform === 'darwin') {
    const plistPath = homePath(homeDir, PLIST_PATH)
    return {
      kind: 'launchd',
      files: [{ path: plistPath, content: launchdPlist(fields) }],
      enable: [['launchctl', 'load', '-w', plistPath]],
    }
  }

  throw new Error(`ticket-desk: ${String(platform)} is not a supported platform for a login service`)
}
