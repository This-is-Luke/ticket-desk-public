/**
 * The notes folder: a `.txt` or `.md` file dropped into `<TICKET_NOTES_DIR>/<project-id>/` is
 * read as a note for that project, exactly as if it had been typed after `note:` in the
 * project's channel.
 *
 * Each file is moved into that folder's `carded/` folder before it is read, so it is taken once
 * and only once, whatever happens next. What happens next is said in the project's channel by
 * the same flow a typed note uses: cards, or a plain sentence saying why there are none.
 *
 * Only regular files are read: a link is left where it is, so the folder cannot be used to read
 * something elsewhere on this computer into Slack. Files for a project that has no channel yet
 * stay put until it has one.
 */

import nodeFs from 'node:fs'
import path from 'node:path'

export const CARDED_FOLDER = 'carded'
const NOTE_FILE = /\.(txt|md)$/i

const linked = (projects) => (Array.isArray(projects) ? projects : []).filter((project) => project?.channelId)

async function takeOne({ fsImpl, folder, project, name, maxBytes, cardNote }) {
  const from = path.join(folder, project.id, name)
  const info = await fsImpl.promises.lstat(from)
  if (!info.isFile()) return false
  const carded = path.join(folder, project.id, CARDED_FOLDER)
  await fsImpl.promises.mkdir(carded, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const to = path.join(carded, `${stamp}-${name}`)
  // Taken first: a file that fails part way is never carded twice.
  await fsImpl.promises.rename(from, to)
  if (info.size > maxBytes) {
    await cardNote(project, { note: null, from: name, refused: `it is ${info.size} bytes, which is too large for a note (the limit is ${maxBytes})` })
    return true
  }
  const note = await fsImpl.promises.readFile(to, 'utf8')
  await cardNote(project, { note, from: name })
  return true
}

/** One look through the folder. Answers how many files were taken. */
export async function pollNotesFolderOnce({ folder, projects, cardNote, maxBytes, fsImpl = nodeFs, log = console.error }) {
  let carded = 0
  for (const project of linked(projects)) {
    let names
    try {
      names = await fsImpl.promises.readdir(path.join(folder, project.id))
    } catch {
      continue
    }
    for (const name of names.sort()) {
      if (!NOTE_FILE.test(name)) continue
      try {
        if (await takeOne({ fsImpl, folder, project, name, maxBytes, cardNote })) carded += 1
      } catch (error) {
        log(`ticket-desk: the note file ${name} for ${project.id} could not be carded: ${error.message}`)
      }
    }
  }
  return { carded }
}

/**
 * One timer. Makes a folder for each linked project at the start, so the owner can see where to
 * drop notes. Returns `stop()`, `poll()` and `ready` for the first look.
 */
export function startNotesFolder({ folder, projects, cardNote, maxBytes, pollSeconds, fsImpl = nodeFs, log = console.error }) {
  const current = () => (typeof projects === 'function' ? projects() : projects)
  for (const project of linked(current())) {
    try {
      fsImpl.mkdirSync(path.join(folder, project.id), { recursive: true, mode: 0o700 })
    } catch (error) {
      log(`ticket-desk: could not make the notes folder for ${project.id}: ${error.message}`)
    }
  }
  let inFlight = false
  const poll = async () => {
    if (inFlight) return
    inFlight = true
    try {
      await pollNotesFolderOnce({ folder, projects: current(), cardNote, maxBytes, fsImpl, log })
    } catch (error) {
      log(`ticket-desk: the notes folder could not be read: ${error.message}`)
    } finally {
      inFlight = false
    }
  }
  const timer = setInterval(() => void poll(), Math.max(1, Number(pollSeconds) || 30) * 1000)
  timer.unref?.()
  return {
    ready: poll(),
    poll,
    stop() {
      clearInterval(timer)
    },
  }
}
