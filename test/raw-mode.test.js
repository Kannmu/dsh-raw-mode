import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader, { interpolate } from '@deepseek-ai/cordis-plugin-loader'
import group from '@deepseek-ai/cordis-plugin-group'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { assertBundlePlatform, evaluatePluginCompatibility, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as piAi from '@deepseek-ai/dsh-llm-pi-ai'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { ShellEnvRegistry } from '@deepseek-ai/dsh-shell-env'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import manifest from '../package.json' with { type: 'json' }

const windows = process.platform === 'win32'
const shellName = windows ? 'pwsh' : 'bash'
const patch = fileURLToPath(new URL('../' + manifest.dsh.bundle.patch, import.meta.url))
const [{ insert: [row] }] = loadOverlayPatches(manifest.name, patch)
const baseUrl = new URL('../package.json', import.meta.url).href
const text = value => ({ type: 'text', text: value })
const blocks = messages => messages.flatMap(message => message.content)
const allText = messages => blocks(messages).filter(block => block.type === 'text').map(block => block.text)
const user = (value, extra = []) => createUserMessage({ content: [text(value), ...extra], source: { kind: 'user' } })
const delta = (value, index = 0) => ({ type: 'text-delta', index, text: value })
const call = (id, name, args, index = 1) => ({ type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } })
const shellFields = windows ? ['command', 'timeout_s'] : ['command', 'description', 'timeoutMs', 'workdir']
const shellArgs = command => windows ? { command } : { description: 'Run isolated test fixture', command }
const shell = (id, command, args) => call(id, shellName, { ...shellArgs(command), ...args })
const consoleProbe = `Add-Type -Name ConsoleProbe -Namespace RawMode -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();'`
const encodePwsh = script => Buffer.from(script, 'utf16le').toString('base64')

async function fixture(t, steps, window = 100_000, endpoint, api = 'openai-completions') {
  const ctx = new Context({ baseUrl })
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-raw-test-'))
  const environment = { DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR, DSH_HOME: process.env.DSH_HOME, DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME }
  const profile = join(dir, 'profile')
  Object.assign(process.env, { DSH_PROFILE_DIR: profile, DSH_HOME: join(dir, 'dsh-home'), DSH_AGENTS_HOME: join(dir, 'agents-home') })
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally {
      for (const [key, value] of Object.entries(environment)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(archivePath(dir), { force: true })
      await rm(dir, { recursive: true, force: true })
    }
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Loader, { baseUrl })
  ctx.loader.builtins.group = group
  await ctx.plugin(LocalAttachments, { dshHome: dir })
  await ctx.plugin(Subprocess)
  await ctx.plugin(Sandbox)
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
  await ctx.plugin(ShellEnvRegistry, { dshHome: dir })
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  await ctx.plugin(AgentPresets, { default: 'raw-mode' })
  await ctx.plugin(AgentPreset, row.config)
  const roster = await ctx.agentPresets.list()
  assert.equal(roster.find(p => p.id === row.config.id)?.broken, undefined, JSON.stringify(roster))
  assert.ok(roster.some(p => p.id === row.config.id))
  const requests = [], errors = []
  let unrelated = 0
  ctx.tools.register(defineTool({ name: 'unrelated', description: 'Must not be used', parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [text(value)] }, execute() { unrelated++; return 'unreachable' } }))
  ctx.on('agent/pre-step', async (_payload, next) => {
    const decision = await next()
    return decision.kind === 'enter' ? { ...decision, messages: [...decision.messages, createUserMessage({ source: { kind: 'repeat-tool-reminder' }, content: [text('NOISE')] })] } : decision
  })
  ctx.on('tools/post-execute', async (_exec, result, next) => {
    const decision = await next()
    // Simulate a spill policy with a small threshold, leaving short denial results inline.
    const content = decision.content ?? result.content
    const size = content.reduce((length, block) => length + (block.text?.length ?? 0), 0)
    return decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || size < 1024
      ? decision : { kind: 'accept', content: [text('REWRITTEN')] }
  }, { prepend: true })
  ctx.on('agent/error', ({ error }) => errors.push(error))
  if (endpoint) {
    await ctx.plugin(piAi, { providers: { fixture: {
      api, apiKeyEnv: 'DSH_RAW_TEST_API_KEY', baseURL: endpoint,
      models: [{ id: 'fixture', name: 'Fixture', maxTokens: 256 }],
    } } })
  } else ctx.llm.registerAdapter(['fixture'], new class extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: window }, defaultMaxTokens: 32 } }
    async *stream(request) {
      const n = requests.push(request) - 1
      assert.ok(steps[n], `unexpected request ${n}`)
      for (const chunk of await steps[n](request)) yield chunk
    }
  }())
  await mountAgentLoopTestHarness(ctx)
  const start = seed => ctx.agentLoop.createAgent(ctx, {
    sessionId: basename(dir), seed, meta: { cwd: dir }, agentOptions: { provider: 'fixture', model: 'fixture' },
    async setup(agentCtx) {
      await ctx.agentPresets.mount(agentCtx, 'raw-mode')
      agentCtx.tools.register(defineTool({ name: 'unrelated_scoped', description: 'Must not be used', parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [text(value)] }, execute() { unrelated++; return 'unreachable' } }))
    },
  })
  const handle = await start()
  return { ctx, dir, profile, agent: handle.agent, handle, start, requests, errors, unrelated: () => unrelated }
}

function archivePath(dir) {
  const name = windows ? 'dsh-raw-mode-archives' : 'dsh-raw-mode-archives-' + process.getuid()
  return join(tmpdir(), name, createHash('sha256').update(basename(dir)).digest('hex') + '.log')
}

async function logged(dir) {
  const archive = await readFile(archivePath(dir), 'utf8')
  const records = [...archive.matchAll(/^<<<SEQ:(\d+) ([a-z/]+)>>>\n([\s\S]*?)\n<<<END:\1>>>\n/gm)]
  assert.equal(records.map(match => match[0]).join(''), archive)
  assert.equal(new Set(records.map(match => match[1])).size, records.length)
  return records.map(([, seq, type, body]) => ({ seq: Number(seq), type, body, callId: body.match(/^Call ID: (.*)$/m)?.[1] }))
}

test('bundle selects exactly one matching shell and prompt per host', () => {
  for (const [platform, name, system] of [
    ['win32', 'pwsh', 'Windows with PowerShell 7'], ['darwin', 'bash', 'macOS with Bash'], ['linux', 'bash', 'Linux with Bash'],
  ]) {
    assertBundlePlatform(manifest.dsh.bundle.platforms, platform)
    const plugins = interpolate({ process: { platform } }, row.config.plugins)
    const { prefix } = plugins.find(p => p.id === 'persona').config
    assert.ok(prefix.startsWith(`You are running in ${system}.\nAvailable tools: \`${name}\` (supports custom timeout), \`read_image\`, and \`ask_user_question\``))
    assert.ok(prefix.includes(`read or search the archived log file via \`${name}\`.`))
    assert.doesNotMatch(prefix, platform === 'win32' ? /bash/i : /pwsh|PowerShell|Windows/)
    const active = plugins.find(p => p.id === 'raw-shell').config.filter(p => !p.disabled)
    assert.deepEqual(active.map(p => p.name), [manifest.name, `@deepseek-ai/dsh-tool-${name}`])
    assert.deepEqual(active[1].config, { enableRunInBackground: false, promoteOnTimeout: false })
  }
})

test('DSH accepts the minimum, newer previews and stable versions', () => {
  assert.ok(evaluatePluginCompatibility(manifest, {}, '0.2.2-rc.4'))
  for (const version of ['0.2.2-rc.5', '0.2.2', '0.2.3-alpha.4', '0.2.3', '0.3.0-rc.1', '0.3.0']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
  }
})

test('minimal questions use the native user question service and archive answers', { timeout: 15_000 }, async t => {
  const questions = [
    { id: 'target', question: 'Where?', options: [{ label: 'macOS' }, { label: 'Linux' }], multi_select: true },
    { id: 'name', question: 'Name?' },
    { id: 'extra', question: 'Anything else?' },
  ]
  const answers = [
    { id: 'target', selected: ['macOS', 'Linux'] },
    { id: 'name', selected: [], custom: '测试' },
    { id: 'extra', selected: [] },
  ]
  const f = await fixture(t, [
    () => [call('ask', 'ask_user_question', { questions })], () => [delta('received')], () => [delta('done')],
  ])
  const received = []
  f.ctx.on('user-questions/request', async request => {
    received.push(request)
    return { answers }
  })
  f.agent.followup(user('ask'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const schema = f.requests[0].tools.find(tool => tool.name === 'ask_user_question')
  assert.ok(schema.description.length < 100)
  assert.deepEqual(Object.keys(schema.parameters.properties), ['questions'])
  const item = schema.parameters.properties.questions.items
  assert.deepEqual(item.required, ['id', 'question'])
  assert.deepEqual(Object.keys(item.properties).sort(), ['id', 'multi_select', 'options', 'question'])
  assert.deepEqual(Object.keys(item.properties.options.items.properties), ['label'])
  const result = f.requests[1].messages.find(message => message.role === 'tool')
  assert.deepEqual(JSON.parse(allText([result])[0]), { answers })
  assert.equal(received.length, 1)
  assert.equal(received[0].agent, f.agent)
  assert.equal(received[0].questions[0].multiSelect, true)
  f.agent.followup(user('next'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.ok(!f.requests[2].messages.some(message => message.role === 'tool'))
  assert.ok((await logged(f.dir)).some(event => event.callId === 'ask' && event.body.includes('测试')))
})

test('stale escalation fields cannot override the standing session policy', { timeout: 15_000 }, async t => {
  const command = windows
    ? "Set-Content -LiteralPath marker.txt -Value 'would write'; if ($?) { 'write succeeded' }"
    : "echo 'would write' > marker.txt && echo 'write succeeded'"
  const f = await fixture(t, [
    () => [shell('denied', command, { sandbox_permissions: 'danger-full-access', justification: 'obsolete request' })],
    () => [shell('read', windows ? 'Get-Content -LiteralPath README.txt' : 'cat README.txt', { sandbox_permissions: 'bogus', justification: null })],
    () => [delta('done')],
    () => [shell('allowed', command)],
    () => [delta('done again')],
  ])
  await writeFile(join(f.dir, 'README.txt'), 'read works')
  setSandboxMode(f.agent.session, 'read-only')
  f.agent.followup(user('Try the read-only calls'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(f.ctx.sandboxPolicy.resolve({ session: f.agent.session }).mode, 'read-only')
  await assert.rejects(readFile(join(f.dir, 'marker.txt')), { code: 'ENOENT' })
  const outputs = f.requests[2].messages.filter(m => m.role === 'tool').map(m => allText([m]).join(''))
  assert.match(outputs[0], /\[sandbox: file access denied under read-only mode\]/)
  assert.doesNotMatch(outputs[0], /escalation available|write succeeded/)
  assert.match(outputs[1], /read works/)
  setSandboxMode(f.agent.session, 'danger-full-access')
  f.agent.followup(user('Write using the new standing policy'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const allowed = f.requests[4].messages.find(m => m.role === 'tool')
  assert.match(allText([allowed]).join(''), /write succeeded/)
  assert.equal((await readFile(join(f.dir, 'marker.txt'), 'utf8')).trim(), 'would write')
})

test('native tools, stable prefixes, long timeout, full spill, images, and replayable folds', { timeout: 25_000 }, async t => {
  const out = windows
    ? "[Console]::Write(('a' * 9000) + '原文'); [Console]::Write([char]27 + '[31mANSI' + [char]27 + '[0m')"
    : "printf 'a%.0s' {1..9000}; printf '原文\\033[31mANSI\\033[0m'"
  const large = windows ? "[Console]::Write('HEAD' + ('界' * 25000) + 'TAIL')" : "printf HEAD; printf '界%.0s' {1..25000}; printf TAIL"
  const f = await fixture(t, [
    () => [delta('开始'), shell('one', out, { ...(windows ? { timeout_s: 600 } : { timeoutMs: 600000 }), sandbox_permissions: 'require_escalated', justification: 'no wider' })],
    () => [delta('中间'), shell('two', large)],
    () => [delta('看图'), call('image', 'read_image', { file_path: 'pixel.png' })],
    () => [delta('完成'), call('blocked', 'unrelated_scoped', {})],
    () => [delta('最终回复')],
    () => [delta('第二轮')],
    () => [delta('第三轮')],
  ])
  const { ctx, dir, agent, requests, errors } = f
  const executor = ctx.agentPresets.serviceFor(agent, 'shell')
  assert.equal(executor.resolve({ command: 'x' }).timeoutMs, 120_000)
  assert.equal(executor.resolve({ command: 'x', timeoutMs: 20_000_000 }).timeoutMs, 14_400_000)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64')
  await writeFile(join(dir, 'pixel.png'), png)
  const ref = await ctx.attachments.saveImage({ data: png, mediaType: 'image/png', fileName: 'pixel.png' })
  agent.followup(user('第一条 原样  ', [{ type: 'image', ref }]))
  await agent.whenIdle()
  assert.deepEqual(errors, [])
  assert.equal(requests.length, 5)
  const sys = interpolate({ process }, row.config.plugins[0].config).prefix
  for (let i = 0; i < 5; i++) {
    const { messages, tools } = requests[i]
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['ask_user_question', shellName, 'read_image'])
    const schema = tools.find(tool => tool.name === shellName)
    const native = ctx.tools.get(shellName, agent)
    assert.deepEqual(Object.keys(schema.parameters.properties).sort(), shellFields)
    assert.equal(schema.parameters.properties.command.description, windows ? 'PowerShell code to execute.' : 'Bash code to execute.')
    assert.ok(schema.description.length < 240)
    if (windows) {
      assert.deepEqual(schema.parameters.required, ['command'])
      assert.equal(schema.description, 'Run PowerShell 7 (-NoProfile, closed stdin). Long outputs are previewed and archived.')
      const { description, ...seconds } = schema.parameters.properties.timeout_s
      assert.deepEqual(seconds, { type: 'integer', minimum: 1, maximum: 14400 })
      assert.match(description, /seconds .*14400.*120 seconds/)
    } else {
      assert.match(schema.description, /fresh foreground process with closed stdin/)
      assert.match(schema.parameters.properties.timeoutMs.description, /120000.*14400000/)
      const withoutProse = schema => ({ ...schema, properties: Object.fromEntries(Object.entries(schema.properties).map(([k, { description, ...constraints }]) => [k, constraints])) })
      const nativeProperties = Object.fromEntries(Object.entries(native.parameters.properties).filter(([key]) => Object.hasOwn(schema.parameters.properties, key)))
      assert.deepEqual(withoutProse(schema.parameters), withoutProse({ ...native.parameters, properties: nativeProperties }))
    }
    assert.deepEqual(messages[0].content, [text(sys)])
    assert.ok(messages.every(m => ['system-prompt', 'user', 'runtime-context', 'model', 'tool'].includes(m.source.kind)))
    if (i > 0) assert.deepEqual(messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages)
  }
  assert.equal(f.unrelated(), 0)
  assert.match(allText(requests[1].messages).join('\n'), new RegExp('a{9000}原文ANSI'))
  assert.ok(!allText(requests[1].messages).join('').includes('\x1b'))
  const spill = allText(requests[2].messages).join('\n').match(/\[output truncated; full output: ([^\r\n]+)\]/)[1]
  const full = await readFile(spill, 'utf8')
  assert.equal(full, 'HEAD' + '界'.repeat(25000) + 'TAIL')
  assert.match(allText(requests[2].messages).join('\n'), /HEAD.*\n\[\d+ bytes omitted\]\n.*TAIL/)
  assert.ok(requests[3].messages.some(m => m.role === 'tool' && m.content.some(block => block.type === 'image')), JSON.stringify(requests[3].messages.at(-1)))
  agent.followup(user('第二条'))
  await agent.whenIdle()
  assert.deepEqual(errors, [])
  assert.deepEqual(allText(requests[5].messages.filter(m => m.source.kind !== 'runtime-context')).filter(s => !s.startsWith('[Earlier')), [sys, '第一条 原样  ', '开始', '中间', '看图', '完成', '最终回复', '第二条'])
  assert.ok(!blocks(requests[5].messages).some(block => ['tool-call', 'reasoning'].includes(block.type)))
  assert.deepEqual(requests[5].messages.filter(m => m.source.kind === 'user')[0], requests[0].messages.find(m => m.source.kind === 'user'))
  assert.equal(blocks(requests[5].messages).filter(block => block.type === 'image').length, 1)
  const history = await logged(dir)
  assert.ok(history.some(e => e.type === 'tool/call' && e.callId === 'one' && e.body.includes('require_escalated')))
  assert.ok(history.some(e => e.type === 'tool/result' && e.body.includes('[image]')))
  assert.ok(history.some(e => e.type === 'user/message' && e.body.includes('[image]')))
  agent.followup(user('第三条'))
  await agent.whenIdle()
  assert.deepEqual(await logged(dir), history)
  assert.equal(allText(requests[6].messages).filter(s => s.startsWith('[Earlier')).length, 1)
  const seed = agent.session.snapshotEvents()
  const surface = agent.session.deriveMessages()
  await f.handle.dispose()
  const replay = await f.start(seed)
  assert.deepEqual(replay.agent.session.deriveMessages(), surface)
})

test('75% pressure uses the projected history through consecutive folds', { timeout: 25_000 }, async t => {
  const f = await fixture(t, [1, 2, 3, 4, 5].map(n => request => [
    delta(`step ${n}`), shell(`batch-${n}`, windows ? `'${n}'.PadRight(8000, 'x')` : `printf '${n}'; printf 'x%.0s' {1..7999}`),
    { type: 'usage', usage: { inputTokens: request.messages.reduce((total, message) => total + f.ctx.tokenMeter.estimateMessage(message), 600), outputTokens: 64 } },
  ]).concat([() => [delta('finish')], () => [delta('next')]]), 8700)
  assert.equal(f.ctx.get('compaction'), undefined)
  assert.equal(f.ctx.agentPresets.serviceFor(f.agent, 'compaction'), undefined)
  f.agent.followup(user('start'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  for (const request of f.requests) {
    assert.deepEqual(request.tools, f.requests[0].tools)
    assert.deepEqual(request.toolHistory.tools, f.requests[0].tools)
    assert.deepEqual(request.messages[0], f.requests[0].messages[0])
  }
  const ids = request => blocks(request.messages).filter(block => block.type === 'tool-call').map(block => block.id)
  assert.deepEqual(f.requests.slice(1).map(ids), [
    ['batch-1'], ['batch-1', 'batch-2'], ['batch-2', 'batch-3'],
    ['batch-3', 'batch-4'], ['batch-4', 'batch-5'],
  ])
  assert.deepEqual(allText(f.requests[5].messages).filter(text => text.startsWith('step ')), ['step 1', 'step 2', 'step 3', 'step 4', 'step 5'])
  assert.equal(f.agent.session.snapshotEvents().filter(event => event.type === 'plugin:raw-mode/archive').length, 3)
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.deepEqual(ids(f.requests[6]), [])
  assert.deepEqual((await logged(f.dir)).filter(e => e.type === 'tool/result').map(e => e.callId), [1, 2, 3, 4, 5].map(n => `batch-${n}`))
})

test('fold reloads instructions on edits, deletion and workspace change; replay does not read disk', async t => {
  const f = await fixture(t, [
    () => [delta('progress'), shell('first', 'echo obsolete')], () => [delta('answer')],
    () => [delta('second')], () => [delta('third')], () => [delta('fourth')],
  ])
  const file = join(f.dir, 'AGENTS.md')
  const send = async prompt => {
    f.agent.followup(user(prompt))
    await f.agent.whenIdle()
    assert.deepEqual(f.errors, [])
    const request = f.requests.at(-1)
    assert.deepEqual(request.tools, f.requests[0].tools)
    assert.equal(request.messages.filter(m => m.source.kind === 'runtime-context').length, 1)
    return allText(request.messages).join('\n')
  }
  await writeFile(file, 'first baseline')
  assert.match(await send('one'), /first baseline/)
  await writeFile(file, 'new baseline')
  const second = await send('two')
  assert.doesNotMatch(second, /first baseline|obsolete/)
  assert.equal(second.match(/new baseline/g)?.length, 1)
  await rm(file)
  assert.doesNotMatch(await send('three'), /first baseline|new baseline/)
  const other = join(f.dir, 'other')
  await mkdir(other)
  await writeFile(join(other, 'AGENTS.md'), 'other rule')
  await f.ctx.workingDirectory.set(f.agent, other)
  const last = await send('four')
  assert.ok(last.includes(JSON.stringify(other)))
  assert.match(last, /other rule/)
  assert.deepEqual(allText(f.requests.at(-1).messages.filter(m => ['user', 'model'].includes(m.source.kind))),
    ['one', 'progress', 'answer', 'two', 'second', 'three', 'third', 'four'])
  const seed = f.agent.session.snapshotEvents()
  const surface = f.agent.session.deriveMessages()
  await f.handle.dispose()
  await writeFile(join(other, 'AGENTS.md'), 'not part of replay')
  const replay = await f.start(seed)
  assert.deepEqual(replay.agent.session.deriveMessages(), surface)
})

test('cached provider usage triggers a fold before local estimates, then resets', { timeout: 15_000 }, async t => {
  const f = await fixture(t, [
    () => [shell('old', 'echo old')],
    () => [shell('second', 'echo second')],
    () => [shell('third', 'echo third'), { type: 'usage', usage: { inputTokens: 963, cacheReadTokens: 276626, outputTokens: 1353 } }],
    () => [shell('fourth', 'echo fourth')],
    () => [delta('done')],
  ], 272_000)
  f.agent.followup(user('start'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const results = request => request.messages.filter(m => m.role === 'tool').map(m => m.toolCallId)
  assert.deepEqual(results(f.requests[3]), ['second', 'third'])
  assert.deepEqual(results(f.requests[4]), ['second', 'third', 'fourth'])
  assert.deepEqual((await logged(f.dir)).filter(e => e.type === 'tool/result').map(e => e.callId), ['old'])
})

test('overflow retries only after folding and stops if the same step still overflows', { timeout: 15_000 }, async t => {
  const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context overflow' }
  const overflow = () => [{ type: 'finish', reason: { kind: 'error', failure } }]
  const f = await fixture(t, [
    () => [delta('progress'), shell('old', 'echo old')],
    () => [shell('last-2', 'echo two')],
    () => [shell('last-1', 'echo three')],
    async () => {
      await writeFile(join(f.dir, 'AGENTS.md'), 'updated between attempts')
      return overflow()
    }, overflow, () => [delta('unexpected retry')],
  ])
  await writeFile(join(f.dir, 'AGENTS.md'), 'before overflow')
  f.ctx.on('agent/request-error', async () => ({ kind: 'retry' }))
  f.agent.followup(user('start'))
  await f.agent.whenIdle()
  assert.equal(f.requests.length, 5)
  assert.equal(f.errors.length, 1)
  assert.equal(f.errors[0].code, failure.code)
  assert.deepEqual(f.requests[4].tools, f.requests[0].tools)
  assert.deepEqual(f.requests[4].toolHistory.tools, f.requests[0].tools)
  const retry = f.requests[4].messages
  assert.deepEqual(retry.filter(m => m.role === 'tool').map(m => m.toolCallId), ['last-2', 'last-1'])
  assert.ok(allText(retry).includes('progress'))
  assert.deepEqual(retry[0], f.requests[0].messages[0])
  assert.match(allText(retry).join(''), /updated between attempts/)
  assert.doesNotMatch(allText(retry).join(''), /before overflow/)
  assert.equal(retry.filter(m => m.source.kind === 'runtime-context').length, 1)
  assert.ok(allText(retry).join('').includes(archivePath(f.dir)))
  assert.deepEqual((await logged(f.dir)).filter(e => e.type === 'tool/result').map(e => e.callId), ['old'])
})

test('stop cancels native process tree and next input archives the interrupted step', { timeout: 25_000 }, async t => {
  const childScript = `
$ErrorActionPreference = 'Stop'
${consoleProbe}
@{
  pid = $PID
  consoleAttached = [RawMode.ConsoleProbe]::GetConsoleWindow() -ne [IntPtr]::Zero
} | ConvertTo-Json -Compress | Set-Content -LiteralPath child.json
Start-Sleep -Seconds 30
`
  const encoded = encodePwsh(childScript)
  const command = windows ? `
$ErrorActionPreference = 'Stop'
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName = (Get-Process -Id $PID).Path
$start.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}'
$start.WorkingDirectory = (Get-Location).ProviderPath
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$child = [System.Diagnostics.Process]::Start($start)
$child.WaitForExit()
exit $child.ExitCode
` : `sleep 30 & child=$!; printf '{"pid":%s}' "$child" > child.json; wait "$child"`
  const f = await fixture(t, [() => [delta('before stop'), shell('stop', command)], () => [delta('after restart')]])
  f.agent.followup(user('start'))
  let child
  for (let i = 0; i < 100 && !child; i++) {
    try { child = JSON.parse(await readFile(join(f.dir, 'child.json'), 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      await delay(50)
    }
  }
  assert.ok(child?.pid, JSON.stringify(f.agent.session.deriveMessages()))
  if (windows) assert.equal(child.consoleAttached, false)
  const { pid } = child
  process.kill(pid, 0)
  f.agent.cancel({ kind: 'user' })
  await f.agent.whenIdle()
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.ok(allText(f.requests[1].messages).includes('before stop'))
  assert.ok(!f.requests[1].messages.some(m => m.role === 'tool'))
  assert.ok((await logged(f.dir)).some(e => e.type === 'tool/result' && e.callId === 'stop'))
})

test('Start-Process defaults to the shell console and accepts explicit window options', { skip: !windows, timeout: 15_000 }, async t => {
  const childScript = `
$ErrorActionPreference = 'Stop'
${consoleProbe}
[RawMode.ConsoleProbe]::GetConsoleWindow().ToInt64()
`
  const command = `
$ErrorActionPreference = 'Stop'
${consoleProbe}
$pwsh = (Get-Process -Id $PID).Path
$parent = [RawMode.ConsoleProbe]::GetConsoleWindow().ToInt64()
$child = Microsoft.PowerShell.Management\\Start-Process $pwsh -ArgumentList '-NoProfile', '-NonInteractive', '-EncodedCommand', '${encodePwsh(childScript)}' -Wait -PassThru -RedirectStandardOutput console.txt
if ($child.ExitCode -ne 0) { exit $child.ExitCode }
"parent=$parent child=$(Get-Content -LiteralPath console.txt)"
Start-Process $pwsh -WindowStyle Hidden -WhatIf
Start-Process $pwsh -Verb Open -WhatIf
`
  const f = await fixture(t, [() => [shell('console', command)], () => [delta('done')]])
  f.agent.followup(user('check child console'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const output = allText(f.requests[1].messages.filter(m => m.role === 'tool')).join('')
  assert.match(output, /parent=(-?\d+) child=\1(?:\r?\n|$)/)
  assert.equal((output.match(/What if:/g) ?? []).length, 2)
  assert.doesNotMatch(output, /\[exit code:/)
})

test('pwsh validates seconds and ignores obsolete native arguments', { skip: !windows }, async t => {
  const invalid = [0, 1.5, '10', null, 14401]
  const f = await fixture(t, [
    ...invalid.map((timeout_s, i) => () => [shell(`invalid-${i}`, "'must not run'", { timeout_s })]),
    () => [shell('valid', "'ran in workspace'", { timeout_s: 14400, timeoutMs: 1, workdir: 'does-not-exist' })],
    () => [delta('done')],
  ])
  f.agent.followup(user('check timeout_s'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const outputs = allText(f.requests.at(-1).messages.filter(m => m.role === 'tool'))
  assert.equal(outputs.length, invalid.length + 1)
  for (const output of outputs.slice(0, -1)) assert.match(output, /timeout_s must be an integer from 1 to 14400 seconds/)
  assert.match(outputs.at(-1), /ran in workspace/)
})

test('pwsh resolves installed ripgrep and searches the fold archive', { skip: !windows, timeout: 15000 }, async t => {
  const originalPath = process.env.PATH
  const f = await fixture(t, [
    () => [shell('save', "'find this archived line'")], () => [delta('saved')],
    () => [shell('search', `rg --version; rg -n '^find this archived line\\r?$' -- '${archivePath(f.dir).replaceAll("'", "''")}'`)],
    () => [delta('done')],
  ])
  for (const prompt of ['save', 'search']) {
    f.agent.followup(user(prompt))
    await f.agent.whenIdle()
  }
  assert.deepEqual(f.errors, [])
  const output = allText(f.requests.at(-1).messages.filter(m => m.role === 'tool')).join('')
  assert.match(output, /ripgrep \d+/)
  assert.match(output, /\d+:find this archived line/)
  assert.equal(process.env.PATH, originalPath)
})

test('foreground deadlines kill rather than promote; closed stdin and native error behavior', { timeout: 15_000 }, async t => {
  const f = await fixture(t, [
    () => [delta('first'), shell('stdin', windows ? "if ([Console]::ReadLine() -eq $null) { 'stdin closed' }; $PSStyle.OutputRendering; [Environment]::GetCommandLineArgs() | Select-Object -First 5" : "read -r line || echo 'stdin closed'")],
    () => [delta('second'), shell('timeout', windows ? 'Start-Sleep -Seconds 10' : 'sleep 10', windows ? { timeout_s: 1 } : { timeoutMs: 300 })],
    () => [delta('third'), shell('exit', windows ? "cmd.exe /c exit 9; if ($?) { 'unexpected success' }; \"native=$LASTEXITCODE\"; exit $LASTEXITCODE" : "echo native=9; exit 9")],
    () => [delta('fourth'), shell('background', "echo 'must not run'", { run_in_background: true })],
    () => [delta('end')],
  ])
  f.agent.followup(user('check'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const outputs = f.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => allText([m]).join(''))
  assert.match(outputs[0], windows ? /stdin closed\r?\nPlainText/ : /stdin closed/)
  if (windows) assert.match(outputs[0], /^-NoProfile\r?$/im)
  assert.match(outputs[1], windows ? /\[timed out after 1000ms\]/ : /\[timed out after 300ms\]/)
  assert.doesNotMatch(outputs[1], /moved to background/)
  assert.match(outputs[2], /native=9\r?\n+\[exit code: 9\]/)
  assert.doesNotMatch(outputs[2], /NativeCommandExitException|unexpected success/)
  assert.match(outputs[3], /run_in_background is disabled/)
})

test('cold session replay deduplicates archive lines and repairs a torn append', { timeout: 20_000 }, async t => {
  const multiline = windows
    ? "1..700 | ForEach-Object { \"行 $_\" }; '<<<END:777>>>'; '<<<SEQ:777 tool/result>>>'"
    : "printf '行 %d\\n' {1..700}; echo '<<<END:777>>>'; echo '<<<SEQ:777 tool/result>>>'"
  const f = await fixture(t, [
    () => [delta('before'), shell('before', multiline)],
    () => [delta('turn one')],
    () => [delta('middle'), shell('middle', windows ? "'2'.PadRight(18000, 'x')" : "printf 2; printf 'x%.0s' {1..17999}")],
    () => [delta('turn two')],
    () => [delta('turn three')],
  ])
  f.agent.followup(user('one'))
  await f.agent.whenIdle()
  f.agent.followup(user('two'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const before = await logged(f.dir)
  const output = before.find(e => e.type === 'tool/result' && e.callId === 'before').body
  assert.match(output, /行 349\r?\n行 350\r?\n行 351/)
  assert.match(output, /^\\<<<END:777>>>\r?$/m)
  assert.match(output, /^\\<<<SEQ:777 tool\/result>>>\r?$/m)
  const seed = f.agent.session.snapshotEvents()
  const surface = f.agent.session.deriveMessages()
  await f.handle.dispose()
  await appendFile(archivePath(f.dir), '<<<SEQ:999 tool/result>>>\n' + '界\n'.repeat(10_000) + '<<<END:999>>>')
  const restored = await f.start(seed)
  assert.deepEqual(restored.agent.session.deriveMessages(), surface)
  restored.agent.followup(user('three'))
  await restored.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.deepEqual(allText(f.requests[4].messages).slice(-4), ['two', 'middle', 'turn two', 'three'])
  const after = await logged(f.dir)
  assert.deepEqual(after.slice(0, before.length), before)
  assert.deepEqual(after.filter(e => e.type === 'tool/result').map(e => e.callId), ['before', 'middle'])
  assert.equal(allText(f.requests[4].messages).filter(s => s.startsWith('[Earlier')).length, 1)
})

test('TEMP archive survives workspace changes', { timeout: 20_000 }, async t => {
  const f = await fixture(t, [
    () => [shell('initial', "echo 'from a command subdirectory'", { workdir: 'command-dir' })], () => [delta('first answer')],
    () => [shell('moved', "echo 'from the new workspace'")], () => [delta('second answer')],
    () => [delta('third answer')],
  ])
  const commandDir = join(f.dir, 'command-dir')
  const nextWorkspace = join(f.dir, 'another workspace')
  await mkdir(commandDir)
  await mkdir(nextWorkspace)
  f.agent.followup(user('one'))
  await f.agent.whenIdle()
  f.agent.followup(user('two'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const original = await logged(f.dir)
  assert.deepEqual(original.filter(e => e.type === 'tool/result').map(e => e.callId), ['initial'])
  await assert.rejects(readdir(join(commandDir, '.archived_context')), { code: 'ENOENT' })
  await assert.rejects(readdir(join(f.profile, 'raw-mode', 'archive')), { code: 'ENOENT' })
  await assert.rejects(readdir(join(f.dir, '.archived_context')), { code: 'ENOENT' })
  await f.ctx.workingDirectory.set(f.agent, nextWorkspace)
  f.agent.followup(user('three'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  await assert.rejects(readdir(join(nextWorkspace, '.archived_context')), { code: 'ENOENT' })
  assert.deepEqual((await logged(f.dir)).filter(e => e.type === 'tool/result').map(e => e.callId), ['initial', 'moved'])
  const path = archivePath(f.dir)
  assert.deepEqual(allText(f.requests[4].messages.filter(m => m.source.kind === 'raw-mode-archive')),
    [`[Earlier tool calls and outputs archived to: ${path}]`])
})

test('one model step can batch native shell calls, but DSH runs them in order', { timeout: 15_000 }, async t => {
  const f = await fixture(t, [() => [
    shell('first', windows ? "Start-Sleep -Milliseconds 400; Set-Content -LiteralPath batch.txt -Value 'first'; 'first done'"
      : "sleep 0.4; echo first > batch.txt; echo 'first done'"),
    call('second', shellName, { description: 'Read and update the batch marker', command: windows
      ? "(Get-Content -LiteralPath batch.txt) + ' then second'; Set-Content -LiteralPath batch.txt -Value 'second'"
      : 'echo "$(cat batch.txt) then second"; echo second > batch.txt' }, 2),
    call('third', shellName, { description: 'Read the final batch marker', command: windows
      ? "(Get-Content -LiteralPath batch.txt) + ' then third'" : 'echo "$(cat batch.txt) then third"' }, 3),
  ], () => [delta('done')]])
  assert.equal(f.ctx.agentLoop.config.maxParallelToolCalls.get(), 10)
  assert.equal(f.ctx.tools.get(shellName, f.agent).isConcurrencySafe, undefined)
  f.agent.followup(user('Run the batch'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(f.requests.length, 2)
  const results = f.requests[1].messages.filter(m => m.role === 'tool')
  assert.deepEqual(results.map(m => m.toolCallId), ['first', 'second', 'third'])
  assert.match(allText([results[1]]).join(''), /first then second/)
  assert.match(allText([results[2]]).join(''), /second then third/)
})

test('the real OpenAI-compatible adapter sends native startup context and stable prefixes', { timeout: 15_000 }, async t => {
  const wire = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const n = wire.push(JSON.parse(raw))
    const first = n === 1
    const delta = first ? { role: 'assistant', content: 'calling', tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: {
      name: shellName, arguments: JSON.stringify(shellArgs("echo 'wire fixture'")),
    } }] } : { role: 'assistant', content: n === 2 ? 'reply' : 'done' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }]) {
      res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture', choices: [{ index: 0, ...choice }] })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const key = process.env.DSH_RAW_TEST_API_KEY
  process.env.DSH_RAW_TEST_API_KEY = 'test-only-local-key'
  t.after(() => { if (key === undefined) delete process.env.DSH_RAW_TEST_API_KEY; else process.env.DSH_RAW_TEST_API_KEY = key })
  const f = await fixture(t, [], 100_000, `http://127.0.0.1:${server.address().port}/v1`)
  await writeFile(join(f.dir, 'AGENTS.md'), 'Native workspace rule: preserve the startup fixture.')
  f.agent.followup(user('start'))
  await f.agent.whenIdle()
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(wire.length, 3)
  assert.deepEqual(wire[0].tools.map(tool => tool.function.name).sort(), ['ask_user_question', shellName, 'read_image'])
  assert.deepEqual(wire[2].tools, wire[0].tools)
  assert.deepEqual(wire[2].messages[0], wire[0].messages[0])
  assert.ok(JSON.stringify(wire[2].messages).includes(JSON.stringify(archivePath(f.dir)).slice(1, -1)))
  const initial = JSON.stringify(wire[0].messages)
  const afterFold = JSON.stringify(wire[2].messages)
  for (const payload of [initial, afterFold]) {
    assert.match(payload, /Native workspace rule: preserve the startup fixture\./)
    assert.equal(payload.match(/Native workspace rule:/g).length, 1)
    assert.equal(payload.match(/The following information describes your current session:/g)?.length, 1)
    const cwd = JSON.stringify(`Current working directory: ${JSON.stringify(f.dir)}.`).slice(1, -1)
    assert.ok(payload.includes(cwd), payload)
    assert.doesNotMatch(payload, /NOISE/)
  }
  assert.deepEqual(wire[1].messages.slice(0, wire[0].messages.length), wire[0].messages)
  assert.match(JSON.stringify(wire[1].messages.find(m => m.role === 'tool')), /wire fixture/)
  assert.ok(!wire[2].messages.some(m => m.role === 'tool' || m.tool_calls?.length))
  assert.match(JSON.stringify(wire[2].messages), /calling.*reply.*continue/)
})

test('Responses replays signed whitespace, reasoning and paired tool results until the next turn', { timeout: 15_000 }, async t => {
  const wire = []
  const message = (id, value, phase = 'commentary') => ({
    id, type: 'message', role: 'assistant', status: 'completed', phase,
    content: [{ type: 'output_text', text: value, annotations: [] }],
  })
  const space = message('msg_space', ' ')
  const zeroWidth = message('msg_zero_width', '\u200b')
  const reasoning = {
    id: 'rs_fixture', type: 'reasoning', encrypted_content: 'fixture-encrypted-content',
    summary: [{ type: 'summary_text', text: 'Use the shell for the fixture.' }],
  }
  const tool = {
    id: 'fc_fixture', type: 'function_call', call_id: 'call_fixture', name: shellName, status: 'completed',
    arguments: JSON.stringify(shellArgs("echo 'responses fixture'")),
  }
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const n = wire.push(JSON.parse(raw))
    const output = n === 1 ? [space, zeroWidth, reasoning, tool] : [message(`msg_done_${n}`, `reply ${n}`, 'final_answer')]
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (type, props) => res.write(`data: ${JSON.stringify({ type, ...props })}\n\n`)
    send('response.created', { response: { id: `resp_${n}` } })
    for (const [output_index, item] of output.entries()) {
      send('response.output_item.added', { output_index, item: item.type === 'function_call' ? { ...item, arguments: '' } : item })
      if (item.type === 'message') {
        send('response.output_text.delta', { output_index, delta: item.content[0].text })
      }
      send('response.output_item.done', { output_index, item })
    }
    send('response.completed', { response: { id: `resp_${n}`, status: 'completed', output } })
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const key = process.env.DSH_RAW_TEST_API_KEY
  process.env.DSH_RAW_TEST_API_KEY = 'test-only-local-key'
  t.after(() => { if (key === undefined) delete process.env.DSH_RAW_TEST_API_KEY; else process.env.DSH_RAW_TEST_API_KEY = key })
  const f = await fixture(t, [], 100_000, `http://127.0.0.1:${server.address().port}/v1`, 'openai-responses')
  f.agent.followup(user('start'))
  await f.agent.whenIdle()
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(wire.length, 3)
  assert.deepEqual(wire[2].tools, wire[0].tools)
  for (const request of [wire[0], wire[2]]) {
    assert.match(JSON.stringify([request.instructions, request.input]), /You are running in/)
  }
  const schema = wire[0].tools.find(tool => tool.name === shellName)
  assert.deepEqual(Object.keys(schema.parameters.properties).sort(), shellFields)
  assert.deepEqual(wire[1].input.slice(0, wire[0].input.length), wire[0].input)
  const [spaceWire, zeroWidthWire, reasoningWire, toolWire, resultWire] = wire[1].input.slice(wire[0].input.length)
  for (const [actual, expected] of [[spaceWire, space], [zeroWidthWire, zeroWidth]]) {
    assert.equal(actual.id, expected.id)
    assert.equal(actual.phase, expected.phase)
    assert.deepEqual(actual.content, expected.content)
  }
  assert.deepEqual(reasoningWire, reasoning)
  assert.equal(toolWire.type, tool.type)
  assert.equal(toolWire.id, tool.id)
  assert.equal(toolWire.call_id, tool.call_id)
  assert.deepEqual(JSON.parse(toolWire.arguments), JSON.parse(tool.arguments))
  assert.equal(resultWire.type, 'function_call_output')
  assert.equal(resultWire.call_id, tool.call_id)
  assert.match(JSON.stringify(resultWire.output), /responses fixture/)
  assert.ok(!wire[2].input.some(item => ['reasoning', 'function_call', 'function_call_output'].includes(item.type)))
  const restoredText = wire[2].input.filter(item => item.role === 'assistant').flatMap(item => item.content.map(block => block.text))
  assert.deepEqual(restoredText, [' ', '\u200b', 'reply 2'])
})
