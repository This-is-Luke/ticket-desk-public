/**
 * Git from Slack: a fixed list of commands whose arguments this module builds itself.
 *
 * Text from Slack only selects a command (invariant 9). The only outside values that ever reach
 * git are a branch name that passed isSafeBranch and a 40-hex commit id. Pull and push are split
 * into describe (builds the card from the real state) and execute (re-checks that state and
 * refuses if it moved), so the button press does exactly what the card said (invariants 10, 11).
 *
 * Everything git prints is untrusted: a commit subject is written by whoever made the commit.
 * It is escaped wherever it is shown, and fenced so it cannot close the block it sits in.
 */

import crypto from 'node:crypto'
import path from 'node:path'
import { withoutSecrets } from './config.mjs'
import { isValidSha } from './release.mjs'

const COMMANDS = new Map([
  ['git status', 'status'],
  ['git log', 'log'],
  ['git diff', 'diff'],
  ['branches', 'branches'],
  ['pull', 'pull'],
  ['push', 'push'],
])
const READ_VERBS = new Set(['status', 'log', 'diff', 'branches'])

const BRANCH = /^[A-Za-z0-9._/-]{1,120}$/
// The project id rule from docs/design.md; kept here so a button value is checked on its own.
const PROJECT_ID = /^[a-z][a-z0-9-]{0,30}$/
const THREAD_TS = /^[0-9]{1,12}\.[0-9]{1,9}$/
const ACTION_KINDS = new Set(['pull', 'push'])
const ACTION_VALUE_MAX = 2000

const TEXT_MAX = 2800
const SECTION_MAX = 3000
const LOG_LINES = 15
const INCOMING_MAX = 15
const OUTGOING_MAX = 20
const SUBJECT_MAX = 160
const FENCE = '```'

export function parseGitCommand(text) {
  if (typeof text !== 'string') return null
  return COMMANDS.get(text.trim().toLowerCase().replace(/\s+/g, ' ')) ?? null
}

export function isSafeBranch(name) {
  return (
    typeof name === 'string' &&
    BRANCH.test(name) &&
    !name.startsWith('-') &&
    !name.includes('..') &&
    !name.startsWith('/') &&
    !name.endsWith('/') &&
    !name.endsWith('.lock')
  )
}

/* ------------------------------------------------------------------ text for Slack */

function escapeSlack(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** A URL's user and password (or token) never reach Slack, whichever command printed it. */
function redactCredentials(text) {
  return String(text ?? '').replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1')
}

/** Escaped, and no two backticks left side by side, so nothing inside can close a fence. */
function fenced(text) {
  return escapeSlack(
    redactCredentials(text)
      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
      .replace(/\r/g, '')
  ).replace(/`/g, '`​')
}

/** For a name shown inline in mrkdwn: escaped, and a backtick cannot end the code span. */
function inline(value) {
  return escapeSlack(redactCredentials(value)).replace(/`/g, "'")
}

/** Cuts to length without leaving a half-written escape such as `&l` at the end. */
function cutEscaped(text, max) {
  if (text.length <= max) return text
  return text.slice(0, max).replace(/&[a-z]{0,4}$/, '').replace(/`$/, '')
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`
const short = (sha) => String(sha ?? '').slice(0, 7)

/**
 * A code block of `raw` lines that, with `before` and `after`, fits `max` characters. Lines that
 * do not fit are dropped from the end and counted in a final note, so the reader knows the
 * output is incomplete and by how much.
 */
function codeBlock(raw, { before = '', after = '', max }) {
  const lines = String(raw ?? '').replace(/\n+$/, '').split('\n')
  if (lines.length === 1 && lines[0] === '') lines[0] = '(no output)'
  const open = `${before}${FENCE}\n`
  const close = `\n${FENCE}`
  const whole = `${open}${lines.map(fenced).join('\n')}${close}${after}`
  if (whole.length <= max) return whole

  const totalChars = lines.reduce((sum, line) => sum + line.length + 1, 0)
  // Room for the note, which is at most this long with any realistic counts.
  const budget = max - open.length - close.length - after.length - 80
  const shown = []
  let used = 0
  let rawShown = 0
  for (const line of lines) {
    const rendered = fenced(line)
    if (used + rendered.length + 1 > budget) break
    shown.push(rendered)
    used += rendered.length + 1
    rawShown += line.length + 1
  }
  if (shown.length === 0) {
    // A single line longer than the whole budget: show its start.
    let keep = Math.min(lines[0].length, budget)
    while (keep > 0 && fenced(lines[0].slice(0, keep)).length > budget) keep -= 1 + Math.floor(keep / 10)
    keep = Math.max(keep, 0)
    shown.push(cutEscaped(fenced(lines[0].slice(0, keep)), budget))
    rawShown = keep
  }
  const cutLines = lines.length - shown.length
  const cutChars = Math.max(totalChars - rawShown, 0)
  const note =
    cutLines > 0
      ? `\n_Cut to fit Slack: ${plural(cutLines, 'more line')}, ${cutChars} characters, not shown._`
      : `\n_Cut to fit Slack: ${cutChars} characters of a long line not shown._`
  return `${open}${shown.join('\n')}${close}${after}${note}`
}

/** One plain summary line, then the output in a code block, within Slack's limit. */
function slackText(summary, output) {
  return codeBlock(output, { before: `${summary}\n`, max: TEXT_MAX })
}

/* ------------------------------------------------------------------ running git */

/**
 * Settings in a repository's own config that make git run a program or talk somewhere else.
 * A session that can write into .git could plant one, and then the desk's own git commands,
 * which run outside every limit a session has, would run it. Hooks are switched off
 * separately (see withoutSecrets); these cannot be switched off from outside, so a repository
 * that has one is refused until its owner removes it.
 */
const UNSAFE_SETTING =
  /^(core\.(fsmonitor|sshcommand|gitproxy|askpass|pager|editor)|remote\..+\.(uploadpack|receivepack|pushurl|vcs|proxy)|filter\.|credential\.|include\.|includeif\.|protocol\.|url\.|gpg\.|diff\..+\.(textconv|command)|merge\..+\.driver|alias\.|pager\.|sequence\.editor|http\.(.+\.)?proxy|uploadpack\.|receive\.)/
/** Git LFS installed in the standard way. Exactly these values and no others are accepted. */
const STANDARD_LFS = {
  'filter.lfs.clean': 'git-lfs clean -- %f',
  'filter.lfs.smudge': 'git-lfs smudge -- %f',
  'filter.lfs.process': 'git-lfs filter-process',
  'filter.lfs.required': 'true',
}

function settingsEnv() {
  return { ...withoutSecrets(process.env), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
}

/**
 * The names of the settings in this repository's own config that the desk will not work
 * with. Listing config runs nothing. An empty answer means the repository is safe to use.
 */
export async function unsafeGitSettings({ cwd, run }) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new Error('ticket-desk: git needs an absolute folder')
  }
  let stdout
  try {
    ;({ stdout } = await run('git', ['config', '--local', '--includes', '--list', '-z'], {
      cwd,
      env: settingsEnv(),
      maxBuffer: 4 * 1024 * 1024,
      timeout: 30_000,
    }))
  } catch {
    // Not a repository, or no config: the command that follows says so in its own words.
    return []
  }
  const found = new Set()
  for (const entry of String(stdout ?? '').split('\0')) {
    if (!entry) continue
    const cut = entry.indexOf('\n')
    const rawKey = cut === -1 ? entry : entry.slice(0, cut)
    const value = cut === -1 ? '' : entry.slice(cut + 1)
    // Section and variable names are case-insensitive; a subsection keeps its case.
    const key = rawKey.toLowerCase()
    if (!UNSAFE_SETTING.test(key)) continue
    if (Object.hasOwn(STANDARD_LFS, key) && STANDARD_LFS[key] === value) continue
    found.add(key)
  }
  return [...found].sort()
}

const refusedSettings = (keys) =>
  `Refused: this repository's own git settings would run a command or redirect git (${keys.join(', ')}). ` +
  'Remove them from its .git/config on the computer, then ask again. Nothing was run.'

/** Throws unless the repository's own git settings are safe for the desk to work with. */
async function assertSafeSettings(cwd, run) {
  const keys = await unsafeGitSettings({ cwd, run })
  if (keys.length > 0) throw new Error(refusedSettings(keys))
}

/**
 * Every git call goes through here: a fixed program, an argument array, the folder as `cwd`.
 * The environment is the one sessions get — desk secrets blanked and repository hooks off —
 * because a hook in an in-place project is a file a session may have written. Messages are in
 * plain English so the parsing below does not depend on the machine's language, and git never
 * waits for a password prompt nobody can answer.
 */
function gitIn(cwd, run) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new Error('ticket-desk: git needs an absolute folder')
  }
  const options = () => ({
    cwd,
    env: {
      ...withoutSecrets(process.env),
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
  })
  const git = async (args) => {
    const { stdout } = await run('git', args, options())
    return String(stdout ?? '')
  }
  /** For commands whose failure is an answer (no upstream, no such branch), not an error. */
  git.attempt = async (args) => {
    try {
      const { stdout, stderr } = await run('git', args, options())
      return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
    } catch (error) {
      return {
        ok: false,
        stdout: String(error?.stdout ?? ''),
        stderr: String(error?.stderr ?? error?.message ?? ''),
      }
    }
  }
  git.line = async (args) => {
    const result = await git.attempt(args)
    const value = result.stdout.trim()
    return result.ok && value ? value : null
  }
  return git
}

const firstLine = (text) =>
  String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) ?? ''

const lines = (text) => String(text ?? '').split('\n').filter((line) => line.trim() !== '')

/** `git status --porcelain -z` as a list of paths; a rename's second path is its old name. */
function porcelainPaths(output) {
  const parts = String(output ?? '').split('\0')
  const files = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (entry.length < 4) continue
    files.push(entry.slice(3))
    if (entry[0] === 'R' || entry[0] === 'C') i++
  }
  return files
}

async function upstreamOf(git, branch) {
  const out = await git.attempt(['for-each-ref', '--format=%(refname)%00%(upstream)', `refs/heads/${branch}`])
  if (!out.ok) return null
  for (const line of lines(out.stdout)) {
    const [ref, upstream] = line.split('\0')
    if (ref === `refs/heads/${branch}`) return upstream || null
  }
  return null
}

/* ------------------------------------------------------------------ read-only commands */

async function readStatus(git) {
  const output = await git(['status', '--short', '--branch'])
  const [head = '', ...changed] = lines(output)
  const files = changed.length === 0 ? 'no changes' : `${plural(changed.length, 'changed file')}`
  let where
  const match = head.match(/^## (.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/)
  if (/^## HEAD \(no branch\)/.test(head)) {
    where = 'HEAD is detached (not on a branch)'
  } else if (/^## No commits yet on /.test(head)) {
    where = `On ${inline(head.replace(/^## No commits yet on /, ''))}, no commits yet`
  } else if (match) {
    const [, branch, upstream, state = ''] = match
    if (!upstream) {
      where = `On ${inline(branch)}, no upstream branch`
    } else if (state === 'gone') {
      where = `On ${inline(branch)}, its upstream ${inline(upstream)} no longer exists`
    } else {
      const ahead = Number(state.match(/ahead (\d+)/)?.[1] ?? 0)
      const behind = Number(state.match(/behind (\d+)/)?.[1] ?? 0)
      const position =
        ahead === 0 && behind === 0
          ? 'up to date with'
          : [ahead ? `${ahead} ahead` : '', behind ? `${behind} behind` : ''].filter(Boolean).join(' and ')
      where = `On ${inline(branch)}, ${position}${ahead || behind ? ' of' : ''} ${inline(upstream)} (as of the last fetch)`
    }
  } else {
    where = 'Status'
  }
  return slackText(`${where}, ${files}.`, output)
}

async function readLog(git) {
  const branch = await git.line(['branch', '--show-current'])
  const result = await git.attempt(['log', '--no-color', `-n${LOG_LINES}`, '--format=%h  %ar  %s'])
  if (!result.ok) {
    if (/does not have any commits/.test(result.stderr)) return slackText('No commits yet.', '')
    throw new Error(`ticket-desk: git log failed: ${firstLine(result.stderr)}`)
  }
  const count = lines(result.stdout).length
  const on = branch ? `on ${inline(branch)}` : 'on the detached HEAD'
  return slackText(`The last ${plural(count, 'commit')} ${on}:`, result.stdout)
}

async function readDiff(git) {
  if (!(await git.line(['rev-parse', '--verify', '--quiet', 'HEAD']))) {
    return slackText('No commits yet, so there is nothing to compare against.', '')
  }
  // Against HEAD, so staged and unstaged work both count as uncommitted. External diff and
  // textconv programs are configured by the repository, so neither is run here.
  const base = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', 'HEAD']
  const stat = await git([...base.slice(0, -1), '--stat', 'HEAD'])
  const status = await git(['status', '--porcelain', '-z', '--untracked-files=normal'])
  const untracked = status.split('\0').filter((entry) => entry.startsWith('?? ')).length
  // git diff never shows files git does not track, so the summary says they exist.
  const untrackedNote = untracked ? ` (${plural(untracked, 'untracked file')} not shown)` : ''
  if (stat.trim() === '') {
    return slackText(`No uncommitted changes to tracked files${untrackedNote}.`, '')
  }
  const changes = await git(base)
  const totals = lines(stat).at(-1)?.trim() ?? ''
  return slackText(`Uncommitted work: ${inline(totals)}${untrackedNote}.`, `${stat}\n${changes}`)
}

async function readBranches(git) {
  const output = await git([
    'branch',
    '--no-color',
    '--sort=-committerdate',
    '--format=%(if)%(HEAD)%(then)*%(else) %(end) %(refname:short)  %(committerdate:relative)',
  ])
  const all = lines(output)
  const current = all.find((line) => line.startsWith('* '))
  const on = current ? `current: ${inline(current.slice(2).replace(/\s{2}.*$/, ''))}` : 'no current branch'
  return slackText(`${all.length} local ${all.length === 1 ? 'branch' : 'branches'}; ${on}.`, output)
}

export async function readGit({ verb, cwd, run }) {
  await assertSafeSettings(cwd, run)
  if (!READ_VERBS.has(verb)) throw new Error(`ticket-desk: unknown git command ${JSON.stringify(verb)}`)
  const git = gitIn(cwd, run)
  if (verb === 'status') return { text: await readStatus(git) }
  if (verb === 'log') return { text: await readLog(git) }
  if (verb === 'diff') return { text: await readDiff(git) }
  return { text: await readBranches(git) }
}

/* ------------------------------------------------------------------ pull */

export async function describePull({ cwd, run }) {
  const git = gitIn(cwd, run)
  await assertSafeSettings(cwd, run)
  const fetched = await git.attempt(['fetch', '--quiet', 'origin'])
  const branch = await git.line(['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const sha = await git.line(['rev-parse', '--verify', '--quiet', 'HEAD'])
  const dirtyFiles = porcelainPaths(await git(['status', '--porcelain', '-z', '--untracked-files=normal']))
  const details = {
    branch,
    upstream: null,
    behind: 0,
    ahead: 0,
    dirtyFiles,
    incoming: [],
    canPull: false,
    reason: '',
    sha,
    upstreamSha: null,
  }
  if (!branch) {
    details.reason = 'HEAD is detached (not on a branch), so there is nothing to pull into.'
    return details
  }
  details.upstream = await git.line(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (!details.upstream) {
    details.reason = `${branch} has no upstream branch to pull from.`
    return details
  }
  if (!fetched.ok) {
    details.reason = `Could not fetch from origin: ${firstLine(redactCredentials(fetched.stderr)) || 'git failed'}.`
    return details
  }
  // The exact commit the card is about. Confirming pulls to this commit and no further.
  details.upstreamSha = await git.line(['rev-parse', '--verify', '--quiet', '@{upstream}^{commit}'])
  const counts = (await git(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])).trim().split(/\s+/)
  details.ahead = Number(counts[0] ?? 0)
  details.behind = Number(counts[1] ?? 0)
  details.incoming = lines(
    await git(['log', '--no-color', `-n${INCOMING_MAX}`, '--format=%h %s', 'HEAD..@{upstream}'])
  )
  if (details.ahead > 0 && details.behind > 0) {
    details.reason =
      `${branch} and ${details.upstream} have diverged (${plural(details.ahead, 'local commit')}, ` +
      `${plural(details.behind, 'incoming commit')}). A fast-forward pull is not possible.`
  } else if (details.behind === 0) {
    details.reason = `${branch} is already up to date with ${details.upstream}.`
  } else {
    details.canPull = true
  }
  return details
}

export async function executePull({ cwd, expectedSha, expectedUpstream, branch, run }) {
  if (!isValidSha(expectedSha) || !isValidSha(expectedUpstream) || !isSafeBranch(branch)) {
    return { ok: false, text: 'Refused: the card did not say exactly what to pull. Nothing was pulled.' }
  }
  const unsafe = await unsafeGitSettings({ cwd, run })
  if (unsafe.length > 0) return { ok: false, text: refusedSettings(unsafe) }
  const git = gitIn(cwd, run)
  const head = await git.line(['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (head !== expectedSha) {
    return {
      ok: false,
      text: `Refused: the checkout moved from ${short(expectedSha)} to ${short(head) || 'nothing'} since the card was made. Nothing was pulled.`,
    }
  }
  const current = await git.line(['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (current !== branch) {
    return { ok: false, text: `Refused: the checkout is on ${current || 'no branch'} now, not ${branch} as it was when the card was made. Nothing was pulled.` }
  }
  // Looked at again, because the card listed particular commits and more may have arrived.
  const fetched = await git.attempt(['fetch', '--quiet', 'origin'])
  if (!fetched.ok) {
    return { ok: false, text: slackText(':x: Could not reach origin. Nothing was pulled.', redactCredentials(fetched.stderr)) }
  }
  const upstream = await git.line(['rev-parse', '--verify', '--quiet', '@{upstream}^{commit}'])
  if (upstream !== expectedUpstream) {
    return {
      ok: false,
      text: `Refused: ${branch}'s upstream moved from ${short(expectedUpstream)} to ${short(upstream) || 'nothing'} since the card was made, so there are commits the card did not show. Nothing was pulled. Ask again to see them.`,
    }
  }
  // To the commit that was shown, by its id, and only if that is a plain fast-forward.
  const result = await git.attempt(['merge', '--ff-only', '--no-edit', expectedUpstream])
  const output = [result.stdout, result.stderr].filter((part) => part.trim()).join('\n')
  const after = await git.line(['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (!result.ok) {
    const state = after === head ? 'The checkout was not changed.' : `The checkout is now at ${short(after)}.`
    return { ok: false, text: slackText(`:x: Git refused the pull. ${state}`, output) }
  }
  return { ok: true, text: slackText(`Pulled: ${short(head)} -> ${short(after)}, fast-forward only.`, output) }
}

/** A short fingerprint of where a push goes, so the button can prove the address has not changed. */
function remoteFingerprint(url) {
  return crypto.createHash('sha256').update(String(url)).digest('hex').slice(0, 16)
}

function withoutCredentials(url) {
  return String(url).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1')
}

export async function describePush({ cwd, branch, baseBranch, run }) {
  const git = gitIn(cwd, run)
  await assertSafeSettings(cwd, run)
  // The push URL, since that is where a push goes when it differs from the fetch URL.
  const url = await git.line(['remote', 'get-url', '--push', 'origin'])
  const named = branch !== undefined && branch !== null && branch !== ''
  const details = {
    branch: named ? branch : null,
    sha: null,
    remoteUrl: url ? withoutCredentials(url) : null,
    remoteId: url ? remoteFingerprint(url) : null,
    hasUpstream: false,
    ahead: 0,
    commits: [],
    isBase: false,
    canPush: false,
    reason: '',
  }
  if (!url) {
    details.reason = 'This checkout has no remote called origin.'
    return details
  }
  if (named && !isSafeBranch(branch)) {
    details.reason = 'Refused: that is not a safe branch name.'
    return details
  }
  const name = named ? branch : await git.line(['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (!name) {
    details.reason = 'HEAD is detached (not on a branch), so there is no branch to push.'
    return details
  }
  if (!isSafeBranch(name)) {
    details.branch = name
    details.reason = 'Refused: the current branch does not have a safe name.'
    return details
  }
  details.branch = name
  details.isBase = name === baseBranch
  details.sha = await git.line(['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`])
  if (!isValidSha(details.sha)) {
    details.sha = null
    details.reason = `There is no local branch called ${name}.`
    return details
  }
  details.hasUpstream = (await upstreamOf(git, name)) !== null
  const exists = async (ref) => (await git.line(['rev-parse', '--verify', '--quiet', ref])) !== null
  let since = null
  let against = ''
  if (await exists(`refs/remotes/origin/${name}`)) {
    since = `refs/remotes/origin/${name}`
    against = `origin/${name}`
  } else if (isSafeBranch(baseBranch) && (await exists(`refs/remotes/origin/${baseBranch}`))) {
    since = `refs/remotes/origin/${baseBranch}`
    against = `origin/${baseBranch}`
  }
  const range = since ? [`${since}..${details.sha}`] : [details.sha]
  details.ahead = Number((await git(['rev-list', '--count', ...range])).trim())
  details.commits = lines(await git(['log', '--no-color', `-n${OUTGOING_MAX}`, '--format=%h %s', ...range]))
  if (details.ahead === 0) {
    details.reason = `Nothing to push: every commit on ${name} is already on ${against || 'origin'}.`
    return details
  }
  details.canPush = true
  return details
}

export async function executePush({ cwd, branch, expectedSha, expectedRemote, run }) {
  if (!isSafeBranch(branch)) {
    return { ok: false, text: 'Refused: that is not a safe branch name. Nothing was pushed.' }
  }
  if (!isValidSha(expectedSha)) {
    return { ok: false, text: 'Refused: the card did not carry a full commit id. Nothing was pushed.' }
  }
  if (typeof expectedRemote !== 'string' || !/^[0-9a-f]{16}$/.test(expectedRemote)) {
    return { ok: false, text: 'Refused: the card did not say where the push was going. Nothing was pushed.' }
  }
  const unsafe = await unsafeGitSettings({ cwd, run })
  if (unsafe.length > 0) return { ok: false, text: refusedSettings(unsafe) }
  const git = gitIn(cwd, run)
  const url = await git.line(['remote', 'get-url', '--push', 'origin'])
  if (!url || remoteFingerprint(url) !== expectedRemote) {
    return { ok: false, text: 'Refused: the address origin pushes to has changed since the card was made. Nothing was pushed. Ask again to see where it would go now.' }
  }
  const tip = await git.line(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
  if (tip !== expectedSha) {
    return {
      ok: false,
      text: `Refused: ${branch} moved from ${short(expectedSha)} to ${short(tip) || 'nothing'} since the card was made. Nothing was pushed.`,
    }
  }
  const hasUpstream = (await upstreamOf(git, branch)) !== null
  // One named branch to origin and nothing else (invariant 11). The two "no" options hold that
  // against a repository configured to send tags or submodules along with every push.
  const args = [
    'push',
    '--no-follow-tags',
    '--recurse-submodules=no',
    ...(hasUpstream ? [] : ['-u']),
    'origin',
    branch,
  ]
  const result = await git.attempt(args)
  const output = [result.stdout, result.stderr].filter((part) => part.trim()).join('\n')
  if (!result.ok) {
    return { ok: false, text: slackText(`:x: The push of ${branch} was refused. Nothing was forced.`, output) }
  }
  return { ok: true, text: slackText(`Pushed ${branch} to origin at ${short(expectedSha)}.`, output) }
}

/* ------------------------------------------------------------------ button values */

/* ------------------------------------------------------------------- merging */

const MERGE_MAX = 30

/**
 * What merging a session's branch into the base branch would do, in the project's own
 * checkout. Nothing is changed. canMerge is false, with a plain reason, when the checkout is
 * not on the base branch, holds uncommitted changes to tracked files, the branch does not
 * exist, or it has nothing the base branch lacks.
 */
export async function describeMerge({ cwd, branch, baseBranch, run }) {
  const git = gitIn(cwd, run)
  await assertSafeSettings(cwd, run)
  const details = {
    branch,
    base: baseBranch,
    branchSha: null,
    baseSha: null,
    commits: [],
    diffStat: '',
    fastForward: false,
    canMerge: false,
    reason: '',
  }
  if (!isSafeBranch(branch) || !isSafeBranch(baseBranch)) {
    details.reason = 'that is not a safe branch name'
    return details
  }
  const current = await git.line(['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (current !== baseBranch) {
    details.reason = `the project's folder is on ${current || 'no branch'}, not ${baseBranch}`
    return details
  }
  details.baseSha = await git.line(['rev-parse', '--verify', '--quiet', 'HEAD'])
  details.branchSha = await git.line(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
  if (!isValidSha(details.branchSha) || !isValidSha(details.baseSha)) {
    details.reason = `there is no local branch called ${branch}`
    return details
  }
  const dirty = porcelainPaths(await git(['status', '--porcelain', '-z', '--untracked-files=no']))
  if (dirty.length > 0) {
    details.reason = `the project's folder holds uncommitted changes (${dirty.slice(0, 3).join(', ')}${dirty.length > 3 ? ', …' : ''})`
    return details
  }
  const range = `${details.baseSha}..${details.branchSha}`
  details.commits = lines(await git(['log', '--no-color', `-n${MERGE_MAX}`, '--format=%h %s', range]))
  if (details.commits.length === 0) {
    details.reason = `there is nothing to merge: ${baseBranch} already has everything on ${branch}`
    return details
  }
  details.diffStat = (await git(['diff', '--no-color', '--no-ext-diff', '--shortstat', `${details.baseSha}...${details.branchSha}`])).trim()
  const mergeBase = await git.line(['merge-base', details.baseSha, details.branchSha])
  details.fastForward = mergeBase === details.baseSha
  details.canMerge = true
  return details
}

/**
 * Merges that branch, at the commit the card showed, into the base branch at the commit the
 * card showed. A fast-forward when possible, otherwise a merge commit. If the two sides
 * conflict the merge is abandoned and the folder is left exactly as it was. Nothing is pushed.
 */
export async function executeMerge({ cwd, branch, baseBranch, expectedBranchSha, expectedBaseSha, run }) {
  if (!isSafeBranch(branch) || !isSafeBranch(baseBranch) || !isValidSha(expectedBranchSha) || !isValidSha(expectedBaseSha)) {
    return { ok: false, text: 'Refused: the card did not say exactly what to merge. Nothing was merged.' }
  }
  const unsafe = await unsafeGitSettings({ cwd, run })
  if (unsafe.length > 0) return { ok: false, text: refusedSettings(unsafe) }
  const now = await describeMerge({ cwd, branch, baseBranch, run })
  if (!now.canMerge) return { ok: false, text: `Refused: ${now.reason}. Nothing was merged.` }
  if (now.branchSha !== expectedBranchSha || now.baseSha !== expectedBaseSha) {
    return { ok: false, text: `Refused: ${now.branchSha !== expectedBranchSha ? branch : baseBranch} has moved since the card was made. Nothing was merged. Say \`wrap\` again to see it as it is now.` }
  }
  const git = gitIn(cwd, run)
  const result = await git.attempt(['merge', '--no-edit', '-m', `Merge ${branch}`, expectedBranchSha])
  const output = [result.stdout, result.stderr].filter((part) => part.trim()).join('\n')
  if (!result.ok) {
    // Abandoned in full: a half-merged folder is worse than an unmerged one.
    await git.attempt(['merge', '--abort'])
    const head = await git.line(['rev-parse', '--verify', '--quiet', 'HEAD'])
    const restored = head === expectedBaseSha ? `${baseBranch} is exactly as it was.` : `Check the folder: ${baseBranch} is at ${short(head)}.`
    return { ok: false, text: slackText(`:x: The merge hit a conflict and was abandoned. ${restored} Merge it by hand at the PC, or carry on in this thread.`, output) }
  }
  const head = await git.line(['rev-parse', '--verify', '--quiet', 'HEAD'])
  return {
    ok: true,
    summary: `Merged ${branch} into ${baseBranch} (${now.fastForward ? 'fast-forward' : 'merge commit'}), now at ${short(head)}.`,
    text: slackText(`Merged ${branch} into ${baseBranch}: ${short(expectedBaseSha)} -> ${short(head)}. Nothing was pushed.`, output),
  }
}

function validAction(action) {
  return (
    action !== null &&
    typeof action === 'object' &&
    ACTION_KINDS.has(action.kind) &&
    typeof action.projectId === 'string' &&
    PROJECT_ID.test(action.projectId) &&
    isSafeBranch(action.branch) &&
    isValidSha(action.sha) &&
    (action.upstream === undefined || isValidSha(action.upstream)) &&
    (action.remote === undefined || (typeof action.remote === 'string' && /^[0-9a-f]{16}$/.test(action.remote))) &&
    (action.threadTs === undefined || (typeof action.threadTs === 'string' && THREAD_TS.test(action.threadTs)))
  )
}

export function encodeGitAction({ kind, projectId, branch, sha, threadTs, upstream, remote } = {}) {
  // An absent thread, upstream or remote may arrive as null; it is left out rather than refused.
  const thread = threadTs ?? undefined
  const up = upstream ?? undefined
  const to = remote ?? undefined
  const action = {
    kind,
    projectId,
    branch,
    sha,
    ...(up === undefined ? {} : { upstream: up }),
    ...(to === undefined ? {} : { remote: to }),
    ...(thread === undefined ? {} : { threadTs: thread }),
  }
  if (!validAction(action)) throw new Error('ticket-desk: refusing to encode an invalid git action')
  return JSON.stringify({
    k: kind,
    p: projectId,
    b: branch,
    s: sha,
    ...(up === undefined ? {} : { u: up }),
    ...(to === undefined ? {} : { r: to }),
    ...(thread === undefined ? {} : { t: thread }),
  })
}

export function decodeGitAction(value) {
  if (typeof value !== 'string' || value.length > ACTION_VALUE_MAX) return null
  let raw
  try {
    raw = JSON.parse(value)
  } catch {
    return null
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const keys = Object.keys(raw)
  if (keys.some((key) => !['k', 'p', 'b', 's', 't', 'u', 'r'].includes(key))) return null
  const action = { kind: raw.k, projectId: raw.p, branch: raw.b, sha: raw.s }
  if ('u' in raw) action.upstream = raw.u
  if ('r' in raw) action.remote = raw.r
  if ('t' in raw) action.threadTs = raw.t
  return validAction(action) ? action : null
}

/* ------------------------------------------------------------------ confirm card */

const section = (text) => ({ type: 'section', text: { type: 'mrkdwn', text } })
const context = (text) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] })

/** The commits as a fenced list inside one section, later ones collapsed to a count. */
function commitSection(heading, commits, total) {
  const subjects = commits.map((line) => String(line ?? '').slice(0, SUBJECT_MAX))
  const extra = Math.max(total - subjects.length, 0)
  const after = extra > 0 ? `\n…and ${extra} more not listed.` : ''
  return section(codeBlock(subjects.join('\n'), { before: `${heading}\n`, after, max: SECTION_MAX }))
}

export function buildGitConfirmCard({ kind, project, details = {}, value }) {
  if (!ACTION_KINDS.has(kind)) throw new Error(`ticket-desk: unknown git action ${JSON.stringify(kind)}`)
  const projectName = inline(project?.name ?? project?.id ?? 'this project')
  const folder = inline(details.cwd ?? project?.repoDir ?? '')
  const branch = inline(details.branch ?? '')
  const blocks = []
  let fallback
  let canRun
  let confirmLabel
  let dialog = null

  if (kind === 'pull') {
    canRun = details.canPull === true
    const count = Number(details.behind ?? 0)
    const upstream = inline(details.upstream ?? '')
    fallback = `Confirm pull of ${details.branch ?? ''} for ${project?.name ?? project?.id ?? ''}`
    blocks.push(
      section(
        `*Pull into ${projectName}*\n` +
          `Folder: \`${folder}\`\n` +
          `Branch: \`${branch}\`, from \`${upstream}\`${details.sha ? ` (now at \`${short(details.sha)}\`)` : ''}`
      )
    )
    if (canRun) {
      blocks.push(commitSection(`This brings in ${plural(count, 'commit')}:`, details.incoming ?? [], count))
      const dirty = Array.isArray(details.dirtyFiles) ? details.dirtyFiles.length : 0
      if (dirty > 0) {
        blocks.push(
          context(
            `${plural(dirty, 'uncommitted file')} stay as they are. Git refuses the pull if an incoming ` +
              'commit would overwrite one.'
          )
        )
      }
      blocks.push(context('Pressing *Pull* runs `git pull --ff-only`. Nothing is merged or rebased.'))
    }
    confirmLabel = 'Pull'
  } else {
    canRun = details.canPush === true
    const count = Number(details.ahead ?? 0)
    const remote = inline(details.remoteUrl ?? '')
    fallback = `Confirm push of ${details.branch ?? ''} for ${project?.name ?? project?.id ?? ''}`
    blocks.push(
      section(
        `*Push from ${projectName}*\n` +
          `Folder: \`${folder}\`\n` +
          `Branch: \`${branch}\`${details.sha ? ` at \`${short(details.sha)}\`` : ''}\n` +
          `Remote: \`origin\` (${remote ? `\`${remote}\`` : 'none'})`
      )
    )
    if (canRun) {
      const where = details.hasUpstream
        ? `origin/${branch}`
        : `a new branch \`${branch}\` on origin, and set it as the upstream`
      blocks.push(commitSection(`This sends ${plural(count, 'commit')} to ${where}:`, details.commits ?? [], count))
      if (details.isBase) {
        blocks.push(
          section(
            `:warning: *\`${branch}\` is the base branch.* These commits go straight onto it on origin, ` +
              'with no pull request and no review.'
          )
        )
        dialog = {
          title: { type: 'plain_text', text: 'Push to the base branch?' },
          text: {
            type: 'plain_text',
            text: `This pushes ${plural(count, 'commit')} straight onto ${String(details.branch).slice(0, 120)} on origin.`.slice(0, 300),
          },
          confirm: { type: 'plain_text', text: 'Push to base branch' },
          deny: { type: 'plain_text', text: 'Cancel' },
        }
      }
      blocks.push(
        context(`Pressing *Push* runs \`git push ${details.hasUpstream ? '' : '-u '}origin ${branch}\`. Nothing is forced.`)
      )
    }
    confirmLabel = 'Push'
  }

  if (!canRun) {
    blocks.push(section(`:no_entry: ${inline(details.reason || 'This cannot run right now.')}`))
    blocks.push({
      type: 'actions',
      elements: [{ type: 'button', action_id: 'git_cancel', value, text: { type: 'plain_text', text: 'Dismiss' } }],
    })
    return { text: escapeSlack(fallback), blocks }
  }

  blocks.push({
    type: 'actions',
    elements: [
      {
        type: 'button',
        style: dialog ? 'danger' : 'primary',
        action_id: 'git_confirm',
        value,
        text: { type: 'plain_text', text: confirmLabel },
        ...(dialog ? { confirm: dialog } : {}),
      },
      { type: 'button', action_id: 'git_cancel', value, text: { type: 'plain_text', text: 'Cancel' } },
    ],
  })
  return { text: escapeSlack(fallback), blocks }
}
