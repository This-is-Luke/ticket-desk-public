/**
 * Cloud access for one project's sessions: the environment they are given, the identity behind
 * the profile they are given, and whether that identity is usable right now.
 *
 * Everything here is about one idea. A session's permission list can refuse commands, but it is
 * matched against a Bash tool call and nothing else: it cannot tell a read of an S3 bucket from
 * a write to one, and it never sees a child process. So the real boundary for a project that is
 * meant to look and not touch is the AWS role its profile assumes. This file is how the desk
 * finds out which role that is, and `doctor` is where the owner is told. The deny list in
 * lib/profile.mjs is defence in depth behind it, not instead of it.
 *
 * Nothing here spawns a shell. The profile name is passed as its own argument to `aws`, and the
 * registry has already held it to a strict pattern, so the two protections are independent.
 */

/**
 * Every environment variable a set of AWS credentials, or a choice of which credentials to use,
 * travels under. The desk itself may well have some of these — the owner runs it from their own
 * shell — and a session must never inherit them: a session that quietly had the owner's own
 * admin credentials would make every other protection here decorative.
 *
 * The region names are on the list for a different reason. They are not credentials, but a
 * region the project did not choose would make a read in the wrong place look like an empty
 * answer, which reads as a fact and is not one.
 */
export const AWS_ENV_KEYS = Object.freeze([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_SECURITY_TOKEN',
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  // A key pair is one source of credentials among several, and the others are just as usable by
  // anything a session starts. A container credential endpoint hands an identity to whoever
  // asks it; a web identity token file is exchanged for one; and the two file names point the
  // CLI and every SDK at a credentials file of the owner's choosing, which is how a session
  // would end up working as the owner while believing it was the project's read-only profile.
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_ROLE_ARN',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
])

/**
 * What a project's cloud access adds to its sessions' environment: the profile to use, and the
 * region when the project named one. Nothing for a project that has no cloud access, which is
 * how a session that was never given any ends up with no profile at all rather than the desk's.
 */
export function awsEnv(project) {
  const aws = project?.aws
  if (!aws?.profile) return {}
  const env = { AWS_PROFILE: String(aws.profile) }
  if (aws.region) env.AWS_REGION = String(aws.region)
  return env
}

/**
 * The role name out of an AWS identity arn. For an assumed role the arn is
 * `arn:aws:sts::<account>:assumed-role/<role>/<session>`, so the role is the part after the
 * resource type; for an IAM user there is only the one part. Anything else gives the last
 * segment, which is the most useful thing to print either way.
 */
export function roleFromArn(arn) {
  const text = String(arn ?? '').trim()
  if (text === '') return ''
  const resource = text.split(':').slice(5).join(':')
  const parts = resource.split('/').filter(Boolean)
  if (parts.length <= 1) return parts[0] ?? ''
  return parts[1]
}

/**
 * Does this role name say "read-only"? A guess, and deliberately a conservative one: a project
 * configured as read-only whose role does not say so is reported as a failure, because the
 * alternative is a session told it may read anything, holding credentials that can write.
 *
 * Names people really use: `…-ro`, `ReadOnly`, `read-only`, `ViewOnlyAccess`, `SecurityAudit`.
 */
export function looksReadOnly(role) {
  return /read-?only|-ro\b|-ro$|view-?only|security-?audit/i.test(String(role ?? ''))
}

/** The one command that gets a stale login working again, in the words that are typed. */
export function loginHint(profile) {
  return `run: aws sso login --profile ${profile}`
}

/**
 * An environment with every AWS credential and profile choice taken out: what a session is
 * given, and what the desk asks its own questions in.
 *
 * It matters that the question is asked in this environment. The AWS CLI reads credentials from
 * the environment ahead of a profile's own, so a check run with the desk's credentials in place
 * could answer "logged in, and you are the owner" while the session — which has them stripped —
 * would be a different identity or none at all. Same environment, same answer.
 */
export function withoutAwsCredentials(env = process.env) {
  const copy = { ...env }
  for (const key of AWS_ENV_KEYS) delete copy[key]
  return copy
}

/** The identity in an `aws sts get-caller-identity --output json` answer, or null. */
export function parseIdentity(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? ''))
    const arn = String(parsed?.Arn ?? '').trim()
    if (!arn) return null
    return { arn, role: roleFromArn(arn), account: String(parsed?.Account ?? '') }
  } catch {
    return null
  }
}

/** How long the desk waits for AWS before it decides the login is not usable. */
export const IDENTITY_TIMEOUT_MS = 10_000

/**
 * The arguments that ask a profile who it is. Built here so the pre-start check and `doctor`
 * ask exactly the same question, and so neither of them ever builds a command line as a string.
 */
export function identityArgs(profile) {
  return ['sts', 'get-caller-identity', '--profile', String(profile), '--output', 'json']
}

/**
 * Asks AWS who a profile is. `run` is a promisified `execFile`: it rejects on a non-zero exit,
 * as everything injected into this repo's modules does.
 *
 * A courtesy operation: it never throws. Anything other than a clear answer — a refusal, a
 * timeout, an aws command that is not installed, output that will not parse — is reported as
 * not logged in, because every one of those means the same thing for the work about to start.
 */
export async function awsIdentity({ profile, run, timeoutMs = IDENTITY_TIMEOUT_MS, env } = {}) {
  if (!profile || typeof run !== 'function') return { ok: false, reason: 'no profile to check' }
  try {
    const result = await run('aws', identityArgs(profile), {
      timeout: timeoutMs,
      env: withoutAwsCredentials(env ?? process.env),
    })
    const identity = parseIdentity(result?.stdout)
    if (!identity) return { ok: false, reason: 'AWS answered something this desk could not read' }
    return { ok: true, ...identity }
  } catch (error) {
    const said = String(error?.stderr || error?.message || '').trim().split('\n')[0]
    if (error?.code === 'ENOENT') return { ok: false, reason: 'the aws command is not installed, or not on the PATH' }
    return { ok: false, reason: said || 'AWS refused the profile' }
  }
}

/**
 * Is the cloud question due on this turn? It is due on the turn that will be a session's first,
 * and on no other.
 *
 * The question is about the turn, not about creating a session, because the two are not the
 * same thing. A fresh attempt after QA has failed a task is created and stored by
 * lib/qa-failed.mjs, and only then started: the turn that runs it finds a session already on
 * file. A gate on creation would never fire for that attempt, so the project that is meant to
 * refuse to start while its login is stale would start anyway and spend its turn discovering it
 * had no credentials — which is the misleading report `required: true` exists to prevent. The
 * same is true of a thread reopened before anything ever ran in it.
 *
 * A session that has already run is not asked again: the answer was given on its first turn and
 * the line that goes with it was said once, in the thread, which is where it belongs.
 */
export function cloudCheckDue(session) {
  return !session || session.started !== true
}

/**
 * Is this project's cloud access usable right now? Asked once, when Start is pressed.
 *
 * The fail-direction is the project's own choice and is written down in projects.json:
 *
 * - `required: true` is **fail-closed**. The project's work cannot be done without reading the
 *   cloud, so a session started without it would spend its turn finding that out and report
 *   something misleading. Better one line in the thread saying what to type.
 * - `required: false` is **fail-open**. Most of the work is in the repository, the cloud is
 *   occasionally useful, and refusing to start would be a worse answer than starting with one
 *   line saying what is not available.
 *
 * Never throws, and makes no call at all for a project with no cloud access.
 */
export async function cloudReadiness({ project, run, timeoutMs = IDENTITY_TIMEOUT_MS, env } = {}) {
  const aws = project?.aws
  if (!aws?.profile) return { needed: false, ok: true, refuse: false, message: '' }
  const identity = await awsIdentity({ profile: aws.profile, run, timeoutMs, env })
  if (identity.ok) return { needed: true, ok: true, refuse: false, message: '', role: identity.role }
  const hint = loginHint(aws.profile)
  if (aws.required === true) {
    return {
      needed: true,
      ok: false,
      refuse: true,
      message:
        `:no_entry: *${project.name ?? project.id}* needs its cloud access to work, and it is not available ` +
        `(${identity.reason}). On this computer, ${hint} — then press Start again.`,
    }
  }
  return {
    needed: true,
    ok: false,
    refuse: false,
    message: `:warning: Cloud access is not available for this run (${identity.reason}) — ${hint}`,
  }
}
