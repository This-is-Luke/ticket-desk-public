/** Turns Claude's markdown into Slack's dialect, and stops any text from pinging the channel. */
export function toSlackMrkdwn(markdown) {
  return String(markdown ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<$2|$1>')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
}

/** Splits text into pieces Slack will accept, breaking on line ends where it can. */
export function chunkForSlack(text, max = 3500) {
  const chunks = []
  let current = null
  const push = () => {
    if (current !== null) chunks.push(current)
    current = null
  }
  for (const line of String(text ?? '').split('\n')) {
    if (line.length > max) {
      push()
      for (let i = 0; i < line.length; i += max) chunks.push(line.slice(i, i + max))
      continue
    }
    if (current === null) current = line
    else if (current.length + 1 + line.length <= max) current += `\n${line}`
    else {
      push()
      current = line
    }
  }
  push()
  return chunks.length > 0 ? chunks : ['']
}
