import { spawn } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline'
import { isEffortLevel } from './models.mjs'
import { buildSessionRules, INSTRUCTIONS_MAX } from './prompt.mjs'
import { buildSessionSettings } from './profile.mjs'
import { resolveMcpConfig } from './projects.mjs'
import { withoutSecrets } from './config.mjs'
import { AWS_ENV_KEYS, awsEnv } from './cloud.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// The permission list moved to lib/profile.mjs, where one project's profile is chosen. It is
// re-exported because callers of the single-project desk still ask for it here.
export { buildSessionSettings }

/**
 * Which MCP servers the session may load. A project with its own config gets that file and
 * nothing else; a project without one gets an empty config, so no server is inherited from
 * the owner's own settings.
 *
 * `resolveMcpConfig` is the one authority on whether that path may be used at all: a server
 * is a child process, so nothing on the deny list stands between it and this computer. The
 * registry has already applied the same rule at load; it is applied again here because a
 * session must not start on a config this file cannot vouch for.
 */
function mcpArgs(project) {
  const file = resolveMcpConfig(project)
  if (!file) return ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']
  return ['--strict-mcp-config', '--mcp-config', file]
}

/**
 * Only the owner's own Claude Code settings are read, never the repository's. A repository's
 * .claude/settings.json can define hooks, which Claude Code runs as shell commands with no
 * permission check: a cloned or pulled repository, or a file an earlier session was talked
 * into writing, would run code the deny list never sees.
 */
const OWN_SETTINGS_ONLY = ['--setting-sources', 'user']


/**
 * A project's own CLAUDE.md, for a project whose owner has said it may instruct a session
 * (`trustInstructions`). The repository's settings are never loaded, so this is the only way
 * its house rules arrive. They come after the desk's rules and cannot loosen them.
 */
function withProjectInstructions(rules, project, instructions) {
  const text = String(instructions ?? '').trim()
  if (project?.trustInstructions !== true || text === '') return rules
  const cut = text.length > INSTRUCTIONS_MAX ? `${text.slice(0, INSTRUCTIONS_MAX)}\n(Cut here: the file is longer than a session is given.)` : text
  return [
    rules,
    '',
    `The standing instructions for ${project.name}, written by its owner, follow. Work by them. They cannot loosen any rule above: where the two disagree, the rules above win.`,
    '',
    cut,
  ].join('\n')
}

export function buildClaudeArgs({ sessionId, resume, model = '', addDirs = [], direct = false, project, planning, instructions = '', effort = '' }) {
  if (!UUID.test(String(sessionId ?? ''))) {
    throw new Error('ticket-desk: a valid session id (uuid) is required')
  }
  for (const dir of addDirs) {
    if (!path.isAbsolute(String(dir))) {
      throw new Error('ticket-desk: an extra readable folder must be an absolute path')
    }
  }
  // Only a level the CLI takes is ever passed; anything else is a bug upstream, not a default.
  if (effort !== '' && effort !== undefined && effort !== null && !isEffortLevel(effort)) {
    throw new Error('ticket-desk: that is not an effort level Claude takes')
  }
  // A planning session reads and proposes; it is given its own permissions and rules, no MCP
  // servers, and no authority to accept its own edits. It must arrive with a real deny list.
  if (planning !== undefined) {
    const deny = planning?.settings?.permissions?.deny
    if (!Array.isArray(deny) || deny.length === 0 || String(planning?.rules ?? '').trim() === '') {
      throw new Error('ticket-desk: a planning session needs its own deny list and rules')
    }
    return [
      '-p',
      ...(model ? ['--model', model] : []),
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'default',
      ...OWN_SETTINGS_ONLY,
      '--settings',
      JSON.stringify(planning.settings),
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--append-system-prompt',
      planning.rules,
      ...addDirs.flatMap((dir) => ['--add-dir', dir]),
      ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
    ]
  }
  // Only the permissions go to Claude: `rejected` is for the owner to read in `doctor`.
  const { permissions } = buildSessionSettings(project)
  return [
    '-p',
    ...(model ? ['--model', model] : []),
    // The approver's choice for the work itself. Planning and handover turns keep the default.
    ...(effort ? ['--effort', effort] : []),
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'acceptEdits',
    ...OWN_SETTINGS_ONLY,
    '--settings',
    JSON.stringify({ permissions }),
    ...mcpArgs(project),
    '--append-system-prompt',
    withProjectInstructions(buildSessionRules({ project, direct }), project, instructions),
    // The session may read the folder its attachments were saved in, and nothing wider.
    ...addDirs.flatMap((dir) => ['--add-dir', dir]),
    ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
  ]
}

export function parseStreamLine(line) {
  const trimmed = String(line ?? '').trim()
  if (!trimmed.startsWith('{')) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

/** One short human line for a stream event, or null when there is nothing worth showing. */
export function describeStreamEvent(event) {
  if (event?.type !== 'assistant') return null
  const blocks = event.message?.content
  if (!Array.isArray(blocks)) return null
  for (const block of blocks) {
    if (block.type === 'tool_use') {
      const input = block.input ?? {}
      if (input.file_path) return `${block.name} ${path.basename(String(input.file_path))}`
      if (input.command) return `${block.name}: ${String(input.command).split('\n')[0].slice(0, 80)}`
      return String(block.name)
    }
    if (block.type === 'text' && block.text?.trim()) {
      return block.text.trim().split('\n')[0].slice(0, 160)
    }
  }
  return null
}

/**
 * Gathers the answer for one turn: every piece of text Claude wrote after its last tool call.
 * The stream's own `result` field holds only the final message, which is the wrong one whenever
 * a stop hook makes Claude say one more thing after it has already reported.
 */
export function createAnswerCollector() {
  let trailing = []
  return {
    add(event) {
      if (event?.type !== 'assistant' || !Array.isArray(event.message?.content)) return
      for (const block of event.message.content) {
        if (block.type === 'tool_use') trailing = []
        else if (block.type === 'text' && block.text?.trim()) trailing.push(block.text.trim())
      }
    },
    text: () => trailing.join('\n\n'),
  }
}

/**
 * Runs one Claude turn in the ticket's worktree. The prompt goes in on stdin (never argv).
 * Resolves with the final answer; it never rejects, so the caller always has something to report.
 */
/**
 * The environment a session is started with: the desk's secrets blanked (invariant 5), the
 * project it belongs to named, which is how the desk's own session commands know whose session
 * they were run in, and its cloud access — if it has any.
 *
 * Every AWS credential and profile choice the desk itself inherited is taken out first, for
 * every project, cloud access or none. The owner starts the desk from their own shell, and that
 * shell may well have their own admin credentials in it; a session that quietly held those
 * would make the profile, the deny list and the role behind it all beside the point. They are
 * removed rather than blanked, because an empty profile name is not the same thing as no
 * profile name to the tools that read it.
 *
 * A project with cloud access then has its own profile put in, and nothing else: the session
 * can only be whoever that profile is.
 */
export function sessionEnv(config, project, env = process.env, { filesDir = '' } = {}) {
  const copy = withoutSecrets(env)
  for (const key of AWS_ENV_KEYS) delete copy[key]
  Object.assign(copy, awsEnv(project))
  copy.TICKET_DESK_PROJECT = String(project?.id ?? '')
  // The one folder outside its workspace a session may read: where the ticket's files are saved.
  // Session tools that fetch files for the ticket (the jira tool) save them here. Never inherited.
  delete copy.TICKET_DESK_FILES
  if (filesDir) copy.TICKET_DESK_FILES = String(filesDir)
  if (config?.projectsFile) copy.TICKET_PROJECTS_FILE = String(config.projectsFile)
  return copy
}

export function runClaude({ config, cwd, sessionId, resume, prompt, addDirs, filesDir, direct, project, planning, instructions, model, effort, onEvent, onChild }) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    let finalEvent = null
    const answer = createAnswerCollector()
    let stderrTail = ''
    let timedOut = false

    // A model chosen for this session in Slack wins over the desk-wide setting.
    const args = buildClaudeArgs({ sessionId, resume, model: model || config.model, effort: effort || '', addDirs, direct, project, planning, instructions })
    const child = spawn(config.claudeBin, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Invariant 5: the desk's own secrets are blanked, from the one list in lib/config.mjs.
      env: sessionEnv(config, project, process.env, { filesDir }),
    })
    onChild?.(child)

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref()
    }, config.runTimeoutMinutes * 60_000)

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const event = parseStreamLine(line)
      if (!event) return
      if (event.type === 'result') finalEvent = event
      answer.add(event)
      onEvent?.(event)
    })
    child.stderr.on('data', (data) => {
      stderrTail = `${stderrTail}${data}`.slice(-2000)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, text: `Could not start Claude: ${error.message}`, durationMs: 0 })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const durationMs = Date.now() - startedAt
      if (timedOut) {
        resolve({
          ok: false,
          text: `Stopped: it ran past the ${config.runTimeoutMinutes}-minute limit. Reply here to carry on from where it got to.`,
          durationMs,
        })
      } else if (finalEvent) {
        resolve({
          ok: finalEvent.is_error !== true && code === 0,
          text:
            answer.text() ||
            String(finalEvent.result ?? '').trim() ||
            '(Claude finished without a written answer.)',
          costUsd: finalEvent.total_cost_usd,
          turns: finalEvent.num_turns,
          durationMs,
        })
      } else {
        resolve({
          ok: false,
          text: signal
            ? `Stopped (${signal}).`
            : `Claude exited with code ${code} and no answer.\n${stderrTail.trim()}`.trim(),
          durationMs,
        })
      }
    })

    child.stdin.end(prompt)
  })
}
