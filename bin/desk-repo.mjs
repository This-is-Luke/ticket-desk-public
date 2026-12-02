#!/usr/bin/env node
/**
 * desk-repo: what a session in a workspace project uses to bring a repository into its ticket.
 *
 *   desk-repo list            the workspace's repositories, and which are in this ticket
 *   desk-repo add NAME...     bring a repository in: its own copy, on the ticket's branch
 *
 * It takes the project from the desk, which named it when it started the session, and the
 * ticket from where it is run: the folder directly under that project's ticket root. Nothing
 * on the command line can point it at another project, another ticket or another folder.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { withoutSecrets } from '../lib/config.mjs'
import { DEFAULT_PROFILE_NAMES } from '../lib/config.mjs'
import { isValidIdentifier, loadProjects } from '../lib/projects.mjs'
import { addRepoToTicket, splitAttempt, ticketRepos, workspaceRepos } from '../lib/worktree.mjs'

function refuse(message) {
  process.stderr.write(`refused: ${message}\n`)
  process.exit(2)
}

function findProject() {
  const id = String(process.env.TICKET_DESK_PROJECT ?? '').trim()
  if (!id) refuse('this command is for a session started by the desk, which says which project it is')
  const file = String(process.env.TICKET_PROJECTS_FILE ?? '').trim() || path.join(os.homedir(), '.config', 'ticket-desk', 'projects.json')
  let registry
  try {
    registry = loadProjects({ file, profileNames: DEFAULT_PROFILE_NAMES })
  } catch (error) {
    refuse(`the desk's project list could not be read: ${error.message.split('\n')[0]}`)
  }
  const project = registry.byId(id)
  if (!project) refuse(`the desk has no project ${JSON.stringify(id)}`)
  if (project.mode !== 'workspace') refuse(`${project.name} is not a workspace project, so there is nothing to bring in`)
  return project
}

/**
 * The ticket this was run in: the folder directly under the project's ticket root. A ticket
 * that QA sent back is worked on again in a folder of its own (`PROJ-12-attempt-2`), so the
 * attempt is read off the folder name and the copies are brought in on that attempt's branch.
 */
function findTicket(project) {
  const root = fs.realpathSync.native ? safeReal(project.worktreeRoot) : project.worktreeRoot
  const here = safeReal(process.cwd())
  const relative = root ? path.relative(root, here) : '..'
  const first = relative.split(path.sep)[0]
  const { identifier, attempt } = splitAttempt(first)
  if (!root || relative === '' || relative.startsWith('..') || path.isAbsolute(relative) || !isValidIdentifier(identifier)) {
    refuse('this is not inside a ticket folder of this project')
  }
  return { folder: first, identifier, attempt }
}

function safeReal(dir) {
  try {
    return fs.realpathSync(dir)
  } catch {
    return ''
  }
}

const [command, ...names] = process.argv.slice(2)
if (command !== 'list' && command !== 'add') refuse('the commands are list or add; run it as: desk-repo list, or desk-repo add NAME')

const project = findProject()
const ticket = findTicket(project)
const ticketDir = path.join(project.worktreeRoot, ticket.folder)

if (command === 'list') {
  const inTicket = new Set(await ticketRepos(project, { dir: ticketDir }))
  const all = await workspaceRepos(project)
  const width = Math.max(4, ...all.map((name) => name.length))
  process.stdout.write(`Repositories of ${project.name} (read any of them at ${project.repoDir}; edit only a copy in this ticket):\n`)
  for (const name of all) {
    process.stdout.write(`  ${name.padEnd(width)}  ${inTicket.has(name) ? `in this ticket, at ${path.join(ticketDir, name)}` : 'not in this ticket'}\n`)
  }
} else {
  if (names.length === 0) refuse('which repository? run: desk-repo add NAME (desk-repo list shows the names)')
  for (const name of names) {
    try {
      // Git hooks off and the desk's secrets blanked, as for everything the desk starts.
      const added = await addRepoToTicket(project, ticket.identifier, name, { fetch: true, env: withoutSecrets(process.env), attempt: ticket.attempt })
      const fresh = added.fetched === false ? ' (the remote could not be asked, so this is the base as this computer last had it)' : ''
      process.stdout.write(`${name} is at ${added.dir}, on ${added.branch}, cut from ${added.base}${fresh}${added.created ? '' : ' (it was already here)'}\n`)
    } catch (error) {
      refuse(error.message.replace(/^ticket-desk: /, '').split('\n')[0])
    }
  }
}
