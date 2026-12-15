#!/usr/bin/env node
/**
 * The command line: setup | doctor | project add | service install | run.
 *
 * This file is glue and nothing else. It finds the paths, reads the env file, builds the real
 * outside world (a shell runner, fetch, the file system, hidden input) and hands it to
 * lib/setup.mjs or lib/doctor.mjs, which hold all the thinking and all the tests.
 */

import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

import { buildProject, parseEnvFile, runSetup, writeProjectsFile } from '../lib/setup.mjs'
import { checkLinearKey, runDoctor } from '../lib/doctor.mjs'
import { findProject, findTeam } from '../lib/linear-write.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')

const USAGE = `Ticket Desk

  ticket-desk setup              set this computer up from nothing, one question at a time
  ticket-desk doctor             check everything that has to be true, and say how to fix what is not
  ticket-desk project add        add another repository to the desk
  ticket-desk service install    start the desk automatically when you log in
  ticket-desk run                run the desk here in this window (Ctrl+C stops it)

Guides: README.md, docs/SETUP-WINDOWS.md, docs/SETUP-LINUX.md, docs/USING.md`

function homePaths(env) {
  const home = os.homedir()
  const configDir = path.join(home, '.config/ticket-desk')
  const projectsFile = String(env.TICKET_PROJECTS_FILE ?? '').trim() || path.join(configDir, 'projects.json')
  // Same rule as lib/config.mjs: a desk with no projects file keeps its WindowShop-era state folder.
  const stateName = fs.existsSync(projectsFile) ? 'ticket-desk' : 'windowshop-ticket-desk'
  return {
    envFile: String(env.TICKET_DESK_ENV_FILE ?? '').trim() || path.join(configDir, 'env'),
    projectsFile,
    stateDir: String(env.TICKET_STATE_DIR ?? '').trim() || path.join(home, '.local/state', stateName),
  }
}

function readEnvFile(file) {
  try {
    return parseEnvFile(fs.readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

/** Runs a command and reports its exit code instead of throwing on a non-zero one. */
function run(file, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 60_000, ...options }, (error, stdout, stderr) => {
      if (error && error.code === 'ENOENT') {
        reject(new Error(`${file} is not installed, or not on the PATH`))
        return
      }
      resolve({ code: error?.code ?? 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/** Loads a module the other owners write, with a plain message when it is not there yet. */
async function need(relative) {
  try {
    return await import(new URL(relative, import.meta.url))
  } catch (error) {
    throw new Error(`ticket-desk: could not load ${relative} (${error.message})`)
  }
}

function createIo() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const print = (line = '') => process.stdout.write(`${line}\n`)
  const ask = (question) => new Promise((resolve) => rl.question(question, resolve))
  return {
    print,
    ask,
    /** Asks for a secret without echoing it, and without leaving it in the line history. */
    askHidden(question) {
      return new Promise((resolve) => {
        const original = rl._writeToOutput?.bind(rl)
        rl._writeToOutput = (text) => {
          if (text.includes(question)) process.stdout.write(question)
        }
        rl.question(question, (answer) => {
          rl._writeToOutput = original
          rl.history = []
          process.stdout.write('\n')
          resolve(answer)
        })
      })
    },
    async confirm(question) {
      const answer = await ask(`${question}[y/n] `)
      return /^y(es)?$/i.test(answer.trim())
    },
    close: () => rl.close(),
  }
}

async function slackHistory(botToken, channelId) {
  const { buildSlackRequest } = await import('../lib/slack.mjs')
  const response = await fetch(
    'https://slack.com/api/conversations.history',
    buildSlackRequest(botToken, 'conversations.history', { channel: channelId, limit: 20 })
  )
  const result = await response.json().catch(() => ({}))
  if (result.ok !== true) throw new Error(`Slack could not read that channel: ${result.error ?? response.status}`)
  return result.messages ?? []
}

/** The channels the desk is already in, so setup can offer a list instead of asking for an id. */
async function slackChannels(botToken) {
  const { buildSlackRequest } = await import('../lib/slack.mjs')
  const response = await fetch(
    'https://slack.com/api/conversations.list',
    buildSlackRequest(botToken, 'conversations.list', {
      types: 'public_channel,private_channel',
      exclude_archived: true,
      limit: 200,
    })
  )
  const result = await response.json().catch(() => ({}))
  if (result.ok !== true) throw new Error(`Slack could not list channels: ${result.error ?? response.status}`)
  return (result.channels ?? [])
    .filter((channel) => channel?.is_member === true)
    .map((channel) => ({ id: String(channel.id ?? ''), name: String(channel.name ?? '') }))
    .filter((channel) => channel.id)
}

async function slackBotUserId(botToken) {
  const { buildSlackRequest } = await import('../lib/slack.mjs')
  const response = await fetch('https://slack.com/api/auth.test', buildSlackRequest(botToken, 'auth.test'))
  const result = await response.json().catch(() => ({}))
  return result.user_id ?? null
}

/** What to type to start the desk on this machine, for the health check's fix line. */
async function startCommandFor(platform) {
  if (platform === 'darwin') return 'launchctl kickstart -k gui/$(id -u)/com.ticket-desk.daemon'
  if (await systemdIsRunning()) return 'systemctl --user start ticket-desk'
  return `cd ${repoRoot} && node bin/ticket-desk.mjs run   (and leave that window open)`
}

async function doctorDeps(paths) {
  const env = readEnvFile(paths.envFile)
  const { detectPlatform } = await need('../lib/platform.mjs')
  const { PROFILE_NAMES, buildSessionSettings, profileRunsRepoCode, refuseProjectEntry } =
    await need('../lib/profile.mjs')
  const { loadProjects } = await need('../lib/projects.mjs')
  let projects = []
  // A computer that has never been set up has neither a projects file nor the old one-project
  // settings. That is not a broken file to correct: it is the first step still to take.
  const neverSetUp = !fs.existsSync(paths.projectsFile) && !String(env.TICKET_REPO_DIR ?? '').trim()
  if (neverSetUp) {
    process.stdout.write(`FAIL projects: this computer has not been set up yet\n      fix: node bin/ticket-desk.mjs setup\n`)
  } else {
    try {
      projects = loadProjects({ file: paths.projectsFile, legacyEnv: env, profileNames: PROFILE_NAMES }).all
    } catch (error) {
      process.stdout.write(`FAIL projects.json: ${error.message}\n      fix: correct ${paths.projectsFile}\n`)
    }
  }
  const platform = detectPlatform({})
  return {
    config: {
      envFile: paths.envFile,
      appToken: env.SLACK_APP_TOKEN ?? '',
      botToken: env.SLACK_BOT_TOKEN ?? '',
      linearApiKey: env.LINEAR_API_KEY ?? '',
      jiraSite: env.JIRA_SITE ?? '',
      jiraEmail: env.JIRA_EMAIL ?? '',
      jiraApiToken: env.JIRA_API_TOKEN ?? '',
      claudeBin: env.TICKET_CLAUDE_BIN || 'claude',
      stateDir: paths.stateDir,
      // Only the notes settings: none of them is a secret.
      notesEnv: Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('TICKET_NOTES_'))),
      projects,
    },
    run,
    detectPlatform: () => platform,
    buildSessionSettings,
    explainRefusal: refuseProjectEntry,
    runsRepoCode: profileRunsRepoCode,
    startCommand: await startCommandFor(platform),
    findTeam,
    findProject,
  }
}

/** Is systemd actually running? On WSL it often is not, and then the desk starts another way. */
async function systemdIsRunning() {
  try {
    const result = await run('systemctl', ['--user', 'is-system-running'])
    return !/not been booted with systemd|Failed to connect/i.test(`${result.stdout}${result.stderr}`)
  } catch {
    return false
  }
}

/**
 * The Windows Startup folder as seen from inside WSL. Windows itself is the only reliable
 * source of the account's name, so it is asked.
 */
async function windowsStartupDir() {
  const tail = 'Microsoft/Windows/Start Menu/Programs/Startup'
  try {
    const result = await run('cmd.exe', ['/C', 'echo %APPDATA%'], { cwd: '/mnt/c' })
    const appData = result.stdout.trim()
    if (/^[A-Za-z]:\\/.test(appData)) {
      const drive = appData[0].toLowerCase()
      const rest = appData.slice(3).replace(/\\/g, '/')
      return path.join(`/mnt/${drive}`, rest, tail)
    }
  } catch {
    // cmd.exe is not reachable from here; fall back to looking for the one Windows account
  }
  const users = '/mnt/c/Users'
  const candidates = fs
    .readdirSync(users, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !['Public', 'Default', 'All Users', 'Default User'].includes(entry.name))
    .map((entry) => path.join(users, entry.name, 'AppData/Roaming', tail))
    .filter((candidate) => fs.existsSync(candidate))
  if (candidates.length === 1) return candidates[0]
  throw new Error(
    'ticket-desk: could not work out your Windows Startup folder. Run ticket-desk service install again ' +
      'from inside Windows Terminal, or start the desk by hand with ticket-desk run.'
  )
}

async function installService(paths) {
  const { detectPlatform, serviceFiles } = await need('../lib/platform.mjs')
  const platform = detectPlatform({})
  const inputs = {
    nodePath: process.execPath,
    repoDir: repoRoot,
    envFile: paths.envFile,
    path: process.env.PATH ?? '',
  }
  if (platform === 'wsl') {
    inputs.systemd = await systemdIsRunning()
    if (!inputs.systemd) {
      inputs.distro = String(process.env.WSL_DISTRO_NAME ?? '').trim()
      inputs.startupDir = await windowsStartupDir()
    }
  }
  const plan = serviceFiles(platform, inputs)
  for (const file of plan.files) {
    fs.mkdirSync(path.dirname(file.path), { recursive: true })
    fs.writeFileSync(file.path, file.content)
  }
  const done = []
  for (const command of plan.enable ?? []) {
    const [file, ...args] = command
    const result = await run(file, args)
    done.push(`${command.join(' ')} -> ${result.code === 0 ? 'done' : `failed: ${result.stderr.trim() || result.code}`}`)
  }
  // A Windows Startup file does nothing until the next sign-in, so the desk is started now as
  // well. If that cannot be done, the exact thing to type instead is printed: an installed
  // service and nothing running is the one outcome that must not read as success.
  if (plan.start) {
    try {
      const child = spawn(plan.start.file, plan.start.args, {
        cwd: repoRoot,
        detached: true,
        stdio: 'ignore',
      })
      child.unref()
      done.push(`started it now (process ${child.pid})`)
    } catch (error) {
      done.push(
        `could not start it now (${error.message}). Either sign out of Windows and back in, or run ` +
          `"cd ${repoRoot} && node bin/ticket-desk.mjs run" in an Ubuntu window and leave it open`
      )
    }
  }
  return {
    kind: plan.kind,
    message: `${plan.kind}: wrote ${plan.files.map((file) => file.path).join(', ')}${
      done.length > 0 ? `; ${done.join('; ')}` : ''
    }`,
  }
}

async function commandDoctor() {
  const paths = homePaths(process.env)
  const result = await runDoctor(await doctorDeps(paths))
  return result.ok ? 0 : 1
}

async function commandSetup() {
  const paths = homePaths(process.env)
  const io = createIo()
  try {
    const { PROFILE_NAMES } = await need('../lib/profile.mjs')
    const { validateProjects } = await need('../lib/projects.mjs')
    const manifestYaml = fs.readFileSync(path.join(repoRoot, 'setup/slack-app-manifest.yml'), 'utf8')
    const result = await runSetup({
      io,
      paths,
      existingEnv: readEnvFile(paths.envFile),
      manifestYaml,
      profileNames: PROFILE_NAMES,
      validateProjects,
      verifiers: {
        slackApp: async (token) => {
          // The app token is only ever used to open the socket, so that is what proves it.
          const { buildSlackRequest } = await import('../lib/slack.mjs')
          const response = await fetch(
            'https://slack.com/api/apps.connections.open',
            buildSlackRequest(token, 'apps.connections.open')
          )
          const body = await response.json().catch(() => ({}))
          return body.ok === true ? { ok: true } : { ok: false, reason: body.error ?? `HTTP ${response.status}` }
        },
        slackBot: async (token) => {
          const { buildSlackRequest } = await import('../lib/slack.mjs')
          const response = await fetch('https://slack.com/api/auth.test', buildSlackRequest(token, 'auth.test'))
          const body = await response.json().catch(() => ({}))
          return body.ok === true ? { ok: true } : { ok: false, reason: body.error ?? `HTTP ${response.status}` }
        },
        linear: async (key) => {
          const check = await checkLinearKey({ apiKey: key, needed: true, fetchImpl: fetch })
          return check.ok ? { ok: true } : { ok: false, reason: check.detail }
        },
      },
      slack: { history: slackHistory, botUserId: slackBotUserId, channels: slackChannels },
      installService: () => installService(paths),
      runDoctor: async () => runDoctor(await doctorDeps(paths)),
    })
    return result.ok ? 0 : 1
  } finally {
    io.close()
  }
}

async function commandProjectAdd() {
  const paths = homePaths(process.env)
  const io = createIo()
  try {
    const { PROFILE_NAMES } = await need('../lib/profile.mjs')
    const { validateProjects } = await need('../lib/projects.mjs')
    let existing = []
    try {
      existing = JSON.parse(fs.readFileSync(paths.projectsFile, 'utf8')).projects ?? []
    } catch {
      io.print(`No projects file yet at ${paths.projectsFile}; this will create it.`)
    }
    const answers = {
      name: (await io.ask('A name for the project, as people will say it: ')).trim(),
      repoDir: (await io.ask('The full path of its folder on this computer: ')).trim(),
      mode: (await io.ask('Work in a separate copy per ticket, or in the folder itself? [worktree/in-place] ')).trim() ||
        'worktree',
    }
    if (answers.mode === 'worktree') {
      answers.worktreeRoot = (await io.ask('A folder to keep those copies in: ')).trim()
      answers.baseBranch = (await io.ask('The branch to start them from [main]: ')).trim() || 'main'
    }
    answers.profile = (await io.ask(`Which permission profile? [${PROFILE_NAMES.join('/')}] `)).trim() || 'generic'
    answers.channelId = (await io.ask('Its Slack channel id, or empty to link it later: ')).trim()
    answers.teamKey = (await io.ask('Its Linear team key, or empty for none: ')).trim()
    if (answers.teamKey) answers.linearProject = (await io.ask('The name of the Linear project to watch: ')).trim()

    const project = buildProject(answers)
    const result = writeProjectsFile({
      file: paths.projectsFile,
      projects: [...existing, project],
      validateProjects,
      profileNames: PROFILE_NAMES,
    })
    io.print(`Added "${project.name}" (${project.id}). ${result.file} now holds ${result.count} projects.`)
    io.print('Restart the desk for it to be served. On Linux: systemctl --user restart ticket-desk. On Windows: close and reopen the desk window, or sign out and in.')
    if (!project.channelId) io.print(`Then, in its Slack channel, post: link ${project.id}`)
    return 0
  } finally {
    io.close()
  }
}

async function commandServiceInstall() {
  const paths = homePaths(process.env)
  const result = await installService(paths)
  process.stdout.write(`${result.message}\n`)
  return 0
}

async function commandRun() {
  const paths = homePaths(process.env)
  const env = readEnvFile(paths.envFile)
  // Outside the service nothing has loaded the env file, so put it in place first. Values
  // already in the environment win, so one can be overridden for a single run.
  for (const [key, value] of Object.entries(env)) {
    if (process.env[key] === undefined) process.env[key] = value
  }
  if (!process.env.TICKET_PROJECTS_FILE) process.env.TICKET_PROJECTS_FILE = paths.projectsFile
  await import('../daemon.mjs')
  return null
}

const COMMANDS = {
  setup: commandSetup,
  doctor: commandDoctor,
  'project add': commandProjectAdd,
  'service install': commandServiceInstall,
  run: commandRun,
}

async function main(argv) {
  const words = argv.filter((word) => !word.startsWith('-'))
  const name = [words.slice(0, 2).join(' '), words[0]].find((candidate) => candidate in COMMANDS)
  if (!name) {
    process.stdout.write(`${USAGE}\n`)
    return words.length === 0 || argv.some((word) => word === '-h' || word === '--help') ? 0 : 2
  }
  return COMMANDS[name]()
}

try {
  const code = await main(process.argv.slice(2))
  // `run` keeps the process alive on purpose; everything else is finished here.
  if (code !== null) process.exit(code)
} catch (error) {
  // Not "nothing has been changed": this handler cannot know that, and setup writes two files
  // part way through. The health check is what says where the machine actually stands.
  process.stderr.write(`${error.message}\n`)
  process.stderr.write(
    'That step did not finish. Run `node bin/ticket-desk.mjs doctor` to see where things stand, ' +
      'and send its output if this makes no sense.\n'
  )
  process.exit(1)
}
