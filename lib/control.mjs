/**
 * The desk's own commands: inspect and move code, bring up a ticket, turn requirements into
 * tickets, start a project, and keep Linear and the owner's records in step.
 *
 * Everything here is reached only after the router has decided who is asking and where. This
 * file decides what the request means against the real state of the computer, says exactly
 * what will happen on a card, and does it only when the button on that card is pressed
 * (docs/design-control.md, invariants 9 to 14).
 *
 * Every outside effect is handed in, so the flows are tested without Slack, Linear, git or
 * Claude. `config` is the live object: `config.projects` is replaced when the registry is
 * read again, so it is always read at the moment of use and never captured.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import { buildTicketCard } from './card.mjs'
import { chunkForSlack, toSlackMrkdwn } from './format.mjs'
import {
  buildGitConfirmCard,
  decodeGitAction,
  describePull,
  describePush,
  encodeGitAction,
  executePull,
  executePush,
  readGit,
} from './gitops.mjs'
import { runHook } from './hooks.mjs'
import { buildNewProjectCard, executeNewProject, parseNewProject, planNewProject } from './new-project.mjs'
import {
  buildPlanningPrompt,
  buildProposalCard,
  createTickets,
  parseProposal,
  ticketDescription,
} from './planner.mjs'
import { fetchJiraTicket as realFetchJiraTicket, moveJiraIssue as realMoveJiraIssue } from './jira.mjs'
import { syncTicketStatus } from './status-sync.mjs'

const ANSWER_SHOWN = 400

export const DESK_HELP = [
  '*This is the desk’s control channel.* It manages projects; it never starts work.',
  '• `projects` — every project, its channel and what is running',
  '• `new project <name>` — creates the folder and git repository, the Linear project and the Slack channel, after you confirm. Add a GitHub link after the name to copy an existing repository instead.',
  '',
  '*In a project’s own channel:*',
  '• any message — starts work on it · `plan: <requirements>` — proposes tickets for you to approve',
  '• `git status` · `git log` · `git diff` · `branches` — answered at once',
  '• `pull` · `push` — asks you to confirm first · `card <TICKET>` — brings up that ticket’s card',
  '• `status` — is the computer on, and what is it running',
].join('\n')

/** Slack wraps a typed link as <https://…> or <https://…|label>. This gives back what was typed. */
export function unwrapSlackLinks(text) {
  return String(text ?? '').replace(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g, '$1')
}

/**
 * A ticket body as it may be written to Linear. The text was drafted by a session that read
 * material nobody vetted, and a Linear ticket is seen by everyone in the workspace. An embedded
 * image is fetched by every reader's browser the moment the ticket is opened, address and all,
 * so images are reduced to their plain address, which fetches nothing by itself.
 */
export function forLinear(markdown) {
  return String(markdown ?? '').replace(/!\[([^\]\n]*)\]\(([^)\s]*)[^)]*\)/g, (_, alt, url) => `[image removed: ${alt || 'no description'}] \`${url}\``)
}

/** Where a project's tickets live in Linear, or null when it has no Linear home. */
export function linearHome(project) {
  const intake = project?.intake ?? {}
  if (intake.kind === 'poll') return { teamKey: intake.teamKey, projectName: intake.linearProject }
  if (intake.kind === 'webhook' && intake.teamKeys?.length > 0) {
    return { teamKey: intake.teamKeys[0], projectName: null }
  }
  return null
}

/** Does a Linear ticket belong to this project? Decided from Linear's own answer, not its number. */
export function ticketBelongs(project, meta) {
  const intake = project?.intake ?? {}
  if (!meta) return false
  if (intake.kind === 'webhook') return intake.teamKeys.includes(meta.teamKey)
  if (intake.kind === 'poll') {
    return meta.teamKey === intake.teamKey && meta.projectName === intake.linearProject
  }
  return false
}

export function createControl({
  config,
  store,
  slack,
  post,
  run,
  linear,
  fetchTicket,
  // The Jira account, or null when Jira is not set up on this computer.
  jira = null,
  fetchJiraTicket = realFetchJiraTicket,
  moveJiraIssue = realMoveJiraIssue,
  runPlanning,
  saveFiles,
  attachDirOf,
  reloadProjects,
  addProject,
  linkDesk,
  isRunning = () => false,
  hookEnv = () => ({}),
  now = () => Date.now(),
  fsImpl = fs,
  log = console,
}) {
  /** Button values being acted on right now, so a double press does one thing. */
  const inFlight = new Set()
  /** Plan threads with a planning session running. */
  const planning = new Set()
  /** Plan thread -> the planning process running for it, so it can be stopped. */
  const planChildren = new Map()
  const stateCache = new Map()

  const projectBrief = (project) => ({ id: project.id, name: project.name, repoDir: project.repoDir })
  const say = (project, threadTs, text) => post(project.channelId, threadTs, text)

  /** Replaces a card's buttons with one line saying what became of it. */
  async function settle(channel, message, note) {
    const blocks = (message?.blocks ?? []).filter((block) => block.type !== 'actions')
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: note }] })
    await slack('chat.update', {
      channel,
      ts: message.ts,
      text: message.text ?? 'Ticket desk',
      blocks,
    }).catch((error) => log.error('ticket-desk: could not update a card:', error.message))
  }

  const postCard = (channel, threadTs, card) =>
    slack('chat.postMessage', {
      channel,
      thread_ts: threadTs,
      text: card.text,
      blocks: card.blocks,
      ...(card.metadata ? { metadata: card.metadata } : {}),
      unfurl_links: false,
    })

  /* ------------------------------------------------------------------ hooks */

  /** Runs one of the owner's own hooks. Never throws; a refusal or failure comes back as text. */
  async function hook(event, payload, { timeoutMs } = {}) {
    const dir = config.projects.desk?.hooksDir ?? null
    if (!dir) return { ran: false, ok: true, detail: 'no hooks folder configured' }
    // The hook must belong to the person this desk runs as; that is who `uid` names.
    const result = await runHook({ dir, event, payload: { event, ...payload }, env: hookEnv(), uid: process.getuid(), ...(timeoutMs ? { timeoutMs } : {}) })
    if (result.ran && !result.ok) log.error(`ticket-desk: hook ${event} failed:`, result.detail)
    return result
  }

  /** One line for Slack when a hook that exists did not succeed; empty otherwise. */
  const hookNote = (event, result) =>
    result.ran && !result.ok
      ? `:warning: Your \`${event}\` hook did not finish cleanly, so your own records may be missing this: ${toSlackMrkdwn(String(result.detail).slice(-200))}`
      : ''

  /* ------------------------------------------------------------ status sync */

  /** Moves the ticket in its tracker. Never throws; a miss is logged and the work is unaffected. */
  async function syncStatus(project, session, to) {
    const inJira = project?.intake?.kind === 'jira'
    const result = await syncTicketStatus({
      apiKey: config.linearApiKey,
      jira,
      project,
      session,
      to,
      deps: { findTeam: linear.findTeam, setIssueState: linear.setIssueState, moveIssue: moveJiraIssue, cache: stateCache },
    })
    // Only a move that was meant to happen and did not is worth a line in the log. A project
    // with no status set for this moment, or a desk with no key, was never going to move it.
    const jiraStatus = { started: 'startStatus', completed: 'closeStatus', unstarted: 'reopenStatus' }[to]
    const meant = inJira
      ? Boolean(jira) && Boolean(jiraStatus && project.intake[jiraStatus])
      : Boolean(config.linearApiKey)
    if (!result.ok && session?.issueId && project.syncStatus !== false && meant) {
      log.error(`ticket-desk: could not move ${session.identifier} in ${inJira ? 'Jira' : 'Linear'}:`, result.reason)
    }
    return result
  }

  /* ------------------------------------------------------------------- git */

  /** An in-place project's folder is in use while a session is open in it, running or idle. */
  const inPlaceBusy = (project) =>
    project.mode === 'in-place' && (isRunning(project.id) || store.inPlaceHolder(project.id) !== null)

  /**
   * The git commands in Slack act on one repository. A workspace project is several, each
   * reviewed and shipped on its own, so there is no single thing for them to act on.
   */
  const SEVERAL_REPOS = 'This project is several repositories, so the git commands here have no single one to act on. The session\'s report says which repositories it changed and on which branch; push each from its own folder.'

  async function gitRead(project, route) {
    if (project.mode === 'workspace') return void (await say(project, route.threadTs, SEVERAL_REPOS))
    try {
      const { text } = await readGit({ verb: route.verb, cwd: project.repoDir, run })
      await say(project, route.threadTs, text)
    } catch (error) {
      await say(project, route.threadTs, `:warning: git could not answer: ${toSlackMrkdwn(error.message.split('\n')[0])}`)
    }
  }

  async function gitAsk(project, route) {
    if (project.mode === 'workspace') return void (await say(project, route.threadTs, SEVERAL_REPOS))
    const cwd = project.repoDir
    let kind = route.verb
    let details
    let threadTs
    try {
      if (kind === 'pull') {
        if (inPlaceBusy(project)) {
          return void (await say(project, route.threadTs, ':no_entry: A session is open in that folder. Close its thread first, so its record shows only its own work, then pull.'))
        }
        details = await describePull({ cwd, run })
      } else {
        let branch
        if (route.inThread) {
          const session = store.get(route.threadTs)
          const foreign = session?.projectId && session.projectId !== project.id
          if (!session || foreign || session.kind === 'plan' || !session.branch) {
            return void (await say(project, route.threadTs, 'There is no session branch in this thread to push.'))
          }
          branch = session.branch
          threadTs = route.threadTs
        }
        details = await describePush({ cwd, branch, baseBranch: project.baseBranch, run })
      }
    } catch (error) {
      return void (await say(project, route.threadTs, `:warning: git could not answer: ${toSlackMrkdwn(error.message.split('\n')[0])}`))
    }
    const able = kind === 'pull' ? details.canPull : details.canPush
    let value = 'unavailable'
    try {
      // The button carries everything the card showed: the commit, and for a pull the commit
      // it would move to, for a push the address it would go to. Confirming re-checks each.
      if (able) {
        value = encodeGitAction({
          kind,
          projectId: project.id,
          branch: details.branch,
          sha: details.sha,
          threadTs,
          upstream: kind === 'pull' ? details.upstreamSha : undefined,
          remote: kind === 'push' ? details.remoteId : undefined,
        })
      }
    } catch (error) {
      return void (await say(project, route.threadTs, `:warning: That could not be put on a card: ${toSlackMrkdwn(error.message)}`))
    }
    await postCard(project.channelId, route.threadTs, buildGitConfirmCard({ kind, project, details: { ...details, cwd }, value }))
  }

  async function gitCancel(project, route, payload) {
    await settle(project.channelId, payload.message, `Cancelled by <@${payload.user.id}>. Nothing was changed.`)
  }

  async function gitConfirm(project, route, payload) {
    const action = decodeGitAction(route.value)
    // The value names its project. One that names another is not this card's to act on.
    const complete = action?.kind === 'pull' ? Boolean(action.upstream) : Boolean(action?.remote)
    if (!action || action.projectId !== project.id || !complete) {
      return void (await settle(project.channelId, payload.message, ':warning: This button could not be read, so nothing was done. Ask again.'))
    }
    if (inFlight.has(route.value)) return
    inFlight.add(route.value)
    try {
      if (action.kind === 'pull' && inPlaceBusy(project)) {
        return void (await say(project, route.threadTs, ':no_entry: A session is open in that folder now. Nothing was pulled.'))
      }
      const result =
        action.kind === 'pull'
          ? await executePull({ cwd: project.repoDir, expectedSha: action.sha, expectedUpstream: action.upstream, branch: action.branch, run })
          : await executePush({ cwd: project.repoDir, branch: action.branch, expectedSha: action.sha, expectedRemote: action.remote, run })
      const verb = action.kind === 'pull' ? 'Pull' : `Push of \`${action.branch}\``
      await settle(
        project.channelId,
        payload.message,
        result.ok ? `${verb} done, asked for by <@${payload.user.id}>.` : `${verb} was not done.`
      )
      await say(project, route.threadTs, result.text)
    } catch (error) {
      await say(project, route.threadTs, `:warning: That failed: ${toSlackMrkdwn(error.message.split('\n')[0])}`)
    } finally {
      inFlight.delete(route.value)
    }
  }

  /* ------------------------------------------------------------ card on request */

  /** The same request for a project whose tickets live in Jira: the key decides whose it is. */
  async function jiraCardRequest(project, route) {
    const key = route.identifier.slice(0, route.identifier.indexOf('-'))
    if (key !== project.intake.projectKey) {
      return void (await say(project, route.threadTs, `\`${route.identifier}\` is not a ticket of *${toSlackMrkdwn(project.name)}*, so its card does not belong here.`))
    }
    if (!jira) {
      return void (await say(project, route.threadTs, 'Jira is not set up on this computer, so it cannot look tickets up.'))
    }
    if (store.openIdentifiers().includes(route.identifier)) {
      return void (await say(project, route.threadTs, `\`${route.identifier}\` already has an open thread. Close that one first, or carry on in it.`))
    }
    let ticket
    try {
      ticket = await fetchJiraTicket(jira, route.identifier)
    } catch (error) {
      return void (await say(project, route.threadTs, `:warning: Jira could not be asked: ${toSlackMrkdwn(error.message)}`))
    }
    if (!ticket) return void (await say(project, route.threadTs, `\`${route.identifier}\` could not be read.`))
    await postCard(project.channelId, undefined, buildTicketCard(ticket, { projectId: project.id, note: 'Brought up on request.' }))
  }

  async function cardRequest(project, route) {
    if (project?.intake?.kind === 'jira') return jiraCardRequest(project, route)
    if (!config.linearApiKey) {
      return void (await say(project, route.threadTs, 'This desk has no Linear key, so it cannot look tickets up.'))
    }
    let meta
    try {
      meta = await linear.fetchIssueMeta(config.linearApiKey, route.identifier)
    } catch (error) {
      return void (await say(project, route.threadTs, `:warning: Linear could not be asked: ${toSlackMrkdwn(error.message)}`))
    }
    // One ticket, one thread. A second card would start a second session in the same folder and
    // branch, and closing either would clear the other's files from under it.
    if (store.openIdentifiers().includes(route.identifier)) {
      return void (await say(project, route.threadTs, `\`${route.identifier}\` already has an open thread. Close that one first, or carry on in it.`))
    }
    if (!ticketBelongs(project, meta)) {
      return void (await say(project, route.threadTs, `\`${route.identifier}\` is not a ticket of *${toSlackMrkdwn(project.name)}*, so its card does not belong here.`))
    }
    const ticket = await fetchTicket(config.linearApiKey, route.identifier)
    if (!ticket) return void (await say(project, route.threadTs, `\`${route.identifier}\` could not be read.`))
    await postCard(project.channelId, undefined, buildTicketCard(ticket, { projectId: project.id, note: 'Brought up on request.' }))
  }

  /* -------------------------------------------------------------- planning */

  /** Runs one planning turn and posts either the proposal card or the reason there is none. */
  async function planTurn(project, threadTs, session, { request, files, feedback }) {
    if (planning.has(threadTs)) {
      return void (await say(project, threadTs, 'Still planning — send that again when the proposal is up.'))
    }
    planning.add(threadTs)
    try {
      const saved = await saveFiles(session.identifier, files ?? [])
      if (saved.skipped.length > 0) {
        await say(project, threadTs, `:paperclip: Not passed on: ${saved.skipped.map((entry) => toSlackMrkdwn(`${entry.name} (${entry.reason})`)).join(', ')}`)
      }
      const dir = attachDirOf(session.identifier)
      const home = linearHome(project)
      if (!home) {
        return void (await say(project, threadTs, `*${toSlackMrkdwn(project.name)}* no longer has a Linear project to put tickets in, so there is nothing to plan for.`))
      }
      // With no earlier proposal to revise (the first answer was unusable), what was said in
      // reply is still an instruction: it joins the request rather than being dropped.
      const revising = feedback !== undefined && Boolean(session.proposal)
      const prompt = buildPlanningPrompt({
        project,
        request: revising || feedback === undefined ? request : [request, feedback].filter(Boolean).join('\n\n'),
        files: saved.saved.map((file) => file.path),
        previous: revising ? session.proposal : undefined,
        feedback: revising ? feedback : undefined,
      })
      await say(project, threadTs, ':memo: Reading the project and drafting tickets. Nothing is being changed.')
      const result = await runPlanning({
        project,
        sessionId: session.sessionId,
        resume: session.started === true,
        prompt,
        addDirs: fsImpl.existsSync(dir) ? [dir] : [],
        onChild: (child) => planChildren.set(threadTs, child),
      })
      planChildren.delete(threadTs)
      // Whatever happened to the thread while this ran is on file and must stand: a thread
      // closed or cancelled in the meantime gets no proposal and no button.
      const onFile = store.get(threadTs)
      session.started = true
      store.set(threadTs, { ...onFile, started: true })
      if (onFile?.closed) return
      if (!result.ok) {
        return void (await say(project, threadTs, `:warning: The planning session did not finish: ${toSlackMrkdwn(String(result.text).slice(0, ANSWER_SHOWN))}`))
      }
      const parsed = parseProposal(result.text)
      if (!parsed.ok) {
        return void (await say(
          project,
          threadTs,
          `:warning: That did not come back as a usable ticket list: ${toSlackMrkdwn(parsed.reason)}\nReply here to ask again in other words.`
        ))
      }
      // An older proposal's button must stop working the moment a newer one exists.
      if (session.token) store.takePending(session.token, now())
      const token = store.putPending({ kind: 'plan', threadTs, projectId: project.id }, now())
      session.proposal = parsed.proposal
      session.token = token
      store.set(threadTs, { ...store.get(threadTs), proposal: parsed.proposal, token })
      // The card can only show the start of each ticket. What will actually be written to Linear
      // is posted in full first, so approving is approving text that has been seen.
      await say(project, threadTs, '*The full text of each proposed ticket follows.* Read it before approving: this is exactly what will be written to Linear.')
      for (const [index, ticket] of parsed.proposal.tickets.entries()) {
        const body = `*${index + 1}. ${toSlackMrkdwn(ticket.title)}*\n${toSlackMrkdwn(forLinear(ticketDescription(ticket)))}`
        for (const chunk of chunkForSlack(body)) await say(project, threadTs, chunk)
      }
      await postCard(project.channelId, threadTs, buildProposalCard({ project, proposal: parsed.proposal, value: token, where: whereText(home) }))
      await say(project, threadTs, 'Reply here to change the list, or press a button. Nothing is created until you approve.')
    } finally {
      planning.delete(threadTs)
    }
  }

  const whereText = (home) =>
    home.projectName ? `Linear project “${home.projectName}” (team ${home.teamKey})` : `Linear team ${home.teamKey}`

  /** Ends a planning run in flight. True when there was one to end. */
  function stopPlanning(threadTs) {
    const child = planChildren.get(threadTs)
    if (!child) return false
    child.kill('SIGTERM')
    return true
  }

  /** Ends every planning run in flight; the daemon calls this on its way out. */
  function stopAllPlanning() {
    for (const child of planChildren.values()) child.kill('SIGTERM')
  }

  async function plan(project, route) {
    if (!linearHome(project)) {
      return void (await say(project, route.threadTs, `*${toSlackMrkdwn(project.name)}* has no Linear project to put tickets in. Give it an \`intake\` in projects.json first.`))
    }
    if (!config.linearApiKey) {
      return void (await say(project, route.threadTs, 'This desk has no Linear key, so it could not create the tickets afterwards.'))
    }
    const session = {
      kind: 'plan',
      identifier: store.nextDirectIdentifier(),
      sessionId: crypto.randomUUID(),
      projectId: project.id,
      channelId: project.channelId,
      mode: 'plan',
      started: false,
      request: route.request,
    }
    store.set(route.threadTs, session)
    await planTurn(project, route.threadTs, session, { request: route.request, files: route.files })
  }

  /** A reply in a planning thread: `close` ends it, anything else revises the proposal. */
  async function planReply(project, threadTs, { text, files, command }) {
    const session = store.get(threadTs)
    if (!session || session.kind !== 'plan') return false
    if (session.closed) {
      await say(project, threadTs, ':lock: This planning thread is finished. Post `plan: …` in the channel to start another.')
      return true
    }
    if (command === 'stop') {
      await say(project, threadTs, stopPlanning(threadTs) ? 'Planning stopped. Reply here to try again.' : 'Nothing is running in this thread.')
      return true
    }
    if (command === 'close') {
      stopPlanning(threadTs)
      if (session.token) store.takePending(session.token, now())
      store.set(threadTs, { ...session, closed: true, closedAt: new Date(now()).toISOString() })
      await say(project, threadTs, ':lock: Planning closed. No tickets were created.')
      return true
    }
    await planTurn(project, threadTs, session, { request: session.request, files, feedback: text })
    return true
  }

  async function planCancel(project, route, payload) {
    const data = store.takePending(route.value, now())
    await settle(project.channelId, payload.message, `Cancelled by <@${payload.user.id}>. No tickets were created.`)
    if (data?.kind === 'plan' && data.threadTs) {
      const session = store.get(data.threadTs)
      if (session?.kind === 'plan') store.set(data.threadTs, { ...session, closed: true, closedAt: new Date(now()).toISOString() })
    }
  }

  async function planApprove(project, route, payload) {
    const data = store.takePending(route.value, now())
    const session = data?.threadTs ? store.get(data.threadTs) : null
    // The token must be one this desk issued, for this project, and still the thread's newest.
    if (!data || data.kind !== 'plan' || data.projectId !== project.id || session?.kind !== 'plan' || session.closed || session.token !== route.value || !session.proposal) {
      return void (await settle(project.channelId, payload.message, ':warning: This proposal is out of date or already used, so nothing was created.'))
    }
    const home = linearHome(project)
    const threadTs = data.threadTs
    if (!home) {
      return void (await settle(project.channelId, payload.message, ':warning: This project no longer has a Linear project to put tickets in, so nothing was created.'))
    }
    let team
    let linearProject = null
    try {
      team = await linear.findTeam(config.linearApiKey, home.teamKey)
      if (home.projectName) {
        linearProject = await linear.findProject(config.linearApiKey, { teamId: team.id, name: home.projectName })
        if (!linearProject) throw new Error(`Linear has no project called “${home.projectName}” in team ${home.teamKey}`)
      }
    } catch (error) {
      // Not spent: the same proposal can be approved again once Linear is reachable.
      const token = store.putPending({ kind: 'plan', threadTs, projectId: project.id }, now())
      store.set(threadTs, { ...session, token })
      await say(project, threadTs, `:warning: Nothing was created: ${toSlackMrkdwn(error.message)}`)
      return void (await postCard(project.channelId, threadTs, buildProposalCard({ project, proposal: session.proposal, value: token, where: whereText(home) })))
    }

    await settle(project.channelId, payload.message, `Approved by <@${payload.user.id}>. Creating the tickets…`)
    const outcome = await createTickets({
      proposal: session.proposal,
      create: (ticket) =>
        linear.createIssue(config.linearApiKey, {
          teamId: team.id,
          projectId: linearProject?.id,
          title: ticket.title,
          description: forLinear(ticketDescription(ticket)),
        }),
      // Marked as seen before the next one is made, so poll intake never posts a card for it.
      onCreated: (issue) => store.markSeen(project.id, issue.id),
    })
    store.set(threadTs, { ...store.get(threadTs), closed: true, closedAt: new Date(now()).toISOString(), created: outcome.created })

    const lines = [
      `:white_check_mark: *${outcome.created.length} ticket(s) created.*`,
      ...outcome.created.map((ticket) => `• <${ticket.url}|${ticket.identifier}> ${toSlackMrkdwn(ticket.title)}`),
      ...(outcome.failed.length > 0
        ? [`:warning: ${outcome.failed.length} could not be created:`, ...outcome.failed.map((entry) => `• ${toSlackMrkdwn(entry.title)} — ${toSlackMrkdwn(entry.reason)}`)]
        : []),
      outcome.created.length > 0 ? `When you want to work on one, post \`card ${outcome.created[0].identifier}\` in this channel.` : '',
    ].filter(Boolean)
    await say(project, threadTs, lines.join('\n'))
    const hooked = await hook('tickets-created', { project: projectBrief(project), created: outcome.created, failed: outcome.failed })
    if (hookNote('tickets-created', hooked)) await say(project, threadTs, hookNote('tickets-created', hooked))
  }

  /* ------------------------------------------------------- control channel */

  async function deskProjects(route) {
    const lines = config.projects.all.map((project) => {
      const where = project.channelId ? `<#${project.channelId}>` : `no channel — post \`link ${project.id}\` in one`
      const intake = project.intake.kind === 'poll' ? `Linear project “${project.intake.linearProject}”` : project.intake.kind === 'webhook' ? `Linear team ${project.intake.teamKeys.join(', ')}` : 'no Linear intake'
      const busy = isRunning(project.id) ? ' · *running*' : ''
      return `• *${toSlackMrkdwn(project.name)}* (\`${project.id}\`) — ${where} · ${toSlackMrkdwn(intake)} · ${project.mode === 'in-place' ? 'works in its own folder' : 'a copy per request'}${busy}`
    })
    await post(route.channelId, route.threadTs, [`*${lines.length} project(s) on this desk*`, ...lines].join('\n'))
  }

  const deskHelp = (route) => post(route.channelId, route.threadTs, DESK_HELP)
  const deskUnknown = (route) =>
    post(route.channelId, route.threadTs, 'Nothing is started from this channel. Try `projects`, `new project <name>` or `help`.')

  async function newProject(route) {
    const desk = config.projects.desk
    const typed = unwrapSlackLinks(route.text)
    // What is left in angle brackets after links are unwrapped is a mention or a channel, which
    // is not a name; kept, it would ping every time the desk said the project's name.
    if (/[<>]/.test(typed)) {
      return void (await post(route.channelId, route.threadTs, ':warning: A project name cannot contain a mention, a channel or the characters < and >.'))
    }
    const request = parseNewProject(typed)
    if (!request.ok) return void (await post(route.channelId, route.threadTs, `:warning: ${toSlackMrkdwn(request.reason)}`))
    const planned = planNewProject({ request, desk, registry: config.projects, fsImpl })
    if (!planned.ok) return void (await post(route.channelId, route.threadTs, `:warning: ${toSlackMrkdwn(planned.reason)}`))
    const token = store.putPending({ kind: 'new-project', plan: planned.plan, files: route.files ?? [] }, now())
    await postCard(route.channelId, route.threadTs, buildNewProjectCard({ plan: planned.plan, value: token }))
  }

  async function newProjectCancel(route, payload) {
    store.takePending(route.token, now())
    await settle(route.channelId, payload.message, `Cancelled by <@${payload.user.id}>. Nothing was created.`)
  }

  async function newProjectConfirm(route, payload) {
    const data = store.takePending(route.token, now())
    if (!data || data.kind !== 'new-project' || !data.plan) {
      return void (await settle(route.channelId, payload.message, ':warning: This request is out of date or already used, so nothing was created.'))
    }
    await settle(route.channelId, payload.message, `Confirmed by <@${payload.user.id}>. Creating *${toSlackMrkdwn(data.plan.name)}*…`)
    const outcome = await executeNewProject({
      plan: data.plan,
      deps: {
        run,
        fsImpl,
        apiKey: config.linearApiKey,
        linear,
        slack,
        approverId: payload.user.id,
        addProject: ({ project }) => addProject({ project }),
      },
    })
    const lines = outcome.steps.map(
      (step) => `${step.ok ? (step.skipped ? ':white_circle:' : ':white_check_mark:') : ':x:'} *${step.name}* — ${toSlackMrkdwn(String(step.detail ?? ''))}`
    )
    if (!outcome.project) {
      return void (await post(route.channelId, route.threadTs, [`:warning: *${toSlackMrkdwn(data.plan.name)}* was not set up.`, ...lines].join('\n')))
    }
    let reloaded = true
    try {
      await reloadProjects()
    } catch (error) {
      reloaded = false
      log.error('ticket-desk: registry could not be read back after adding a project:', error.message)
    }
    const project = config.projects.byId(outcome.project.id) ?? outcome.project
    const next = !reloaded
      ? 'It is in projects.json, but the desk could not read the file back. Restart the desk before using it.'
      : project.channelId
        ? `Its channel is <#${project.channelId}>. Post there to start work, or \`plan: …\` to turn requirements into tickets.`
        : `It has no channel yet. Create one, invite the desk, and post \`link ${project.id}\` in it.`
    await post(route.channelId, route.threadTs, [`:package: *${toSlackMrkdwn(project.name)}* (\`${project.id}\`)`, ...lines, next].join('\n'))
    const hooked = await hook('project-created', { project: projectBrief(project), steps: outcome.steps })
    if (hookNote('project-created', hooked)) await post(route.channelId, route.threadTs, hookNote('project-created', hooked))

    // Requirements sent along with the request go straight to planning in the new channel.
    if (reloaded && project.channelId && data.files?.length > 0 && linearHome(project)) {
      const opener = await slack('chat.postMessage', {
        channel: project.channelId,
        text: ':memo: Planning from the requirements that came with this project.',
        unfurl_links: false,
      })
      await plan(project, { request: '', files: data.files, threadTs: opener.ts })
    }
  }

  async function linkControl(route, refusalText) {
    let movedFrom
    try {
      ;({ movedFrom } = linkDesk({ channelId: route.channelId }))
    } catch (error) {
      log.error('ticket-desk: link desk refused:', error.message)
      return void (await post(route.channelId, route.threadTs, `:warning: ${refusalText(error.reason)}`))
    }
    try {
      await reloadProjects()
    } catch (error) {
      return void (await post(route.channelId, route.threadTs, `:warning: This is now the control channel in projects.json, but the desk could not read the file back (${toSlackMrkdwn(error.message)}). Restart it.`))
    }
    const moved = movedFrom && movedFrom !== route.channelId ? ' It has moved here from the channel it was using.' : ''
    await post(route.channelId, route.threadTs, `:control_knobs: This is now the desk’s control channel.${moved}\n${DESK_HELP}`)
  }

  return {
    hook,
    hookNote,
    syncStatus,
    gitRead,
    gitAsk,
    gitConfirm,
    gitCancel,
    cardRequest,
    plan,
    planReply,
    planApprove,
    planCancel,
    stopPlanning,
    stopAllPlanning,
    deskProjects,
    deskHelp,
    deskUnknown,
    newProject,
    newProjectConfirm,
    newProjectCancel,
    linkControl,
    projectBrief,
  }
}
