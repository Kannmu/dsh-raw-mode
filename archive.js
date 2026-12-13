import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, appendFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

const cursors = new WeakMap()
const plain = text => stripVTControlCharacters(text).replace(/[\x1b\x90\x98\x9b-\x9f]/g, '')
const imageExtension = type => ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' })[type] ?? '.img'

function renderArgs(raw) {
  let args
  try { args = JSON.parse(raw) } catch { return raw }
  if (args === null || Array.isArray(args) || typeof args !== 'object') return raw
  return Object.entries(args).map(([name, value]) => typeof value === 'string'
    ? `${JSON.stringify(name)}:\n${value}`
    : `${JSON.stringify(name)}: ${JSON.stringify(value)}`).join('\n')
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const stat = await lstat(path)
  const uid = process.getuid?.()
  if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077)))) {
    throw new Error('Raw Mode needs a private temporary directory: ' + path)
  }
}

async function checkFile(path) {
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (stat && !stat.isFile()) throw new Error('Invalid archive file: ' + path)
  return Boolean(stat)
}

async function saveImage(attachments, ref, filesDir) {
  const { data } = await attachments.readImage(ref)
  const digest = createHash('sha256').update(data).digest('hex')
  const path = join(filesDir, digest + imageExtension(ref.mediaType))
  await privateDirectory(filesDir)
  if (!await checkFile(path)) await writeFile(path, data, { flag: 'wx', mode: 0o600 })
  return `[image] ${path} (${ref.mediaType}, ${ref.width}x${ref.height})`
}

// Expand each native stream independently, keeping the other stream and exit markers.
async function expandOutput(text, spill) {
  if (!spill) return text
  for (const stream of ['stderr', 'stdout']) {
    const path = spill[`${stream}SpillPath`]
    if (!path) continue
    const notice = `\n[output truncated; full output: ${path}]`
    const end = text.lastIndexOf(notice)
    if (end < 0) continue
    const marker = '[stderr]\n'
    const start = stream === 'stdout' ? 0 : text.lastIndexOf(marker, end) + marker.length
    try {
      const full = plain(await readFile(path, 'utf8'))
      text = text.slice(0, start) + full + text.slice(end + notice.length)
    } catch { /* Expired spill: keep the journaled preview. */ }
  }
  return text
}

async function renderRecord({ seq, type, time, data }, attachments, spills, filesDir) {
  const lines = []
  if (type === 'tool/call') {
    lines.push(`Tool: ${data.name}`, `Call ID: ${data.callId}`, renderArgs(data.arguments))
  } else {
    const message = data.message ?? data
    let blocks, spill
    if (type === 'tool/result') {
      lines.push(`Call ID: ${message.toolCallId}`, `Error: ${message.isError ? 'yes' : 'no'}`)
      if (data.error) lines.push(JSON.stringify(data.error))
      if (data.meta !== undefined) lines.push(`Presentation: ${JSON.stringify(data.meta)}`)
      blocks = message.content
      spill = spills?.get(message.toolCallId)
    } else if (type === 'user/message' || type === 'assistant/message') {
      blocks = message.content.filter(block => block.type === 'image' || block.type === 'tool-call')
      if (!blocks.length) return
      lines.push(`Message ID: ${message.id}`)
    } else return
    for (const block of blocks) {
      if (block.type === 'image') lines.push(await saveImage(attachments, block.attachment, filesDir))
      else if (block.type === 'text') lines.push(await expandOutput(block.text, spill))
      else if (block.type === 'tool-call') lines.push(`Tool: ${block.name}`, `Call ID: ${block.id}`, renderArgs(block.arguments))
      else lines.push(`[${block.type}] ${JSON.stringify(block)}`)
    }
  }
  return `=== [seq ${seq} | ${type} | ${time}] ===\n${lines.join('\n')}\n\n`
}

export async function archive(session, through, attachments, spills) {
  const uid = process.getuid?.()
  const dir = join(tmpdir(), uid === undefined ? 'dsh-raw-mode-archives' : `dsh-raw-mode-archives-${uid}`)
  const hash = createHash('sha256').update(session.id).digest('hex')
  const path = join(dir, `${hash}.log`)
  const filesDir = join(dir, `${hash}-files`)
  let last = cursors.get(session)
  if (last === undefined) {
    last = session.snapshotEvents().findLast(event => event.type === 'plugin:raw-mode/archive')?.data.through ?? -1
  }
  await privateDirectory(dir)
  await checkFile(path)
  let written = false
  for (let seq = last + 1; seq <= through; seq++) {
    const event = session.eventAt(seq)
    const record = await renderRecord(event, attachments, spills, filesDir)
    if (record) {
      await appendFile(path, record, { mode: 0o600 })
      written = true
      if (event.type === 'tool/result') spills?.delete(event.data.message.toolCallId)
    }
    cursors.set(session, seq)
  }
  return written ? path : undefined
}
