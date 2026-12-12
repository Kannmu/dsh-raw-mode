import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SandboxPwshExecutor from '@deepseek-ai/dsh-pwsh-sandbox'
import * as sessionApi from '@deepseek-ai/dsh-session'
import { estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import * as pipeline from '@deepseek-ai/dsh-tools/pipeline'
import { archive } from './archive.js'

// DSH moved plugin records and native tool dispatch in separate releases.
const require = createRequire(import.meta.url)
const appendPluginRecord = sessionApi.appendPluginRecord ?? require('@deepseek-ai/dsh-session-store').appendPluginRecord
const RECORD = 'plugin:raw-mode/archive'
const MARKER = 'raw-mode-archive'
const windows = process.platform === 'win32'
const shellName = windows ? 'pwsh' : 'bash'
const ASK = 'ask_user_question'
const TOOLS = new Set([shellName, 'read_image', ASK])
const PREVIEW = 12 * 1024
const SHELL_FIELDS = new Set(['description', 'command', 'timeoutMs', 'workdir'])
const escalationHint = /\n\[sandbox: escalation available — retry this exact command once with sandbox_permissions \(the narrowest wider mode that suffices\) \+ justification; the approval prompt asks the user\](?=(?:\n\[(?:timed out after|stopped:|killed by signal:|exit code:) [^\n]*\])*$)/
const human = message => message?.source?.kind === 'user'
const nativeContext = message => message.source.kind === 'agent-instructions' || message.source.kind === 'runtime-context'
const admitted = message => human(message) || nativeContext(message)

const shellDescription = `Run ${windows ? 'PowerShell 7' : 'Bash'} in a fresh foreground process with closed stdin. Returns stdout/stderr and a file path for spilled output. Verify absolute targets before moving or deleting. Do not bypass sandbox denials.`

function describeShell(schema, config) {
  const max = config.maxTimeoutMs.get()
  const descriptions = {
    description: 'Brief action for the UI (5–10 words).',
    command: windows ? 'PowerShell code to execute.' : 'Bash code to execute.',
    timeoutMs: `Deadline in milliseconds. Defaults to ${Math.min(config.timeoutMs.get(), max)}; capped at ${max}. Kills the command on expiry.`,
    workdir: 'Use instead of cd. Defaults to the session directory; relative paths resolve there.',
  }
  const { parameters } = schema
  const properties = Object.fromEntries(Object.entries(parameters.properties)
    .filter(([name]) => SHELL_FIELDS.has(name))
    .map(([name, parameter]) => [name, { ...parameter, description: descriptions[name] }]))
  const required = parameters.required?.filter(name => SHELL_FIELDS.has(name))
  return { ...schema, description: shellDescription, parameters: { ...parameters, properties, ...(required && { required }) } }
}

function describeTool(tool, config) {
  if (tool.name === shellName) return describeShell(tool, config)
  if (tool.name !== ASK) return tool
  return {
    ...tool,
    description: 'Ask for input or a decision. A skip is not consent; do not ask again.',
    parameters: {
      type: 'object', required: ['questions'], additionalProperties: false,
      properties: { questions: {
        type: 'array', items: {
          type: 'object', required: ['id', 'question'], additionalProperties: false,
          properties: {
            id: { type: 'string', description: 'Unique within this call.' },
            question: { type: 'string' },
            options: { type: 'array', items: {
              type: 'object', required: ['label'], additionalProperties: false,
              properties: { label: { type: 'string' } },
            } },
            multi_select: { type: 'boolean' },
          },
        },
      } },
    },
  }
}

function installTools(ctx, config) {
  if (ctx.tools.setRoot) {
    // Newer DSH checks definition identity between declaration and dispatch.
    const definitions = new WeakMap()
    const project = tool => {
      if (!tool || !TOOLS.has(tool.name)) return undefined
      if (!definitions.has(tool)) definitions.set(tool, describeTool(tool, config))
      return definitions.get(tool)
    }
    ctx.tools.setRoot(new class extends pipeline.NativeToolRegistry {
      get(name, scope) { return project(super.get(name, scope)) }
      getAll(scope) { return super.getAll(scope).map(project).filter(Boolean) }
    }())
  } else {
    const { NativeToolExecutor } = require('@deepseek-ai/dsh-tool-executor-native')
    // A preset's own registrations become inherited when viewed by a joined agent.
    const inherited = ctx.tools.definitions().map(tool => tool.name)
    ctx.tools.restrict([...TOOLS].every(name => inherited.includes(name))
      ? { allow: [...TOOLS] } : { deny: inherited.filter(name => !TOOLS.has(name)) })
    ctx.tools.setExecutor(new class extends NativeToolExecutor {
      describe(tools) {
        const input = super.describe(tools.filter(tool => TOOLS.has(tool.name)))
        return { ...input, schemas: input.schemas.map(schema => describeTool(schema, config)) }
      }
    }(ctx))
  }
  ctx.tools.guard(exec => TOOLS.has(exec.name) ? undefined : 'Tool unavailable in Raw Mode')
}

// Also remove escape introducers left behind when a preview cuts through an ANSI sequence.
const plain = text => stripVTControlCharacters(text).replace(/[\x1b\x90\x98\x9b-\x9f]/g, '')

function hasEscalationArgs(exec) {
  return exec.name === shellName && exec.arguments !== null && typeof exec.arguments === 'object'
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

function projectedTokens(ctx, messages, provider, model, header, anchor) {
  const pricing = ctx.llm.imageRequestPricing(provider, model)
  const images = pricing ? messages.flatMap(message => message.content.filter(block => block.type === 'image')) : []
  const prices = images.length ? pricing.priceImages(images) : []
  if (prices.length !== images.length) throw new Error('Raw Mode image pricing count mismatch')
  let visual = 0, index = 0
  let total = estimateToolsTokens(header)
  for (const message of messages) {
    const content = message.content.map(block => {
      if (block.type === 'file') return { type: 'text', text: ctx.llm.fileRequestText(block.attachment) }
      if (block.type !== 'image' || !pricing) return block
      const price = prices[index++]
      visual += price.visualTokens
      return { type: 'text', text: price.text }
    })
    total += ctx.tokenMeter.estimateMessage({ ...message, content })
    // Correct only the latest successful prefix. Later tool results and pending input still add to it.
    if (message === anchor?.message && anchor.usage) {
      const usage = anchor.usage
      const used = usage.totalTokens ?? (usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens)
      total = Math.max(total, used - visual)
    }
  }
  return total + visual
}

export async function fold(ctx, { agent: { session }, signal, modelSelection }, pending, overflow = false) {
  const nodes = session.surface.nodes.map(seq => [seq, session.deriveEventMessage(session.eventAt(seq))])
  const newInput = pending.some(human)
  if (!newInput && !overflow) {
    const { provider, model } = modelSelection
    const prior = session.requestContext()
    const header = session.requestHeader()
    const sameModel = prior?.provider === provider && prior.model === model
    const info = sameModel && prior.contextWindow ? undefined : await ctx.llm.resolveModelInfo(provider, model, signal)
    const window = (sameModel ? prior.contextWindow : undefined) ?? info?.context?.contextWindow
    if (!window) return false
    const reserve = (sameModel ? header?.config.maxTokens : undefined) ?? info?.defaultMaxTokens ?? 0
    const messages = [...nodes.map(([, message]) => message).filter(Boolean), ...pending]
    // Provider usage anchors the last successful prefix; pending input remains locally estimated.
    const last = sameModel && nodes.findLast(([, message]) => message?.role === 'assistant')
    const anchor = last ? session.eventAt(last[0]).data : undefined
    if (projectedTokens(ctx, messages, provider, model, header, anchor) + reserve < window * 0.75) return false
  }
  const through = (newInput ? session.seq : keepAfter(session, nodes)) - 1
  const shouldFold = nodes.some(([seq, message]) => seq <= through && retained(message) !== message)
  if (!shouldFold) return false
  const path = await archive(session, through)
  signal.throwIfAborted()
  if (path && !nodes.some(([, message]) => message?.source.kind === MARKER)) {
    session.append('user/message', createUserMessage({
      source: { kind: MARKER }, content: [{ type: 'text', text: `[Earlier tool calls and outputs archived to: ${path}]` }],
    }), { surfaceOp: 'append' })
  }
  appendPluginRecord(session, RECORD, { through })
  return true
}

class WindowsShell extends SandboxPwshExecutor {
  argv(spec) {
    const argv = super.argv(spec)
    const start = argv.at(-1).slice(0, -spec.command.length)
    // Start-Process otherwise asks Windows for a fresh console, even from a hidden shell.
    // An explicit WindowStyle takes precedence. PowerShell excludes NoNewWindow from the Verb parameter set.
    const quietChildren = `$PSDefaultParameterValues['Start-Process:NoNewWindow'] = {
      param($binding)
      if ('WindowStyle' -notin $binding.BoundParameters) { $true }
    }`
    argv[argv.length - 1] = `if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { ${start}$PSStyle.OutputRendering = 'PlainText' }; ${quietChildren}; ${spec.command}`
    return argv
  }
}

const SandboxExecutor = windows ? WindowsShell : SandboxBashExecutor

export default class RawMode extends SandboxExecutor {
  static inject = [...SandboxExecutor.inject, 'sessions', 'tools', 'llm', 'tokenMeter']
  #stop = new AbortController()
  #running = new Set()

  constructor(ctx, config) {
    super(ctx, config)
    // Cordis traces service calls through a proxy; keep the original receiver for private state.
    this.execute = this.execute.bind(this)
    ctx.sessions.registerMessageProjection(projection)
    ctx.effect(() => async () => { this.#stop.abort(); await Promise.allSettled(this.#running) })
    installTools(ctx, config)
    // Let DSH load instructions and project runtime context. Drop unrelated injected messages.
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const messages = decision.messages.filter(admitted)
      const changed = await fold(ctx, payload, messages)
      return { ...decision, messages, ...(changed && { startsRequestSeries: true }) }
    }, { prepend: true })
    ctx.on('tools/pre-execute', (exec, next) => { stripEscalation(exec); return next() }, { prepend: true })
    // Guards run after pre-execute, so another listener cannot reintroduce an escalation.
    ctx.tools.guard(exec => hasEscalationArgs(exec) ? 'Raw Mode uses the standing sandbox policy' : undefined)
    // Returning the native value explicitly also makes outer save-token middleware skip rewriting it.
    ctx.on('tools/post-execute', async (exec, result) => {
      if (result.isError) return { kind: 'block', feedback: result.content, info: result.error?.info, additionalContexts: result.additionalContexts }
      if (exec.name === shellName && result.value.sandbox?.denied) {
        const content = result.content.map(block => block.type === 'text'
          ? { ...block, text: block.text.replace(escalationHint, '') } : block)
        return { kind: 'accept', content }
      }
      return { kind: 'accept', value: result.value }
    }, { prepend: true })
    ctx.on('agent/request-error', async (payload, next) => {
      if (payload.failure.code === 'IMAGE_OFFLOAD_REQUIRED') return
      if (payload.failure.code !== 'CONTEXT_WINDOW_EXCEEDED') return next()
      // Retries skip pre-step. Never let an always-retry policy resend the unchanged request.
      if (await fold(ctx, payload, [], true)) return { kind: 'retry' }
    }, { prepend: true })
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
