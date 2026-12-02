/**
 * The three questions daemon.mjs has to answer about a thread before it may act on it:
 * which project the thread belongs to, whether an in-place project is already taken, and how
 * much of a turn's report to keep.
 *
 * It lives here rather than in the daemon because each answer decides where work runs, or
 * whether it runs at all, and that deserves its own tests.
 */

/** How much of a turn's answer is kept on the session, for the record and the ticket comment. */
export const REPORT_KEPT = 4000

/**
 * Which project a thread belongs to. A session says so itself once this daemon has stored it.
 *
 * A session stored before projects existed does not say, and then its own identifier is asked
 * first — `WS-7` belongs to whichever project claims the team key `WS`, whatever channel the
 * thread is being read from now. That matters because a desk can gain a `projects.json` and
 * keep its old state folder, and closing such a thread from another project's channel would
 * otherwise release a worktree and list commits against the wrong repository. Only when the
 * identifier settles nothing — a `SLACK-3` from that era, which names no team — does the
 * channel the request came from decide.
 *
 * Nothing is guessed: an unknown project id is an answer of `null`, not the first on the list.
 */
export function resolveProject(registry, { session = null, projectId = '', identifier = '' } = {}) {
  if (!registry) return null
  const own = String(session?.projectId ?? '').trim()
  if (own) return registry.byId(own)
  const name = String(session?.identifier ?? '').trim() || String(identifier ?? '').trim()
  const byName = name ? registry.forIdentifier(name) : null
  if (byName) return byName
  const named = String(projectId ?? '').trim()
  return named ? registry.byId(named) : null
}

/**
 * Who is holding an in-place project, when it is not this thread. Such a project works in the
 * person's own checkout, so a second session would commit on top of the first one's work.
 *
 * `pending` names threads that have claimed the project in this process but whose session is
 * not recorded as started yet, so two requests in the same second cannot both take it.
 */
export function inPlaceConflict(store, project, threadTs, pending = []) {
  if (project?.mode !== 'in-place') return null
  const stored = store?.inPlaceHolder?.(project.id) ?? null
  const holder =
    (stored && stored !== threadTs ? stored : null) ??
    (Array.isArray(pending) ? pending.find((ts) => ts && ts !== threadTs) : undefined) ??
    null
  if (!holder) return null
  return {
    threadTs: holder,
    identifier: String(store?.get?.(holder)?.identifier ?? '').trim() || 'another session',
  }
}

/** A turn's answer, cut to what is worth keeping. Never undefined: an empty report is ''. */
export function cutReport(text, max = REPORT_KEPT) {
  return String(text ?? '').slice(0, max)
}

/**
 * Which attempt a session is on, for the workspace a `reopen` has to prepare. The first attempt
 * is 1 whether it says so or not.
 *
 * It has to be asked. After QA has sent a task back once, the session's folder and branch are
 * the second attempt's — `PROJ-12-attempt-2` on `ticket/proj-12-attempt-2` — and preparing the
 * first attempt's instead would put a copy of the branch QA rejected back on disk and register
 * a stray worktree in the owner's repository.
 */
export function reopenAttempt(session) {
  return Number(session?.attempt) || 1
}

/**
 * The session a reopened thread carries on with: the one on file, no longer closed, standing
 * where the workspace that has just been prepared for it really is.
 *
 * The folder and the branch come from the plan rather than from the stored session, because the
 * close that preceded this gave the old workspace back. A stored folder that no longer exists is
 * not a stale label: the next turn is started in it, and a session cannot run in a folder that
 * is not there. An in-place project's plan names the owner's own checkout and the branch it is
 * on now, which is the same answer as before and for the same reason — its earlier commits were
 * reported when it closed, and anything committed since is not its work.
 */
export function reopenedSession(session, plan) {
  const { closed, closedAt, ...rest } = session ?? {}
  if (plan?.dir) rest.dir = String(plan.dir)
  if (plan?.branch) rest.branch = String(plan.branch)
  if (plan?.startSha) rest.startSha = String(plan.startSha)
  return rest
}
