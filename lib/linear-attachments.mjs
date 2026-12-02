/**
 * Finds the files attached to a Linear ticket.
 *
 * Linear stores anything dropped into a ticket on uploads.linear.app and leaves a markdown
 * link (or image) in the text. Only those links count: a link to any other host is just text.
 * Pure and dependency-free, so the webhook Lambda and the PC daemon share one definition.
 */

const LINEAR_UPLOAD_HOST = 'uploads.linear.app'
const MARKDOWN_LINK = /!?\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/g
const MAX_ATTACHMENTS = 10
const MAX_NAME_LENGTH = 120

export function isLinearUploadUrl(candidate) {
  try {
    const url = new URL(String(candidate ?? ''))
    return url.protocol === 'https:' && url.hostname === LINEAR_UPLOAD_HOST
  } catch {
    return false
  }
}

export function extractAttachments(markdown, { max = MAX_ATTACHMENTS } = {}) {
  const found = []
  const seen = new Set()
  for (const match of String(markdown ?? '').matchAll(MARKDOWN_LINK)) {
    const url = match[2]
    if (!isLinearUploadUrl(url) || seen.has(url)) continue
    seen.add(url)
    found.push({ name: match[1].trim().slice(0, MAX_NAME_LENGTH) || 'file', url })
    if (found.length >= max) break
  }
  return found
}
