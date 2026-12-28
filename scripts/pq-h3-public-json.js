import {constants} from 'node:fs'
import {open} from 'node:fs/promises'

// A reserialization comparison after removing JSON whitespace outside strings
// rejects duplicate property names (which JSON.parse otherwise silently drops)
// and alternate lexical encodings. Key order and ordinary formatting may vary.
export function parsePublicJson(text) {
  let value
  try { value = JSON.parse(text) } catch { throw new Error('Invalid public JSON') }
  let compact = '', quoted = false, escaped = false
  for (const char of text) {
    if (quoted) {
      compact += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
    } else if (char === '"') { quoted = true; compact += char }
    else if (!' \t\r\n'.includes(char)) compact += char
  }
  if (compact !== JSON.stringify(value)) throw new Error('Public JSON requires unique fields and canonical string/value encoding')
  return value
}

export async function readPublicJson(path, limit) {
  // Nonblocking open avoids waiting on a pipe. Size is checked against the
  // opened descriptor, and the bounded read still rejects concurrent growth.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit) throw new Error('Public JSON must be a regular file within the size limit')
    const bytes = Buffer.alloc(limit + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset > limit) throw new Error('Public JSON exceeds the size limit')
    return parsePublicJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)))
  } finally { await handle.close() }
}
