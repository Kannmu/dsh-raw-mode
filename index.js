import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SandboxPwshExecutor from '@deepseek-ai/dsh-pwsh-sandbox'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'

const RECORD = 'plugin:raw-mode/archive'
const MARKER = 'raw-mode-archive'
const TOOLS = new Set(['pwsh', 'read_image'])
const PREVIEW = 12 * 1024
const PWSH_FIELDS = new Set(['description', 'command', 'timeoutMs', 'workdir'])
const escalationHint = /\n\[sandbox: escalation available — retry this exact command once with sandbox_permissions \(the narrowest wider mode that suffices\) \+ justification; the approval prompt asks the user\](?=(?:\n\[(?:timed out after|stopped:|killed by signal:|exit code:) [^\n]*\])*$)/
const human = message => message?.source?.kind === 'user'
const nativeContext = message => message.source.kind === 'agent-instructions' || message.source.kind === 'runtime-context'
const admitted = message => human(message) || nativeContext(message)

const pwshDescription = 'Run PowerShell 7 in a fresh foreground process with closed stdin. Returns stdout/stderr and a file path for spilled output. Verify absolute targets before moving or deleting. Do not bypass sandbox denials.'

function describePwsh(schema, config) {
  const max = config.maxTimeoutMs.get()
  const descriptions = {
    description: 'Brief action for the UI (5–10 words).',
    command: 'PowerShell code to execute.',
    timeoutMs: `Deadline in milliseconds. Defaults to ${Math.min(config.timeoutMs.get(), max)}; capped at ${max}. Kills the command on expiry.`,
    workdir: 'Use instead of cd. Defaults to the session directory; relative paths resolve there.',
  }
  const { parameters } = schema
  const properties = Object.fromEntries(Object.entries(parameters.properties)
    .filter(([name]) => PWSH_FIELDS.has(name))
    .map(([name, parameter]) => [name, { ...parameter, description: descriptions[name] }]))
  const required = parameters.required?.filter(name => PWSH_FIELDS.has(name))
  return { ...schema, description: pwshDescription, parameters: { ...parameters, properties, ...(required && { required }) } }
}
// Also remove escape introducers left behind when a preview cuts through an ANSI sequence.
const plain = text => stripVTControlCharacters(text).replace(/[\x1b\x90\x98\x9b-\x9f]/g, '')

function hasEscalationArgs(exec) {
  return exec.name === 'pwsh' && exec.arguments !== null && typeof exec.arguments === 'object'
    && (Object.hasOwn(exec.arguments, 'sandbox_permissions') || Object.hasOwn(exec.arguments, 'justification'))
}

function stripEscalation(exec) {
  if (!hasEscalationArgs(exec)) return
  const { sandbox_permissions: _mode, justification: _reason, ...args } = exec.arguments
  exec.arguments = Object.freeze(args)
}

export async function preview(output) {
  if (!output.truncated || !output.spillPath) return { ...output, text: plain(output.text) }
  const file = await open(output.spillPath, 'r')
  try {
    const { size } = await file.stat()
    const length = Math.min(PREVIEW, Math.floor(size / 2))
    const head = Buffer.alloc(length)
    const tail = Buffer.alloc(length)
    await file.read(head, 0, head.length, 0)
    await file.read(tail, 0, tail.length, size - tail.length)
    const start = tail.findIndex(byte => (byte & 0xc0) !== 0x80)
    const text = `${new StringDecoder('utf8').write(head)}\n[${size - head.length - tail.length} bytes omitted]\n${tail.subarray(start < 0 ? tail.length : start).toString('utf8')}`
    return { ...output, text: plain(text) }
  } finally { await file.close() }
}

function retained(message) {
  if (!message || message.role === 'system' || nativeContext(message) || message.source.kind === MARKER) return message
  if (!human(message) && message.role !== 'assistant') return null
  const content = message.content.filter(block => block.type === 'text' || (human(message) && block.type === 'file'))
  if (!content.length) return null
  if (content.length === message.content.length && message.source.replayState === undefined) return message
  const { replayState: _replay, ...source } = message.source
  return Object.freeze({ ...message, source: Object.freeze(source), content: Object.freeze(content) })
}

const original = event => event.data.message ?? event.data
export const projection = {
  type: RECORD,
  project(event, { nodes, events, baseSeq, messages }) {
    const { through } = event.data
    if (!Number.isSafeInteger(through) || through < 0 || through >= event.seq) throw new Error('Invalid raw-mode archive boundary')
    const edits = new Map()
    for (const seq of nodes) {
      if (seq > through) continue
      const message = messages.has(seq) ? messages.get(seq) : original(events[seq - baseSeq])
      const text = retained(message)
      if (text !== message) edits.set(seq, text)
    }
    return edits
  },
}

function keepAfter(session, nodes) {
  const results = new Set()
  let first = session.seq, steps = 0
  for (const [seq, message] of nodes.toReversed()) {
    if (human(message)) break
    if (message?.role === 'tool') results.add(message.toolCallId ?? message.source.callId)
    if (message?.role !== 'assistant') continue
    const calls = message.content.filter(block => block.type === 'tool-call')
    if (calls.length && calls.every(call => results.has(call.id))) {
      first = seq
      if (++steps === 2) break
    }
    results.clear()
  }
  return first
}

const cursors = new WeakMap()

async function recoverArchive(file) {
  const { size } = await file.stat()
  let end = size
  const suffix = []
  let lineEnd
  while (end > 0) {
    const start = Math.max(0, end - 16 * 1024)
    const chunk = Buffer.alloc(end - start)
    await file.read(chunk, 0, chunk.length, start)
    end = start
    let last = chunk.length
    if (lineEnd === undefined) {
      last = chunk.lastIndexOf(10)
      if (last < 0) continue
      lineEnd = start + last + 1
      if (lineEnd < size) await file.truncate(lineEnd)
    }
    const prev = last === 0 ? -1 : chunk.lastIndexOf(10, last - 1)
    suffix.push(chunk.subarray(prev + 1, last))
    if (prev >= 0) break
  }
  if (lineEnd === undefined) {
    if (size) await file.truncate(0)
    return -1
  }
  return JSON.parse(Buffer.concat(suffix.reverse()).toString('utf8')).seq
}

async function archive(ctx, session, through) {
  const profile = ctx.get('profileContext')?.dir || process.env.DSH_PROFILE_DIR || process.env.DSH_HOME || join(homedir(), '.dsh')
  const dir = join(profile, 'raw-mode', 'archive')
  const path = join(dir, `${createHash('sha256').update(session.id).digest('hex')}.jsonl`)
  const entries = []
  for (let seq = (cursors.get(session) ?? -1) + 1; seq <= through; seq++) {
    const event = session.eventAt(seq)
    if (event.type === 'tool/call' || event.type === 'tool/result') entries.push(event)
    else if (event.type === 'user/message' || event.type === 'assistant/message') {
      const message = original(event)
      const content = message.content.filter(block => block.type === 'image' || block.type === 'tool-call')
      if (content.length) entries.push({ seq, time: event.time, type: event.type, data: { id: message.id, content } })
    }
  }
  if (!entries.length) return undefined
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // Windows append-only descriptors cannot truncate a torn write. The session's driver is the only writer.
  const file = await open(path, constants.O_RDWR | constants.O_CREAT, 0o600)
  try {
    const last = cursors.get(session) ?? await recoverArchive(file)
    let { size: position } = await file.stat()
    cursors.delete(session)
    for (const entry of entries) {
      if (entry.seq <= last) continue
      const line = Buffer.from(`${JSON.stringify(entry)}\n`)
      for (let offset = 0; offset < line.length;) {
        const { bytesWritten } = await file.write(line, offset, line.length - offset, position)
        if (bytesWritten === 0) throw new Error('Could not append to the raw-mode archive')
        offset += bytesWritten
        position += bytesWritten
      }
    }
    await file.sync()
    cursors.set(session, Math.max(last, through))
    return path
  } finally { await file.close() }
}

export async function fold(ctx, { agent: { session }, signal, modelSelection }, newInput) {
  const nodes = session.surface.nodes.map(seq => [seq, session.deriveEventMessage(session.eventAt(seq))])
  if (!newInput) {
    const { provider, model } = modelSelection
    const prior = session.requestContext()
    const sameModel = prior?.provider === provider && prior.model === model
    const info = sameModel ? undefined : await ctx.llm.resolveModelInfo(provider, model, signal)
    const window = sameModel ? prior.contextWindow : info?.context?.contextWindow
    if (!window) return false
    const meter = ctx.tokenMeter
    const reserve = (sameModel ? session.requestHeader()?.config.maxTokens : info?.defaultMaxTokens) ?? 0
    const removed = nodes.reduce((sum, [seq, current]) => {
      const raw = original(session.eventAt(seq))
      return current === raw ? sum : sum + meter.estimateMessage(raw) - (current ? meter.estimateMessage(current) : 0)
    }, 0)
    if (meter.measure(session).totalTokens - removed + reserve < window * 0.85) return false
  }
  const through = (newInput ? session.seq : keepAfter(session, nodes)) - 1
  if (!nodes.some(([seq, message]) => seq <= through && retained(message) !== message)) return false
  const path = await archive(ctx, session, through)
  signal.throwIfAborted()
  if (path && !nodes.some(([, message]) => message?.source.kind === MARKER)) {
    session.append('user/message', createUserMessage({
      source: { kind: MARKER }, content: [{ type: 'text', text: `[Earlier tool calls and outputs archived to: ${path}]` }],
    }), { surfaceOp: 'append' })
  }
  appendPluginRecord(session, RECORD, { through })
  return true
}

export default class RawMode extends SandboxPwshExecutor {
  static inject = [...SandboxPwshExecutor.inject, 'sessions', 'tools', 'llm', 'tokenMeter']
  #stop = new AbortController()
  #running = new Set()

  constructor(ctx, config) {
    super(ctx, config)
    // Cordis traces service calls through a proxy; keep the original receiver for private state.
    this.execute = this.execute.bind(this)
    ctx.sessions.registerMessageProjection(projection)
    ctx.effect(() => async () => { this.#stop.abort(); await Promise.allSettled(this.#running) })
    // A preset's own registrations become inherited when viewed by a joined agent.
    const inherited = ctx.tools.definitions().map(tool => tool.name)
    ctx.tools.restrict([...TOOLS].every(name => inherited.includes(name))
      ? { allow: [...TOOLS] } : { deny: inherited.filter(name => !TOOLS.has(name)) })
    ctx.tools.setExecutor(new class extends NativeToolExecutor {
      describe(tools) {
        const input = super.describe(tools.filter(tool => TOOLS.has(tool.name)))
        return { ...input, schemas: input.schemas.map(schema => schema.name === 'pwsh' ? describePwsh(schema, config) : schema) }
      }
    }(ctx))
    ctx.tools.guard(exec => TOOLS.has(exec.name) ? undefined : 'Tool unavailable in Raw Mode')
    // Let DSH load instructions and project runtime context. Drop unrelated injected messages.
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const messages = decision.messages.filter(admitted)
      const changed = await fold(ctx, payload, messages.some(human))
      return { ...decision, messages, ...(changed && { startsRequestSeries: true }) }
    }, { prepend: true })
    ctx.on('tools/pre-execute', (exec, next) => { stripEscalation(exec); return next() }, { prepend: true })
    // Guards run after pre-execute, so another listener cannot reintroduce an escalation.
    ctx.tools.guard(exec => hasEscalationArgs(exec) ? 'Raw Mode uses the standing sandbox policy' : undefined)
    // Returning the native value explicitly also makes outer save-token middleware skip rewriting it.
    ctx.on('tools/post-execute', async (exec, result) => {
      if (result.isError) return { kind: 'block', feedback: result.content, info: result.error?.info, additionalContexts: result.additionalContexts }
      if (exec.name === 'pwsh' && result.value.sandbox?.denied) {
        const content = result.content.map(block => block.type === 'text'
          ? { ...block, text: block.text.replace(escalationHint, '') } : block)
        return { kind: 'accept', content }
      }
      return { kind: 'accept', value: result.value }
    }, { prepend: true })
    ctx.on('agent/request-error', ({ failure }, next) => failure.code === 'IMAGE_OFFLOAD_REQUIRED' ? Promise.resolve(undefined) : next(), { prepend: true })
  }

  argv(spec) {
    const argv = super.argv(spec)
    const start = argv.at(-1).slice(0, -spec.command.length)
    argv[argv.length - 1] = `if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { ${start}$PSStyle.OutputRendering = 'PlainText' }; $PSNativeCommandUseErrorActionPreference = $true; ${spec.command}`
    return argv
  }

  async execute(spec) {
    const signal = AbortSignal.any(spec.signal ? [spec.signal, this.#stop.signal] : [this.#stop.signal])
    const started = super.execute({ ...spec, signal })
    const done = started.then(execution => execution.result()).then(async result => ({
      ...result, stdout: await preview(result.stdout), stderr: await preview(result.stderr),
    }))
    this.#running.add(done)
    const clear = () => this.#running.delete(done)
    done.then(clear, clear)
    const execution = await started
    execution.result = () => done
    return execution
  }
}
