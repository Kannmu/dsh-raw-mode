import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'

const LOG = 'plugin:raw-mode/log'
const states = new WeakMap()
const writes = new Map()
const imageExt = new Map([['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif']])
const binary = block => block.type === 'image' || block.type === 'file'
const sha256 = value => createHash('sha256').update(value).digest('hex')
const archiveDir = (workdir, session) => join(workdir, '.archived_context', sha256(session.id))

function stateFor(session) {
  let state = states.get(session)
  if (!state) {
    state = { logs: new Map(), files: new Map(), through: -1, directories: new Set() }
    for (const { type, data } of session.snapshotEvents()) {
      if (type === LOG) state.logs.set(data.seq, data.path)
      // Preserve references from older journals without copying their full results.
      if (type === 'plugin:raw-mode/result') state.logs.set(data.callSeq, data.path)
    }
    states.set(session, state)
  }
  return state
}

async function writeOnce(path, chunks) {
  if (writes.has(path)) return writes.get(path)
  const write = (async () => {
    // A previous process may have renamed the log but not journaled its path yet.
    try { await stat(path); return } catch (error) { if (error.code !== 'ENOENT') throw error }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      const file = await open(temporary, 'wx', 0o600)
      try {
        await file.writeFile(chunks)
        await file.sync()
      } finally { await file.close() }
      await rename(temporary, path)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  })()
  writes.set(path, write)
  try { await write } finally { writes.delete(path) }
}

function* fields(value) {
  if (value === null || typeof value !== 'object') { yield `${value}`; return }
  const entries = Object.entries(value)
  if (!entries.length) { yield Array.isArray(value) ? '[]' : '{}'; return }
  for (const [name, field] of entries) {
    yield `${name}:\n`
    yield* fields(field)
    yield '\n'
  }
}

function* renderArgs(raw) {
  try { yield* fields(JSON.parse(raw)) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    yield raw
  }
}

function attachmentNames(state, dir) {
  if (!state.files.has(dir)) {
    state.files.set(dir, readdir(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return []
    }).then(names => new Map(names.filter(name => /^[a-f0-9]{64}\.[a-z0-9]{1,16}$/.test(name))
      .sort().map(name => [name.slice(0, 64), name]))))
  }
  return state.files.get(dir)
}

async function* attachmentLine(attachments, state, dir, { type, attachment: ref }) {
  // DSH's local references carry the digest of the bytes actually stored. For
  // other providers, hash the opaque ID into a safe, stable filename stem.
  const id = /^sha256:([a-f0-9]{64})$/.exec(ref.attachmentId)?.[1] ?? sha256(ref.attachmentId)
  const nameExt = extname(ref.name ?? '').toLowerCase()
  const ext = imageExt.get(ref.mediaType) ?? (/^\.[a-z0-9]{1,16}$/.test(nameExt) ? nameExt : '.bin')
  const files = join(dir, 'files')
  const names = await attachmentNames(state, files)
  const name = names.get(id) ?? `${id}${ext}`
  const path = join(files, name)
  await writeOnce(path, (async function* () {
    if (type === 'image') yield (await attachments.readImage(ref)).data
    else yield* attachments.readFileStream(ref)
  })())
  names.set(id, name)
  if (type === 'image') yield `[image] ${path} (${ref.mediaType}, ${ref.width}x${ref.height})\n`
  else yield `[file] ${path} (${ref.bytes} bytes; ${ref.name})\n`
}

async function* renderResult(attachments, state, dir, call, result, shell) {
  const { turn, step, name, callId, arguments: args } = call?.data ?? result
  yield `=== [Turn ${turn} | Step ${step} | ${name ?? 'tool'}] ===\nCall ID: ${callId ?? result.toolCallId}\nTime: ${call?.time ?? result.time}\n`
  if (args !== undefined) yield* renderArgs(args)
  yield `\nError: ${result.isError ? 'yes' : 'no'}\n`
  for (const [label, value] of [['error', result.error], ['presentation', result.meta]]) {
    if (value === undefined) continue
    yield `[${label}]\n`
    yield* fields(value)
    yield '\n'
  }
  if (shell) {
    const { stdout, stderr, ...status } = shell
    yield '[status]\n'
    yield* fields(status)
    for (const [label, stream] of Object.entries({ stdout, stderr })) {
      if (stream.truncated && !stream.spillPath) throw new Error(`Full ${label} was lost before Raw Mode could archive it`)
      yield `[${label}]\n`
      // Stream the original UTF-8 bytes from the executor, without re-encoding.
      if (stream.spillPath) yield* createReadStream(stream.spillPath)
      else yield stream.text
      yield '\n'
    }
  }
  for (const block of result.content) {
    if (binary(block)) yield* attachmentLine(attachments, state, dir, block)
    else if (!shell || result.isError) {
      if (block.type === 'text') yield block.text
      else yield* fields(block)
      yield '\n'
    }
  }
}

async function saveLog(session, dir, seq, name, chunks) {
  const state = stateFor(session)
  if (state.logs.has(seq)) return state.logs.get(seq)
  const path = join(dir, `${String(seq).padStart(4, '0')}-${name}.log`)
  await writeOnce(path, chunks)
  if (!state.logs.has(seq)) {
    appendPluginRecord(session, LOG, { seq, path })
    state.logs.set(seq, path)
  }
  return state.logs.get(seq)
}

export function saveResult(attachments, workdir, session, call, result, shell, event) {
  const dir = archiveDir(workdir, session)
  const seq = call?.seq ?? event.seq
  const name = call?.data.name ?? 'tool'
  return saveLog(session, dir, seq, /^[a-z0-9_-]{1,64}$/i.test(name) ? name : 'tool',
    renderResult(attachments, stateFor(session), dir, call, result, shell))
}

function saveResultEvent(attachments, workdir, session, event) {
  const { turn, step, message, error, meta } = event.data
  const callSeq = event.sourceEventSeqs?.[0]
  const call = callSeq === undefined ? undefined : session.eventAt(callSeq)
  const path = stateFor(session).logs.get(call?.type === 'tool/call' ? callSeq : event.seq)
  if (path) return path
  return saveResult(attachments, workdir, session, call?.type === 'tool/call' ? call : undefined,
    { ...message, turn, step, time: event.time, error, meta }, undefined, event)
}

// Captures refusals and cancelled-before-dispatch results that bypass post-execute.
export async function saveUncaptured(attachments, workdir, session, from) {
  for (const event of session.snapshotEvents(from)) {
    if (event.type === 'tool/result') await saveResultEvent(attachments, workdir, session, event)
  }
}

async function* renderAttachments(attachments, state, dir, message, time) {
  yield `Message ID: ${message.id}\nTime: ${time}\n`
  for (const block of message.content) {
    if (binary(block)) yield* attachmentLine(attachments, state, dir, block)
  }
}

export async function archive(attachments, workdir, session, through) {
  const state = stateFor(session)
  const dir = archiveDir(workdir, session)
  if (through > state.through) {
    for (const event of session.snapshotEvents(state.through + 1, through + 1)) {
      let path
      if (event.type === 'tool/result') path = await saveResultEvent(attachments, workdir, session, event)
      else if (event.type === 'user/message' || event.type === 'assistant/message') {
        const message = event.data.message ?? event.data
        if (message.content.some(binary)) {
          path = await saveLog(session, dir, event.seq, message.role, renderAttachments(attachments, state, dir, message, event.time))
        }
      }
      if (path) state.directories.add(dirname(path))
    }
    state.through = through
  }
  return [...state.directories]
}
