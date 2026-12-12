import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32, deflateSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import group from '@deepseek-ai/cordis-plugin-group'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as piAi from '@deepseek-ai/dsh-llm-pi-ai'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { ShellEnvRegistry } from '@deepseek-ai/dsh-shell-env'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { parse } from 'yaml'
import { decodedBytes } from '../src/media.js'
import { TemporaryFiles } from '../src/files.js'

const packageUrl = new URL('../package.json', import.meta.url)
const baseUrl = packageUrl.href
const { dsh } = JSON.parse(await readFile(packageUrl, 'utf8'))
const [{ insert: [row] }] = parse(await readFile(new URL(dsh.bundle.patch, packageUrl), 'utf8'))
const text = value => ({ type: 'text', text: value })
const blocks = messages => messages.flatMap(message => message.content)
const allText = messages => blocks(messages).filter(block => block.type === 'text').map(block => block.text)
const user = (value, extra = []) => createUserMessage({ content: [text(value), ...extra], source: { kind: 'user' } })
const delta = (value, index = 0) => ({ type: 'text-delta', index, text: value })
const call = (id, name, args, index = 1) => ({ type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } })
const shell = (id, command, args) => call(id, 'pwsh', { command, ...args })
const consoleProbe = `Add-Type -Name ConsoleProbe -Namespace RawMode -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();'`
const encodePwsh = script => Buffer.from(script, 'utf16le').toString('base64')

async function fixture(t, steps, window = 100_000, endpoint, api = 'openai-completions', model = 'fixture') {
  const ctx = new Context({ baseUrl })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-raw-test-'))
  const sessionId = basename(dir)
  const archive = join(tmpdir(), 'dsh-raw-mode', createHash('sha256').update(sessionId).digest('hex'))
  const environment = { DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR, DSH_HOME: process.env.DSH_HOME, DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME }
  const profile = join(dir, 'profile')
  Object.assign(process.env, { DSH_PROFILE_DIR: profile, DSH_HOME: join(dir, 'dsh-home'), DSH_AGENTS_HOME: join(dir, 'agents-home') })
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally {
      for (const [key, value] of Object.entries(environment)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(archive, { recursive: true, force: true })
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
      models: [{ id: model, name: 'Fixture', maxTokens: 256 }, { id: 'vision', name: 'Vision', input: ['text', 'image'] }],
    } } })
  } else ctx.llm.registerAdapter(['fixture'], new class extends LlmAdapter {
    async resolveModel(provider, id) {
      const media = { text: [], sound: ['audio'] }[id] ?? ['image']
      return { provider, id, name: id, inputModalities: ['text', ...media], context: { contextWindow: window }, defaultMaxTokens: 32 }
    }
    async *stream(request) {
      const n = requests.push(request) - 1
      assert.ok(steps[n], `unexpected request ${n}`)
      for (const chunk of await steps[n](request)) yield chunk
    }
  }())
  await mountAgentLoopTestHarness(ctx)
  const start = seed => ctx.agentLoop.createAgent(ctx, {
    sessionId, seed, meta: { cwd: dir }, agentOptions: { provider: 'fixture', model },
    async setup(agentCtx) {
      await ctx.agentPresets.mount(agentCtx, 'raw-mode')
      agentCtx.tools.register(defineTool({ name: 'unrelated_scoped', description: 'Must not be used', parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [text(value)] }, execute() { unrelated++; return 'unreachable' } }))
    },
  })
  const handle = await start()
  return { ctx, dir, archive, agent: handle.agent, handle, start, requests, errors, unrelated: () => unrelated }
}

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64')

async function logged(archive) {
  const files = (await readdir(archive)).filter(name => name.endsWith('.log'))
  const records = await Promise.all(files.map(async name => {
    const [, seq, kind] = /^(\d{4,})-([\w-]+)\.log$/.exec(name)
    const path = join(archive, name)
    const body = await readFile(path, 'utf8')
    return { seq: Number(seq), kind, path, body, callId: body.match(/^Call ID: (.*)$/m)?.[1] }
  }))
  assert.equal(new Set(records.map(record => record.seq)).size, records.length)
  return records.sort((a, b) => a.seq - b.seq)
}

const resultIds = records => records.flatMap(record => record.callId === undefined ? [] : [record.callId])
const notices = request => allText(request.messages.filter(m => m.source.kind === 'raw-mode-archive'))
const imagePath = log => /^\[image\] (.*) \(image\/\w+, \d+x\d+\)$/m.exec(log)?.[1]

test('stale escalation fields cannot override the standing session policy', { timeout: 15_000 }, async t => {
  const command = "Set-Content -LiteralPath marker.txt -Value 'would write'; if ($?) { 'write succeeded' }"
  const f = await fixture(t, [
    () => [shell('denied', command, { sandbox_permissions: 'danger-full-access', justification: 'obsolete request' })],
    () => [shell('read', "Get-Content -LiteralPath README.txt", { sandbox_permissions: 'bogus', justification: null })],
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
  await assert.rejects(readdir(f.archive), { code: 'ENOENT' })
  setSandboxMode(f.agent.session, 'danger-full-access')
  f.agent.followup(user('Write using the new standing policy'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const allowed = f.requests[4].messages.find(m => m.role === 'tool')
  assert.match(allText([allowed]).join(''), /write succeeded/)
  assert.deepEqual(resultIds(await logged(f.archive)), ['denied', 'read'])
  assert.equal((await readFile(join(f.dir, 'marker.txt'), 'utf8')).trim(), 'would write')
})

test('native tools, stable prefixes, long timeout, full spill, images, and replayable folds', { timeout: 25_000 }, async t => {
  const out = "[Console]::Write(('a' * 9000) + '原文'); [Console]::Write([char]27 + '[31mANSI' + [char]27 + '[0m'); [Console]::Error.Write('keep stderr'); exit 7"
  let archivedImage
  const f = await fixture(t, [
    () => [delta('开始'), shell('one', out, { timeout_s: 600, sandbox_permissions: 'require_escalated', justification: 'no wider' })],
    async () => {
      await assert.rejects(readdir(f.archive), { code: 'ENOENT' })
      return [delta('中间'), shell('two', "[Console]::Write('HEAD' + ('界' * 25000) + 'TAIL')")]
    },
    () => [delta('看图'), call('image', 'attach', { path: 'pixel.png' })],
    () => [delta('完成'), call('blocked', 'unrelated_scoped', {})],
    () => [delta('最终回复')],
    async () => {
      const history = await logged(f.archive)
      assert.deepEqual(resultIds(history), ['one', 'two', 'image', 'blocked'])
      assert.ok(history.find(e => e.callId === 'one').body.includes('require_escalated'))
      assert.ok(history.some(e => e.body.includes('keep stderr') && e.body.includes('\x1b[31mANSI')))
      archivedImage = imagePath(history.find(e => e.callId === 'image').body)
      return [delta('第二轮'), call('archived-image', 'attach', { path: archivedImage })]
    },
    () => [delta('重新查看')],
    () => [delta('第三轮')],
  ])
  const { ctx, dir, archive, agent, requests, errors } = f
  const executor = ctx.agentPresets.serviceFor(agent, 'shell')
  assert.equal(executor.resolve({ command: 'x' }).timeoutMs, 120_000)
  assert.equal(executor.resolve({ command: 'x', timeoutMs: 20_000_000 }).timeoutMs, 14_400_000)
  await writeFile(join(dir, 'pixel.png'), pixel)
  const ref = await ctx.attachments.saveImage({ data: pixel, mediaType: 'image/png', name: 'pixel.png' })
  const data = Buffer.from([0xff, 0x00, 0x0d, 0x0a, 0x5c])
  const file = await ctx.attachments.saveFile({ data, name: 'data.dat' })
  const alias = await ctx.attachments.saveFile({ data, name: 'alias.bin' })
  agent.followup(user('第一条 原样  ', [{ type: 'image', attachment: ref }, ...[file, alias].map(attachment => ({ type: 'file', attachment }))]))
  await agent.whenIdle()
  assert.deepEqual(errors, [])
  assert.equal(requests.length, 5)
  const sys = row.config.plugins[0].config.prefix
  for (let i = 0; i < 5; i++) {
    const { messages, tools } = requests[i]
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['attach', 'pwsh'])
    const pwsh = tools.find(tool => tool.name === 'pwsh')
    const native = ctx.tools.get('pwsh', agent)
    assert.deepEqual(Object.keys(pwsh.parameters.properties).sort(), ['command', 'timeout_s'])
    assert.equal(pwsh.description, 'Run PowerShell 7 (-NoProfile, closed stdin). Long outputs are previewed and archived.')
    const { description, ...constraints } = pwsh.parameters.properties.timeout_s
    assert.match(description, /only to override the default of 120 seconds/)
    assert.deepEqual(constraints, { type: 'integer', minimum: 1, maximum: 14400 })
    assert.deepEqual(pwsh.parameters.required, ['command'])
    assert.equal(pwsh.parameters.properties.command.type, native.parameters.properties.command.type)
    assert.deepEqual(messages[0].content, [text(sys)])
    assert.ok(messages.every(m => ['system-prompt', 'user', 'runtime-context', 'model', 'tool'].includes(m.source.kind)))
    if (i > 0) assert.deepEqual(messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages)
  }
  assert.equal(f.unrelated(), 0)
  const inline = allText(requests[1].messages.filter(m => m.role === 'tool')).join('\n')
  assert.match(inline, /原文ANSI[\s\S]*\[stderr\]\nkeep stderr[\s\S]*\[exit code: 7\]$/)
  assert.match(inline, /a{9000}/)
  assert.doesNotMatch(inline, /\x1b|REWRITTEN|bytes omitted|Full tool result/)
  const spill = allText(requests[2].messages).join('\n').match(/\[Full tool result: ([^\r\n]+)\]/g).at(-1).match(/: ([^\r\n]+)\]$/)[1]
  assert.equal(dirname(spill), archive)
  assert.ok((await readFile(spill, 'utf8')).includes(`HEAD${'界'.repeat(25000)}TAIL`))
  assert.match(allText(requests[2].messages).join('\n'), /HEAD.*\n\[\d+ bytes omitted\]\n.*TAIL/)
  const before = await logged(archive)
  assert.deepEqual(resultIds(before), ['two'])
  const stored = Buffer.from((await ctx.attachments.readImage(ref)).data)
  assert.ok(requests[3].messages.some(m => m.role === 'tool' && m.content.some(block => block.type === 'image')))
  await rm(join(dir, 'pixel.png'))
  agent.followup(user('第二条'))
  await agent.whenIdle()
  assert.deepEqual(errors, [])
  assert.deepEqual(allText(requests[5].messages.filter(m => !['runtime-context', 'raw-mode-archive'].includes(m.source.kind))).filter(value => !value.startsWith('[File ')), [sys, '第一条 原样  ', '开始', '中间', '看图', '完成', '最终回复', '第二条'])
  assert.ok(!blocks(requests[5].messages).some(block => ['tool-call', 'reasoning', 'image'].includes(block.type)))
  assert.deepEqual(notices(requests[5]), [`[Earlier tool calls and outputs archived in: ${archive}]`])
  const reread = blocks(requests[6].messages.filter(m => m.toolCallId === 'archived-image')).find(block => block.type === 'image')
  assert.equal(dirname(archivedImage), join(archive, 'files'))
  assert.match(basename(archivedImage), /^[a-f0-9]{64}\.png$/)
  assert.deepEqual(await readFile(archivedImage), stored)
  assert.ok(reread, 'native attach must accept the archived binary after the original is removed')
  assert.deepEqual(Buffer.from((await ctx.attachments.readImage(reread.attachment)).data), stored)
  const history = await logged(archive)
  assert.deepEqual(history.filter(e => before.some(b => b.seq === e.seq)), before)
  const attachments = history.find(e => e.kind === 'user').body
  assert.equal(imagePath(attachments), archivedImage)
  const filePaths = [...attachments.matchAll(/^\[file\] (.*) \(5 bytes; (?:data\.dat|alias\.bin)\)$/gm)].map(match => match[1])
  assert.equal(filePaths.length, 2)
  assert.equal(filePaths[0], filePaths[1])
  assert.match(basename(filePaths[0]), /^[a-f0-9]{64}\.dat$/)
  assert.deepEqual(await readFile(filePaths[0]), data)
  assert.deepEqual((await readdir(join(archive, 'files'))).sort(), [basename(archivedImage), basename(filePaths[0])].sort())
  assert.equal((await readdir(archive)).length, history.length + 1)
  for (const { body } of history) {
    assert.doesNotMatch(body, /\[\/?base64\]|<<<SEQ:|<<<END:/)
    assert.ok(!body.includes(stored.toString('base64')))
  }
  const replay = ctx.sessions.prepare('raw-mode-replay', { seed: agent.session.snapshotEvents() })
  assert.deepEqual(replay.deriveMessages(), agent.session.deriveMessages())
  agent.followup(user('第三条'))
  await agent.whenIdle()
  assert.deepEqual(errors, [])
  const after = await logged(archive)
  assert.deepEqual(after.filter(e => e.callId !== 'archived-image'), history)
  assert.deepEqual(resultIds(after), ['one', 'two', 'image', 'blocked', 'archived-image'])
  assert.deepEqual(notices(requests[7]), notices(requests[5]))
})

test('32 KiB stays inline; both preview paths archive only on truncation', { timeout: 15_000 }, async t => {
  const budget = 32 * 1024
  const fullError = 'error head ' + 'e'.repeat(budget) + ' error tail'
  const f = await fixture(t, [
    () => [shell('exact', `[Console]::Write('x' * ${budget})`)],
    async () => {
      await assert.rejects(readdir(f.archive), { code: 'ENOENT' })
      return [shell('plus-one', `[Console]::Write('y' * ${budget + 1})`)]
    },
    () => [call('long-error', 'attach', { path: 'unused.png' })],
    () => [delta('done')],
  ])
  f.ctx.on('tools/execute', async (exec, next) => exec.callId === 'long-error'
    ? { isError: true, error: { message: 'fixture' }, content: [text(fullError)] }
    : next())
  f.agent.followup(user('check the preview boundary'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const [exact, over, error] = allText(f.requests.at(-1).messages.filter(m => m.role === 'tool'))
  assert.equal(exact, 'x'.repeat(budget))
  const logs = await logged(f.archive)
  assert.deepEqual(resultIds(logs), ['plus-one', 'long-error'])
  for (const [result, log, full] of [[over, logs[0], 'y'.repeat(budget + 1)], [error, logs[1], fullError]]) {
    assert.match(result, /\[\d+ bytes omitted\]/)
    assert.ok(result.includes(`[Full tool result: ${log.path}]`))
    assert.ok(log.body.includes(full))
  }
})

test('provider cache traffic calibrates pressure and a fold starts a fresh series', { timeout: 25_000 }, async t => {
  const sample = (inputTokens, cacheReadTokens = 0, cacheWriteTokens = 0) => ({
    type: 'usage', usage: { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens: 64 },
  })
  const f = await fixture(t, [1, 2, 3, 4, 5, 6].map(n => () => [
    delta(`step ${n}`), shell(`batch-${n}`, `'short result ${n}'`),
    ...(n === 3 || n === 6 ? [sample(20, 7600, 1100)] : n === 2 ? [sample(7900)] : n === 4 ? [] : [sample(300)]),
  ]).concat([() => [delta('finish')], () => [delta('next')]]), 10_000)
  f.agent.followup(user('start'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const ids = request => blocks(request.messages).filter(block => block.type === 'tool-call').map(block => block.id)
  assert.deepEqual(f.requests.slice(1).map(ids), [
    ['batch-1'], ['batch-1', 'batch-2'], ['batch-2', 'batch-3'],
    ['batch-2', 'batch-3', 'batch-4'], ['batch-2', 'batch-3', 'batch-4', 'batch-5'], ['batch-5', 'batch-6'],
  ])
  for (const i of [1, 2, 4, 5]) {
    const prefix = f.requests[i - 1].messages
    assert.deepEqual(f.requests[i].messages.slice(0, prefix.length), prefix)
  }
  assert.deepEqual(allText(f.requests[6].messages).filter(text => text.startsWith('step ')), [1, 2, 3, 4, 5, 6].map(n => `step ${n}`))
  const events = f.agent.session.snapshotEvents()
  assert.equal(events.filter(event => event.type === 'plugin:raw-mode/archive').length, 2)
  assert.equal(events.filter(event => event.type === 'request/header' && event.data.reason === 'series').length, 2)
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.deepEqual(ids(f.requests[7]), [])
  assert.deepEqual(resultIds(await logged(f.archive)), [1, 2, 3, 4, 5, 6].map(n => `batch-${n}`))
})

// High-entropy RGB rows keep the stored PNG large without relying on an external image tool.
function largePng() {
  const dimension = 1100
  let bits = 1
  const stride = 1 + dimension * 3
  const rows = Buffer.alloc(dimension * stride)
  for (let i = 0; i < rows.length; i++) {
    if (i % stride === 0) continue
    bits ^= bits << 13
    bits ^= bits >>> 17
    bits ^= bits << 5
    rows[i] = bits & 255
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(dimension)
  header.writeUInt32BE(dimension, 4)
  header[8] = 8
  header[9] = 2
  const chunk = (type, data) => {
    const bytes = Buffer.alloc(data.length + 12)
    bytes.writeUInt32BE(data.length)
    bytes.write(type, 4)
    data.copy(bytes, 8)
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
    return bytes
  }
  return Buffer.concat([pixel.subarray(0, 8), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

for (const [limit, picture, firstFold] of [['image count', () => pixel, 21], ['image bytes', largePng, 5]]) {
  test(`${limit} safety valve folds only above the threshold and keeps the last two image steps`, { timeout: 25_000 }, async t => {
    const f = await fixture(t, [
      ...Array.from({ length: firstFold + 1 }, (_, i) => () => [delta(`image step ${i}`), call(`picture-${i}`, 'attach', { path: 'image.png' })]),
      () => [delta('finish')],
    ], 1_000_000)
    await writeFile(join(f.dir, 'image.png'), picture())
    f.agent.followup(user('compare the images'))
    await f.agent.whenIdle()
    assert.deepEqual(f.errors, [])
    assert.equal(f.requests.length, firstFold + 2)
    const images = request => blocks(request.messages).filter(block => block.type === 'image')
    const ids = request => request.messages.filter(message => message.role === 'tool').map(message => message.toolCallId)
    for (let i = 1; i < firstFold; i++) {
      const prefix = f.requests[i - 1].messages
      assert.deepEqual(f.requests[i].messages.slice(0, prefix.length), prefix)
      assert.equal(images(f.requests[i]).length, i)
      assert.deepEqual(notices(f.requests[i]), [])
    }
    const storedBytes = images(f.requests[1])[0].attachment.bytes
    assert.ok(storedBytes * (firstFold - 1) <= 16 * 1024 * 1024)
    assert.equal(storedBytes * firstFold > 16 * 1024 * 1024, limit === 'image bytes')
    const folded = f.requests[firstFold], last = f.requests[firstFold + 1]
    assert.deepEqual(ids(folded), [`picture-${firstFold - 2}`, `picture-${firstFold - 1}`])
    assert.equal(images(folded).length, 2)
    assert.equal(notices(folded).length, 1)
    assert.equal(allText(folded.messages).filter(value => value.startsWith('image step ')).length, firstFold)
    assert.deepEqual(last.messages.slice(0, folded.messages.length), folded.messages)
    assert.equal(images(last).length, 3)
    assert.equal(f.agent.session.snapshotEvents().filter(e => e.type === 'request/header' && e.data.reason === 'series').length, 1)
    assert.equal((await logged(f.archive)).length, firstFold - 2)
    assert.equal((await readdir(join(f.archive, 'files'))).length, 1)
  })
}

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
  const command = `
$ErrorActionPreference = 'Stop'
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName = (Get-Process -Id $PID).Path
$start.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}'
$start.WorkingDirectory = (Get-Location).ProviderPath
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$child = [System.Diagnostics.Process]::Start($start)
[Console]::WriteLine('partial output before stop')
$child.WaitForExit()
exit $child.ExitCode
`
  const f = await fixture(t, [() => [delta('before stop'), shell('stop', command),
    call('never-dispatched', 'pwsh', { command: "'should not execute'" }, 2)], () => [delta('after restart')]])
  f.agent.followup(user('start'))
  let child
  for (let i = 0; i < 100 && !child; i++) {
    try { child = JSON.parse(await readFile(join(f.dir, 'child.json'), 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      await delay(50)
    }
  }
  assert.ok(child?.pid, JSON.stringify(f.agent.session.deriveMessages()))
  assert.equal(child.consoleAttached, false)
  const { pid } = child
  process.kill(pid, 0)
  f.agent.cancel({ kind: 'user' })
  await f.agent.whenIdle()
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  await assert.rejects(readdir(f.archive), { code: 'ENOENT' })
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.ok(allText(f.requests[1].messages).includes('before stop'))
  assert.ok(!f.requests[1].messages.some(m => m.role === 'tool'))
  const logs = await logged(f.archive)
  assert.deepEqual(resultIds(logs), ['stop', 'never-dispatched'])
  assert.match(logs[0].body, /partial output before stop/)
  assert.match(logs[1].body, /tool call aborted before dispatch/)
})

test('Start-Process defaults to the shell console and accepts explicit window options', { timeout: 15_000 }, async t => {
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

test('foreground deadlines kill rather than promote; closed stdin and native error behavior', { timeout: 15_000 }, async t => {
  const f = await fixture(t, [
    () => [delta('first'), shell('stdin', "if ([Console]::ReadLine() -eq $null) { 'stdin closed' }; $PSStyle.OutputRendering; [Environment]::GetCommandLineArgs() | Select-Object -First 5")],
    () => [delta('second'), shell('timeout', 'Start-Sleep -Seconds 10', { timeout_s: 1 })],
    () => [delta('third'), shell('exit', "cmd.exe /c exit 9; if ($?) { 'unexpected success' }; \"native=$LASTEXITCODE\"; exit $LASTEXITCODE")],
    () => [delta('fourth'), shell('background', "'must not run'", { run_in_background: true })],
    () => [delta('fifth'), shell('invalid-timeout', "'must not run'", { timeout_s: 1.5 })],
    () => [delta('end')],
  ])
  f.agent.followup(user('check'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const outputs = f.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => allText([m]).join(''))
  assert.match(outputs[0], /stdin closed\r?\nPlainText/)
  assert.match(outputs[0], /^-NoProfile\r?$/im)
  assert.match(outputs[1], /\[timed out after 1000ms\]/)
  assert.doesNotMatch(outputs[1], /moved to background/)
  assert.match(outputs[2], /native=9\r?\n+\[exit code: 9\]/)
  assert.doesNotMatch(outputs[2], /NativeCommandExitException|unexpected success/)
  assert.match(outputs[3], /run_in_background is disabled/)
  assert.match(outputs[4], /timeout_s must be an integer from 1 to 14400 seconds/)
  await assert.rejects(readdir(f.archive), { code: 'ENOENT' })
})

test('cold replay reuses atomic step logs; directory search finds unescaped UTF-8 output', { timeout: 20_000 }, async t => {
  const multiline = String.raw`1..6500 | ForEach-Object { "行 $_" }; '<literal>'; '\raw\path'; `
    + '[Console]::Write("尾`r`n")'
  const f = await fixture(t, [
    () => [delta('before'), shell('before', multiline)],
    () => [delta('turn one')],
    () => [delta('middle'), shell('middle', "'2'.PadRight(38000, 'x')"),
      call('unfolded', 'pwsh', { command: "'recovered from the journal'" }, 2)],
    () => [delta('turn two')],
    () => [delta('turn three')],
  ])
  f.agent.followup(user('one'))
  await f.agent.whenIdle()
  f.agent.followup(user('two'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const before = await logged(f.archive)
  const log = before.find(e => e.callId === 'before')
  const middle = before.find(e => e.callId === 'middle')
  const { body: output } = log
  assert.ok(output.includes(multiline))
  assert.match(output, /行 3499\r?\n行 3500\r?\n行 3501/)
  assert.ok(Buffer.byteLength(output) > 40 * 1024)
  assert.ok(!allText(f.requests[1].messages).some(text => text.includes('行 3500')))
  const lines = execFileSync('rg', ['-n', '-C', '1', '-g', '*.log', '--', '^行 3500\r?$', f.archive], { encoding: 'utf8' })
  assert.equal(lines.trim().split('\n').length, 3)
  assert.match(lines, /\d+:行 3500/)
  assert.match(output, /^<literal>\r?$/m)
  assert.match(output, /^\\raw\\path\r?$/m)
  assert.ok(output.includes('尾\r\n'))
  assert.doesNotMatch(output, /<<<SEQ:|<<<END:/)
  // Simulate failing just after rename, before recording the second log path.
  const seed = f.agent.session.snapshotEvents().map(event => event.type === 'plugin:raw-mode/log' && event.data.path === middle.path
    ? { ...event, type: 'plugin:raw-mode/test-ignored' } : event)
  const surface = f.agent.session.deriveMessages()
  const lastWrite = new Date('2024-01-02T03:04:05Z')
  await utimes(middle.path, lastWrite, lastWrite)
  await f.handle.dispose()
  const restored = await f.start(seed)
  assert.deepEqual(restored.agent.session.deriveMessages(), surface)
  restored.agent.followup(user('three'))
  await restored.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.deepEqual(allText(f.requests[4].messages).slice(-4), ['two', 'middle', 'turn two', 'three'])
  assert.deepEqual(resultIds(before), ['before', 'middle'])
  const after = await logged(f.archive)
  assert.deepEqual(after.slice(0, -1), before)
  assert.equal(after.at(-1).callId, 'unfolded')
  assert.match(after.at(-1).body, /\nrecovered from the journal\r?\n/)
  assert.equal((await stat(middle.path)).mtimeMs, +lastWrite)
  assert.equal(notices(f.requests[4]).length, 1)
})

test('changing workspaces does not change the temporary session archive', { timeout: 20_000 }, async t => {
  const f = await fixture(t, [
    () => [shell('initial', 'Get-Content -LiteralPath where.txt')], () => [delta('first answer')],
    () => [shell('moved', 'Get-Content -LiteralPath where.txt')], () => [delta('second answer')],
    () => [delta('third answer')],
  ])
  const nextWorkspace = join(f.dir, 'another workspace')
  await mkdir(nextWorkspace)
  await writeFile(join(f.dir, 'where.txt'), 'from the original workspace')
  await writeFile(join(nextWorkspace, 'where.txt'), 'from the new workspace')
  f.agent.followup(user('one'))
  await f.agent.whenIdle()
  await assert.rejects(readdir(f.archive), { code: 'ENOENT' })
  await f.ctx.workingDirectory.set(f.agent, nextWorkspace)
  f.agent.followup(user('two'))
  await f.agent.whenIdle()
  const original = await logged(f.archive)
  assert.deepEqual(resultIds(original), ['initial'])
  assert.match(original[0].body, /from the original workspace/)
  assert.deepEqual(notices(f.requests[2]), [`[Earlier tool calls and outputs archived in: ${f.archive}]`])
  f.agent.followup(user('three'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const logs = await logged(f.archive)
  assert.deepEqual(resultIds(logs), ['initial', 'moved'])
  assert.deepEqual(logs[0], original[0])
  assert.match(logs[1].body, /from the new workspace/)
  assert.deepEqual(notices(f.requests[4]), notices(f.requests[2]))
  for (const workspace of [f.dir, nextWorkspace]) {
    await assert.rejects(readdir(join(workspace, '.archived_context')), { code: 'ENOENT' })
  }
})

test('one model step can batch native pwsh calls, but DSH runs them in order', { timeout: 15_000 }, async t => {
  const f = await fixture(t, [() => [
    shell('first', "Start-Sleep -Milliseconds 400; Set-Content -LiteralPath batch.txt -Value 'first'; 'first done'"),
    call('second', 'pwsh', { command: "(Get-Content -LiteralPath batch.txt) + ' then second'; Set-Content -LiteralPath batch.txt -Value 'second'" }, 2),
    call('third', 'pwsh', { command: "(Get-Content -LiteralPath batch.txt) + ' then third'" }, 3),
  ], () => [delta('done')]])
  assert.equal(f.ctx.agentLoop.config.maxParallelToolCalls.get(), 10)
  assert.equal(f.ctx.tools.get('pwsh', f.agent).isConcurrencySafe, undefined)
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
      name: 'pwsh', arguments: JSON.stringify({ command: "'wire fixture'" }),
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
  assert.deepEqual(wire[0].tools.map(tool => tool.function.name), ['pwsh'])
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

async function responsesFixture(t, outputFor, model = 'fixture') {
  const wire = [], files = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    if (req.url !== '/v1/responses') {
      files.push({ url: req.url, method: req.method, headers: req.headers, body })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'file-example', deleted: req.method === 'DELETE' }))
      return
    }
    const n = wire.push(JSON.parse(body.toString()))
    const output = outputFor(n)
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
  const f = await fixture(t, [], 100_000, `http://127.0.0.1:${server.address().port}/v1`, 'openai-responses', model)
  return { ...f, wire, files }
}

test('Responses replays signed whitespace, reasoning and paired tool results until the next turn', { timeout: 15_000 }, async t => {
  const message = (id, value, phase = 'commentary') => ({
    id, type: 'message', role: 'assistant', status: 'completed', phase,
    content: [{ type: 'output_text', text: value, annotations: [] }],
  })
  const space = message('msg_space', ' ')
  const zeroWidth = message('msg_zero_width', '\u200b')
  const reasoning = {
    id: 'rs_fixture', type: 'reasoning', encrypted_content: 'fixture-encrypted-content',
    summary: [{ type: 'summary_text', text: 'Use PowerShell for the fixture.' }],
  }
  const tool = {
    id: 'fc_fixture', type: 'function_call', call_id: 'call_fixture', name: 'pwsh', status: 'completed',
    arguments: JSON.stringify({ command: "'responses fixture'" }),
  }
  const { wire, ...f } = await responsesFixture(t, n => n === 1
    ? [space, zeroWidth, reasoning, tool] : [message(`msg_done_${n}`, `reply ${n}`, 'final_answer')])
  f.agent.followup(user('start'))
  await f.agent.whenIdle()
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(wire.length, 3)
  assert.deepEqual(wire[0].tools.map(tool => tool.name), ['pwsh'])
  const pwsh = wire[0].tools.find(tool => tool.name === 'pwsh')
  assert.deepEqual(Object.keys(pwsh.parameters.properties).sort(), ['command', 'timeout_s'])
  assert.deepEqual(pwsh.parameters.required, ['command'])
  const { description: _description, ...timeout } = pwsh.parameters.properties.timeout_s
  assert.deepEqual(timeout, { type: 'integer', minimum: 1, maximum: 14400 })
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

function wav(seconds = 1, channels = 1, bits = 8) {
  const frame = channels * bits / 8
  const size = seconds * 8000 * frame
  const data = Buffer.alloc(44 + size)
  data.write('RIFF')
  data.writeUInt32LE(36 + size, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(channels, 22)
  data.writeUInt32LE(8000, 24)
  data.writeUInt32LE(8000 * frame, 28)
  data.writeUInt16LE(frame, 32)
  data.writeUInt16LE(bits, 34)
  data.write('data', 36)
  data.writeUInt32LE(size, 40)
  return data
}

const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex')
const mediaCall = (n, path) => ({
  id: `fc_${n}`, type: 'function_call', call_id: `call_${n}`, name: 'attach', status: 'completed',
  arguments: JSON.stringify({ path }),
})
const done = { id: 'msg_done', type: 'message', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'done', annotations: [] }] }

test('Responses: signature detection, native media, stable replay and per-session Files cleanup', async t => {
  const names = ['picture.wav', 'sound.mp4', 'movie', 'movie']
  const f = await responsesFixture(t, n => n <= names.length ? [mediaCall(n, names[n - 1])] : [done], 'gpt-6.3-astra')
  for (const [i, bytes] of [pixel, wav(), mp4].entries()) await writeFile(join(f.dir, names[i]), bytes)
  f.agent.followup(user('inspect'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(f.wire.length, 5, JSON.stringify(f.agent.session.snapshotEvents().slice(-3)))
  for (const { tools } of f.wire) {
    assert.deepEqual(tools.filter(t => t.type !== 'function'), [{ type: 'video_read', execution: 'server' }])
    const tool = tools.find(t => t.name === 'attach')
    assert.match(tool.description, /image.*audio.*video/)
    assert.deepEqual(tool.parameters.required, ['path'])
    assert.deepEqual(Object.keys(tool.parameters.properties), ['path'])
    assert.equal(tool.parameters.additionalProperties, false)
  }
  const input = f.wire.at(-1).input
  const image = input.find(i => i.type === 'function_call_output' && i.call_id === 'call_1')
  assert.match(image.output.find(p => p.type === 'input_image').image_url, /^data:image\/png;base64,/)
  const parts = input.filter(i => i.role === 'user').flatMap(i => i.content).filter(p => p.type !== 'input_text')
  const video = { type: 'input_video_reference', execution: 'server', file_id: 'file-example' }
  assert.deepEqual(parts, [{ type: 'input_audio', audio_url: `data:audio/wav;base64,${wav().toString('base64')}` }, video, video])
  for (const request of f.wire) assert.deepEqual(request.input, input.slice(0, request.input.length))
  assert.equal(f.files.length, 1)
  const [upload] = f.files
  assert.equal(upload.url, '/v1/files')
  assert.equal(upload.method, 'POST')
  assert.equal(upload.headers.authorization, 'Bearer test-only-local-key')
  assert.match(upload.headers['content-type'], /^multipart\/form-data;/)
  assert.match(upload.body.toString(), /name="purpose"\r\n\r\nuser_data/)
  assert.ok(upload.body.includes(mp4))
  const journal = JSON.stringify(f.agent.session.snapshotEvents())
  assert.doesNotMatch(journal, /file-example|test-only-local-key|data:audio/)
  assert.deepEqual((await f.ctx.llm.resolveModelInfo('fixture', 'gpt-6.3-astra')).inputModalities, ['text'])
  f.agent.model.select({ provider: 'fixture', model: 'vision' })
  f.agent.followup(user('fold'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const last = f.wire.at(-1)
  assert.equal(last.model, 'vision')
  assert.ok(last.tools.every(tool => tool.type === 'function'))
  assert.match(last.tools.find(tool => tool.name === 'attach').description, /image/)
  assert.doesNotMatch(JSON.stringify(last), /file-example|input_audio|video_read|audio \/ video/)
  assert.ok((await readdir(join(f.archive, 'files'))).some(name => name.endsWith('.mp4')))
  await f.handle.dispose()
  for (let i = 0; f.files.length < 2 && i < 100; i++) await delay(10)
  assert.deepEqual(f.files.map(r => [r.method, r.url]), [['POST', '/v1/files'], ['DELETE', '/v1/files/file-example']])
  assert.equal(f.files[1].headers.authorization, upload.headers.authorization)
})

test('attach follows model changes, excludes unsupported input locally and rejects extra arguments', async t => {
  const f = await fixture(t, [
    () => [call('bad', 'attach', { path: 'pixel.png' })],
    () => [call('extra', 'attach', { path: 'pixel.png', fps: 1 })],
    () => [call('unknown', 'attach', { path: 'invalid.png' })],
    () => [delta('stop')], () => [delta('text')], () => [delta('audio')],
  ])
  await writeFile(join(f.dir, 'pixel.png'), wav())
  await writeFile(join(f.dir, 'invalid.png'), 'text')
  for (const model of ['fixture', 'text', 'sound']) {
    f.agent.model.select({ provider: 'fixture', model })
    f.agent.followup(user('test'))
    await f.agent.whenIdle()
  }
  assert.deepEqual(f.errors, [])
  const attach = n => f.requests[n].tools.find(t => t.name === 'attach')
  assert.match(attach(0).description, /image/)
  assert.doesNotMatch(attach(0).description, /audio|video/)
  assert.equal(attach(4), undefined)
  assert.match(attach(5).description, /audio/)
  assert.doesNotMatch(attach(5).description, /image|video/)
  const results = f.requests[3].messages.filter(m => m.role === 'tool')
  assert.ok(results.every(m => m.isError))
  const errors = allText(results)
  assert.match(errors[0], /does not support audio.*pwsh/)
  assert.match(errors[1], /only a non-empty path/)
  assert.match(errors[2], /Unsupported file format/)
})

test('audio allows the exact duration and cumulative decoded byte bounds', () => {
  const limit = 64 * 1024 * 1024
  const format = { duration: 1200, sampleRate: 8000, numberOfChannels: 1, bitsPerSample: 16 }
  assert.equal(decodedBytes(format), 19200000)
  assert.throws(() => decodedBytes({ ...format, duration: 1200.001 }), /20 minutes/)
  const exact = { ...format, sampleRate: 32768, duration: 1024 }
  assert.equal(decodedBytes(exact), limit)
  assert.throws(() => decodedBytes(exact, 1), /64 MiB/)
  assert.throws(() => decodedBytes({ ...exact, numberOfChannels: 2 }), /64 MiB/)
})

test('audio budget includes retained calls from the same batch, resets after fold and fails before dispatch', async t => {
  const f = await fixture(t, [
    () => [call('first', 'attach', { path: 'sound' }, 0), call('second', 'attach', { path: 'sound' }, 1)],
    () => [call('over', 'attach', { path: 'long' })],
    () => [delta('stop')],
    () => [call('again', 'attach', { path: 'sound' })],
    () => [delta('done')],
  ], 100_000, undefined, undefined, 'sound')
  await writeFile(join(f.dir, 'sound'), wav(600, 2, 32))
  await writeFile(join(f.dir, 'long'), wav(1201))
  f.agent.followup(user('compare'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const results = f.requests[2].messages.filter(m => m.role === 'tool')
  assert.equal(results[0].content[0].type, 'audio')
  assert.equal(results[0].content[0].decodedBytes, 38400000)
  assert.match(results[1].content[0].text, /64 MiB/)
  assert.match(results[2].content[0].text, /20 minutes/)
  f.agent.followup(user('retry'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(blocks(f.requests.at(-1).messages).filter(b => b.type === 'audio').length, 1)
})

test('plugin teardown waits for an in-flight upload, retries failed uploads and deletes once', async t => {
  const calls = []
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const server = createServer(async (req, res) => {
    req.resume()
    calls.push([req.method, req.url])
    if (calls.length === 1) { res.writeHead(503); res.end(); return }
    started.resolve()
    await release.promise
    res.end(JSON.stringify({ id: 'file-unload' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const session = { id: 'live' }
  const files = new TemporaryFiles({
    sessions: { get: () => session },
    attachments: { fileHostPath() {}, async *readFileStream() { yield mp4 } },
  })
  const model = { provider: 'fixture', baseUrl: `http://127.0.0.1:${server.address().port}/v1/` }
  const ref = { name: 'video.mp4', attachmentId: 'fixture' }
  const upload = () => files.get(session, ref, 'video/mp4', model, new Headers())
  await assert.rejects(upload(), /503/)
  const pending = upload()
  await started.promise
  const unloading = files.dispose()
  release.resolve()
  assert.equal(await pending, 'file-unload')
  await unloading
  await files.close(session)
  await assert.rejects(upload(), /closed/)
  assert.deepEqual(calls, [['POST', '/v1/files'], ['POST', '/v1/files'], ['DELETE', '/v1/files/file-unload']])
})

test('Responses uses an input_audio file ID when base64 would exceed the data URL limit', async t => {
  const f = await responsesFixture(t, n => n === 1 ? [mediaCall(n, 'recording')] : [done], 'gpt-6.3-astra')
  await writeFile(join(f.dir, 'recording'), wav(640, 2, 32))
  f.agent.followup(user('listen'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(f.files.length, 1)
  assert.ok(f.files[0].body.includes('Content-Type: audio/wav'))
  assert.deepEqual(f.wire[1].input.at(-1), { role: 'user', content: [{ type: 'input_audio', file_id: 'file-example' }] })
  await f.handle.dispose()
  for (let i = 0; f.files.length < 2 && i < 100; i++) await delay(10)
  assert.equal(f.files[1]?.method, 'DELETE')
})
