import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { detectPlatform, serviceFiles, terminalCommand } from '../lib/platform.mjs'

const LINUX_KERNEL = 'Linux version 6.17.4-200.fc42.x86_64 (gcc 15)'
const WSL_KERNEL = 'Linux version 5.15.167.4-microsoft-standard-WSL2 (gcc 11)'

const only = (...names) => (name) => (names.includes(name) ? `/usr/bin/${name}` : null)
const none = () => null

const WINDOW = { title: 'Session DT-4', cwd: '/home/leon/dev/dawn maps', command: ['claude', '--resume', 'abc'] }

describe('platform: which machine is this', () => {
  it('reads a WSL kernel out of /proc/version', () => {
    assert.equal(detectPlatform({ platform: 'linux', env: {}, readFile: () => WSL_KERNEL }), 'wsl')
    assert.equal(
      detectPlatform({ platform: 'linux', env: {}, readFile: () => 'Linux version 5.15-Microsoft' }),
      'wsl'
    )
  })

  it('calls an ordinary Linux kernel Linux', () => {
    assert.equal(detectPlatform({ platform: 'linux', env: {}, readFile: () => LINUX_KERNEL }), 'linux')
  })

  it('falls back to the WSL environment variable when /proc/version cannot be read', () => {
    const readFile = () => {
      throw new Error('ENOENT')
    }
    assert.equal(detectPlatform({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' }, readFile }), 'wsl')
    assert.equal(detectPlatform({ platform: 'linux', env: {}, readFile }), 'linux')
  })

  it('knows macOS, and refuses to guess at anything else', () => {
    assert.equal(detectPlatform({ platform: 'darwin', env: {}, readFile: () => '' }), 'darwin')
    assert.equal(detectPlatform({ platform: 'win32', env: {}, readFile: () => '' }), 'unsupported')
    assert.equal(detectPlatform({ platform: 'freebsd', env: {}, readFile: () => '' }), 'unsupported')
  })
})

describe('platform: the terminal window for a session', () => {
  it('prefers ptyxis on Linux and passes the command through untouched', () => {
    const found = terminalCommand('linux', WINDOW, { which: only('ptyxis', 'xterm') })
    assert.equal(found.file, 'ptyxis')
    assert.deepEqual(found.args, [
      '--new-window',
      '-T',
      'Session DT-4',
      '-d',
      '/home/leon/dev/dawn maps',
      '--',
      'claude',
      '--resume',
      'abc',
    ])
  })

  it('falls back through gnome-terminal and konsole, keeping the working directory', () => {
    const gnome = terminalCommand('linux', WINDOW, { which: only('gnome-terminal', 'konsole') })
    assert.equal(gnome.file, 'gnome-terminal')
    assert.ok(gnome.args.includes('--working-directory'))
    assert.equal(gnome.args[gnome.args.indexOf('--working-directory') + 1], '/home/leon/dev/dawn maps')
    assert.deepEqual(gnome.args.slice(-3), ['claude', '--resume', 'abc'])

    const konsole = terminalCommand('linux', WINDOW, { which: only('konsole') })
    assert.equal(konsole.file, 'konsole')
    assert.equal(konsole.args[konsole.args.indexOf('--workdir') + 1], '/home/leon/dev/dawn maps')
    assert.deepEqual(konsole.args.slice(-3), ['claude', '--resume', 'abc'])
  })

  it('reaches xterm last, quoting the folder it has to change into', () => {
    const found = terminalCommand('linux', WINDOW, { which: only('xterm') })
    assert.equal(found.file, 'xterm')
    const script = found.args[found.args.indexOf('-c') + 1]
    assert.match(script, /^cd '\/home\/leon\/dev\/dawn maps' && exec "\$@"$/)
    // The command stays its own arguments, so nothing in it needs quoting and the
    // window can still be recognised by its argument list later.
    assert.deepEqual(found.args.slice(-3), ['claude', '--resume', 'abc'])
  })

  it('says there is no window rather than inventing a terminal', () => {
    assert.equal(terminalCommand('linux', WINDOW, { which: none }), null)
    assert.equal(terminalCommand('unsupported', WINDOW, { which: only('ptyxis') }), null)
  })

  it('runs the command inside the distro through Windows Terminal on WSL', () => {
    const found = terminalCommand('wsl', WINDOW, {
      which: only('wt.exe'),
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
    })
    assert.equal(found.file, 'wt.exe')
    assert.ok(found.args.includes('wsl.exe'))
    assert.equal(found.args[found.args.indexOf('-d') + 1], 'Ubuntu-24.04')
    assert.equal(found.args[found.args.indexOf('--cd') + 1], '/home/leon/dev/dawn maps')
    assert.deepEqual(found.args.slice(-3), ['claude', '--resume', 'abc'])
    assert.equal(found.args[found.args.indexOf('--title') + 1], 'Session DT-4')
  })

  it('has no window on WSL without Windows Terminal', () => {
    assert.equal(terminalCommand('wsl', WINDOW, { which: none, env: { WSL_DISTRO_NAME: 'Ubuntu' } }), null)
  })

  it('drives Terminal.app through osascript on macOS', () => {
    const found = terminalCommand('darwin', WINDOW, { which: only('osascript') })
    assert.equal(found.file, 'osascript')
    const script = found.args.join('\n')
    assert.match(script, /tell application "Terminal"/)
    assert.match(script, /cd '\/home\/leon\/dev\/dawn maps'/)
    // Every word of the command is quoted, so a path with a space in it survives the trip
    // through AppleScript and the shell it starts.
    assert.match(script, /exec 'claude' '--resume' 'abc'/)
    assert.match(script, /Session DT-4/)
  })

  it('refuses a request with nothing to run', () => {
    assert.throws(() => terminalCommand('linux', { ...WINDOW, command: [] }, { which: none }), /command/)
    assert.throws(() => terminalCommand('linux', { ...WINDOW, cwd: 'relative' }, { which: none }), /absolute/)
  })
})

describe('platform: the file that starts the desk at login', () => {
  const inputs = {
    nodePath: '/home/leon/.nvm/versions/node/v22.14.0/bin/node',
    repoDir: '/home/leon/dev/dawn maps',
    envFile: '/home/leon/.config/ticket-desk/env',
    path: '/home/leon/.local/bin:/usr/bin:/bin',
  }

  it('writes a systemd user unit on Linux', () => {
    const service = serviceFiles('linux', inputs)
    assert.equal(service.kind, 'systemd')
    assert.equal(service.files.length, 1)
    assert.match(service.files[0].path, /systemd\/user\/ticket-desk\.service$/)
    const unit = service.files[0].content
    assert.match(unit, /EnvironmentFile=\/home\/leon\/\.config\/ticket-desk\/env/)
    assert.match(unit, /Environment="PATH=\/home\/leon\/\.local\/bin:\/usr\/bin:\/bin"/)
    assert.match(unit, /WorkingDirectory=\/home\/leon\/dev\/dawn maps/)
    // The node path is quoted, so a folder with a space in it still starts.
    assert.match(unit, /ExecStart="\/home\/leon\/\.nvm\/versions\/node\/v22\.14\.0\/bin\/node" daemon\.mjs/)
    assert.deepEqual(service.enable, [
      // A --user manager stops with the person's last session, so without lingering the desk
      // dies when the last terminal window is closed.
      ['loginctl', 'enable-linger'],
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', 'ticket-desk.service'],
    ])
  })

  it('quotes the PATH, so a Windows folder with a space in it is not thrown away', () => {
    // systemd reads Environment= as whitespace-separated assignments: unquoted, this PATH
    // would become "/usr/bin:/mnt/c/Program" and everything after it would be discarded.
    const spacey = '/usr/bin:/mnt/c/Program Files/WindowsApps:/mnt/c/Users/Kira Smith/AppData/Local'
    const unit = serviceFiles('linux', { ...inputs, path: spacey }).files[0].content
    assert.ok(unit.includes(`Environment="PATH=${spacey}"`), unit)
    assert.throws(() => serviceFiles('linux', { ...inputs, path: '/usr/bin:/a"b' }), /double quote/)
  })

  it('always gives an absolute path, because the caller writes it as it is given', () => {
    const service = serviceFiles('linux', { ...inputs, homeDir: '/home/leon' })
    assert.equal(service.files[0].path, '/home/leon/.config/systemd/user/ticket-desk.service')
    for (const platform of ['linux', 'darwin']) {
      assert.equal(path.isAbsolute(serviceFiles(platform, inputs).files[0].path), true, platform)
    }
  })

  it('uses the same unit on WSL when systemd is running there', () => {
    const service = serviceFiles('wsl', { ...inputs, systemd: true })
    assert.equal(service.kind, 'systemd')
    assert.match(service.files[0].content, /ExecStart=/)
  })

  it('writes a Windows Startup command file on WSL without systemd', () => {
    const service = serviceFiles('wsl', {
      ...inputs,
      systemd: false,
      distro: 'Ubuntu-24.04',
      startupDir: '/mnt/c/Users/Leon Smith/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup',
    })
    assert.equal(service.kind, 'windows-startup')
    assert.equal(
      service.files[0].path,
      '/mnt/c/Users/Leon Smith/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/ticket-desk.cmd'
    )
    const cmd = service.files[0].content
    assert.match(cmd, /^@echo off/)
    assert.match(cmd, /wsl\.exe -d "Ubuntu-24\.04"/)
    assert.match(cmd, /--cd "\/home\/leon\/dev\/dawn maps"/)
    assert.match(cmd, /'\/home\/leon\/\.config\/ticket-desk\/env'/)
    assert.match(cmd, /exec '\/home\/leon\/\.nvm\/versions\/node\/v22\.14\.0\/bin\/node' daemon\.mjs/)
    assert.deepEqual(service.enable, [])
    // The Startup file only runs at the next Windows sign-in, so the caller is told how to
    // start the desk now as well. Without it, setup reports an installed desk and nothing runs.
    assert.equal(service.start.file, '/bin/sh')
    assert.equal(service.start.args[0], '-lc')
    assert.match(service.start.args[1], /'\/home\/leon\/\.config\/ticket-desk\/env'/)
    assert.match(service.start.args[1], /daemon\.mjs$/)
  })

  it('takes the distro from the environment when it is not given one', () => {
    const service = serviceFiles('wsl', {
      ...inputs,
      systemd: false,
      startupDir: '/mnt/c/Startup',
      env: { WSL_DISTRO_NAME: 'Debian' },
    })
    assert.match(service.files[0].content, /wsl\.exe -d "Debian"/)
  })

  it('refuses to write a Startup file it cannot aim or name', () => {
    assert.throws(
      () => serviceFiles('wsl', { ...inputs, systemd: false, distro: 'Ubuntu' }),
      /startupDir/
    )
    assert.throws(
      () => serviceFiles('wsl', { ...inputs, systemd: false, startupDir: '/mnt/c/Startup', env: {} }),
      /WSL_DISTRO_NAME/
    )
  })

  it('needs to be told whether WSL has systemd, rather than assuming', () => {
    assert.throws(() => serviceFiles('wsl', inputs), /systemd/)
  })

  it('writes a launchd agent on macOS', () => {
    const service = serviceFiles('darwin', inputs)
    assert.equal(service.kind, 'launchd')
    assert.match(service.files[0].path, /Library\/LaunchAgents\/.*\.plist$/)
    const plist = service.files[0].content
    assert.match(plist, /<key>Label<\/key>/)
    assert.match(plist, /<string>\/home\/leon\/dev\/dawn maps<\/string>/)
    assert.match(plist, /'\/home\/leon\/\.config\/ticket-desk\/env'/)
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/)
    assert.equal(service.enable.length, 1)
    assert.equal(service.enable[0][0], 'launchctl')
  })

  it('refuses an unsupported platform, loudly', () => {
    assert.throws(() => serviceFiles('unsupported', inputs), /unsupported/)
    assert.throws(() => serviceFiles('win32', inputs), /win32/)
  })

  it('refuses a path it cannot put in a file safely', () => {
    assert.throws(() => serviceFiles('linux', { ...inputs, repoDir: '/repo\nExecStart=/bin/sh' }), /newline/)
    assert.throws(() => serviceFiles('darwin', { ...inputs, envFile: "/home/leon/it's/env" }), /quote/)
  })
})
