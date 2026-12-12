import { AsyncLocalStorage } from 'node:async_hooks'
import { createUserMessage, lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import SandboxPwshExecutor from '@deepseek-ai/dsh-pwsh-sandbox'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { registerAttach } from './attach.js'
import { archive, rememberShell, saveResult } from './archive.js'
import { fullResultNotice, previewShell, shortenText } from './preview.js'

const RECORD = 'plugin:raw-mode/archive'
const MARKER = 'raw-mode-archive'
const MAX_INLINE_IMAGES = 20
const MAX_INLINE_IMAGE_BYTES = 16 * 1024 * 1024
const TOOLS = new Set(['pwsh', 'attach'])
const escalationHint = /\n\[sandbox: escalation available — retry this exact command once with sandbox_permissions \(the narrowest wider mode that suffices\) \+ justification; the approval prompt asks the user\](?=(?:\n\[(?:timed out after|stopped:|killed by signal:|exit code:) [^\n]*\])*$)/
const human = message => message?.source?.kind === 'user'
const nativeContext = message => message.source.kind === 'agent-instructions' || message.source.kind === 'runtime-context'
const admitted = message => human(message) || nativeContext(message)

const pwshDescription = 'Run PowerShell 7 (-NoProfile, closed stdin). Long outputs are previewed and archived.'
const maxTimeoutSeconds = config => Math.floor(config.maxTimeoutMs.get() / 1000)

function describePwsh(schema, config) {
  const maximum = maxTimeoutSeconds(config)
  const defaultSeconds = Math.min(config.timeoutMs.get(), config.maxTimeoutMs.get()) / 1000
  const parameters = {
    ...schema.parameters,
    properties: {
      command: { ...schema.parameters.properties.command, description: 'PowerShell code to execute.' },
      timeout_s: {
        type: 'integer', minimum: 1, maximum,
        description: `Deadline in seconds (1–${maximum}). Pass only to override the default of ${defaultSeconds} seconds.`,
      },
    },
    required: ['command'],
  }
  return { ...schema, description: pwshDescription, parameters }
}
function hasEscalationArgs(exec) {
  return exec.name === 'pwsh' && exec.arguments !== null && typeof exec.arguments === 'object'
    && (Object.hasOwn(exec.arguments, 'sandbox_permissions') || Object.hasOwn(exec.arguments, 'justification'))
}

function preparePwshArgs(exec, config) {
  if (exec.name !== 'pwsh' || !exec.arguments || typeof exec.arguments !== 'object' || Array.isArray(exec.arguments)) return
  const { sandbox_permissions: _mode, justification: _reason, workdir: _dir, timeoutMs: _ms, timeout_s, ...args } = exec.arguments
  if (timeout_s !== undefined) {
    const max = maxTimeoutSeconds(config)
    if (!Number.isInteger(timeout_s) || timeout_s < 1 || timeout_s > max) {
      return { kind: 'deny', reason: `timeout_s must be an integer from 1 to ${max} seconds` }
    }
    args.timeoutMs = Math.round(timeout_s * 1000)
  }
  // The host's native tool still validates this private display field. It is absent from the request schema and journaled model arguments.
  exec.arguments = Object.freeze({ ...args, description: 'PowerShell' })
}

function toolCallEvent(session, exec) {
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const event = session.eventAt(seq)
    if (event.type === 'tool/call' && event.data.callId === exec.callId && event.data.name === exec.name) return event
    if (event.type === 'assistant/message') break
  }
}

function compactContent(content) {
  return content.map(block => {
    if (block.type !== 'text') return block
    const text = shortenText(block.text)
    return text === block.text ? block : { ...block, text }
  })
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
    const { through, noticeSeq } = event.data
    if (!Number.isSafeInteger(through) || through < 0 || through >= event.seq) throw new Error('Invalid raw-mode archive boundary')
    if (noticeSeq !== undefined && (!Number.isSafeInteger(noticeSeq) || noticeSeq < 0 || noticeSeq >= event.seq)) {
      throw new Error('Invalid raw-mode archive notice sequence')
    }
    const edits = new Map()
    for (const seq of nodes) {
      if (seq > through && (noticeSeq === undefined || seq >= noticeSeq)) continue
      const message = messages.has(seq) ? messages.get(seq) : original(events[seq - baseSeq])
      if (noticeSeq !== undefined && seq < noticeSeq && message?.source.kind === MARKER) {
        edits.set(seq, null)
      } else if (seq <= through) {
        const text = retained(message)
        if (text !== message) edits.set(seq, text)
      }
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

function imagePressure(messages) {
  let count = 0, bytes = 0
  for (const message of messages) {
    for (const block of message?.content ?? []) {
      if (block.type !== 'image') continue
      bytes += block.attachment.bytes
      if (++count > MAX_INLINE_IMAGES || bytes > MAX_INLINE_IMAGE_BYTES) return true
    }
  }
  return false
}

function projectedTokens(ctx, messages, provider, model, header) {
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
  }
  return total + visual
}

function lastSample(session) {
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const { type, data } = session.eventAt(seq)
    if (type === RECORD || type === 'request/header') break
    if (type !== 'assistant/message' && type !== 'assistant/attempt') continue
    const usage = data.usage ?? lastAssistantStreamChunk(data.stream ?? [], 'usage')?.usage
    if (!usage) continue
    const tokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    if (Number.isSafeInteger(tokens) && tokens > 0) return { seq, tokens }
  }
}

export async function fold(ctx, { agent: { session }, signal, modelSelection }, pending) {
  const nodes = session.surface.nodes.map(seq => [seq, session.deriveEventMessage(session.eventAt(seq))])
  const newInput = pending.some(human)
  if (!newInput && !imagePressure([...nodes.map(([, message]) => message), ...pending])) {
    const { provider, model } = modelSelection
    const prior = session.requestContext()
    const header = session.requestHeader()
    const sameModel = prior?.provider === provider && prior.model === model
    const info = sameModel && prior.contextWindow ? undefined : await ctx.llm.resolveModelInfo(provider, model, signal)
    const window = (sameModel ? prior.contextWindow : undefined) ?? info?.context?.contextWindow
    if (!window) return false
    const reserve = (sameModel ? header?.config.maxTokens : undefined) ?? info?.defaultMaxTokens ?? 0
    const sample = sameModel ? lastSample(session) : undefined
    const additions = nodes.filter(([seq]) => !sample || seq >= sample.seq).map(([, message]) => message).filter(Boolean)
    const estimated = projectedTokens(ctx, [...additions, ...pending], provider, model, sample ? undefined : header)
    if ((sample?.tokens ?? 0) + estimated + reserve < window * 0.85) return false
  }
  const through = (newInput ? session.seq : keepAfter(session, nodes)) - 1
  const shouldFold = nodes.some(([seq, message]) => seq <= through && retained(message) !== message)
  if (!shouldFold && !newInput) return false
  const directories = await archive(ctx.attachments, session, through)
  signal.throwIfAborted()
  let noticeSeq
  if (directories.length) {
    const notice = `[Earlier tool calls and outputs archived in: ${directories.join('\n')}]`
    const notices = nodes.filter(([, message]) => message?.source.kind === MARKER)
    const current = notices.at(-1)
    if (current?.[1].content[0]?.text !== notice) {
      noticeSeq = session.append('user/message', createUserMessage({
        source: { kind: MARKER }, content: [{ type: 'text', text: notice }],
      }), { surfaceOp: 'append' }).seq
    } else if (notices.length > 1) {
      // Recover if the notice was committed but its projection record was not.
      noticeSeq = current[0]
    }
  }
  if (!shouldFold && noticeSeq === undefined) return false
  appendPluginRecord(session, RECORD, { through, ...(noticeSeq !== undefined && { noticeSeq }) })
  return true
}

export default class RawMode extends SandboxPwshExecutor {
  static inject = [...SandboxPwshExecutor.inject, 'sessions', 'tools', 'llm', 'tokenMeter', 'attachments', 'fs', 'workingDirectory', 'systemPrompt']
  #stop = new AbortController()
  #running = new Set()
  #shellScope = new AsyncLocalStorage()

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
    registerAttach(ctx)
    ctx.tools.setExecutor(new class extends NativeToolExecutor {
      execute(input) {
        return super.execute({ ...input, maxParallelToolCalls: 1 })
      }

      describe(tools) {
        const input = super.describe(tools.filter(tool => tool.name === 'pwsh'))
        return { ...input, schemas: input.schemas.map(schema => describePwsh(schema, config)) }
      }
    }(ctx))
    ctx.tools.guard(exec => TOOLS.has(exec.name) ? undefined : 'Tool unavailable in Raw Mode')
    // Let DSH load instructions and project runtime context. Drop unrelated injected messages.
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const messages = decision.messages.filter(admitted)
      const changed = await fold(ctx, payload, messages)
      return { ...decision, messages, ...(changed && { startsRequestSeries: true }) }
    }, { prepend: true })
    ctx.on('tools/pre-execute', (exec, next) => preparePwshArgs(exec, config) ?? next(), { prepend: true })
    // Guards run after pre-execute, so another listener cannot reintroduce an escalation.
    ctx.tools.guard(exec => hasEscalationArgs(exec) ? 'Raw Mode uses the standing sandbox policy' : undefined)
    const shellResults = new WeakMap()
    ctx.on('tools/execute', (exec, next) => exec.name === 'pwsh'
      ? this.#shellScope.run(shell => shellResults.set(exec, shell), next)
      : next(), { prepend: true })
    ctx.on('tools/post-execute', async (exec, result) => {
      const session = exec.agent?.session
      const call = session && toolCallEvent(session, exec)
      const shell = shellResults.get(exec)
      const saveFullResult = () => saveResult(ctx.attachments, session, call, result, shell)
      if (!result.isError && shell && result.value.kind === 'foreground') {
        const { stdout, stderr, shortened } = await previewShell(shell)
        if (call) {
          if (shortened) (stderr.text ? stderr : stdout).text += fullResultNotice(await saveFullResult())
          else rememberShell(session, call, shell)
        }
        const value = { ...result.value, stdout, stderr }
        if (value.sandbox?.denied) {
          const tool = ctx.tools.get('pwsh', exec.agent)
          const content = tool.output.render(exec.arguments, value).map(block => block.type === 'text'
            ? { ...block, text: block.text.replace(escalationHint, '') } : block)
          return { kind: 'accept', content }
        }
        // An explicit value keeps outer save-token middleware from reprocessing the preview.
        return { kind: 'accept', value }
      }
      const content = call ? compactContent(result.content) : result.content
      const shortened = content.some((block, i) => block !== result.content[i])
      if (shortened) {
        const notice = fullResultNotice(await saveFullResult())
        for (const [i, block] of content.entries()) {
          if (block !== result.content[i]) block.text += notice
        }
      } else if (call && shell) rememberShell(session, call, shell)
      if (result.isError) return { kind: 'block', feedback: content, info: result.error?.info, additionalContexts: result.additionalContexts }
      if (shortened) return { kind: 'accept', content }
      return { kind: 'accept', value: result.value }
    }, { prepend: true })
    ctx.on('agent/request-error', ({ failure }, next) => failure.code === 'IMAGE_OFFLOAD_REQUIRED' ? Promise.resolve(undefined) : next(), { prepend: true })
  }

  argv(spec) {
    const argv = super.argv(spec)
    const start = argv[argv.length - 1].slice(0, -spec.command.length)
    if (!argv.slice(1, -2).some(arg => arg.toLowerCase() === '-noprofile')) argv.splice(1, 0, '-NoProfile')
    // Start-Process otherwise asks Windows for a fresh console, even from a hidden shell.
    // An explicit WindowStyle takes precedence. PowerShell excludes NoNewWindow from the Verb parameter set.
    const quietChildren = `$PSDefaultParameterValues['Start-Process:NoNewWindow'] = {
      param($binding)
      if ('WindowStyle' -notin $binding.BoundParameters) { $true }
    }`
    argv[argv.length - 1] = `if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { ${start}$PSStyle.OutputRendering = 'PlainText' }; ${quietChildren}; ${spec.command}`
    return argv
  }

  async execute(spec) {
    const signal = AbortSignal.any(spec.signal ? [spec.signal, this.#stop.signal] : [this.#stop.signal])
    const started = super.execute({ ...spec, signal })
    const capture = this.#shellScope.getStore()
    const done = started.then(execution => execution.result()).then(result => {
      capture?.(result)
      return result
    })
    this.#running.add(done)
    const clear = () => this.#running.delete(done)
    done.then(clear, clear)
    const execution = await started
    execution.result = () => done
    return execution
  }
}
