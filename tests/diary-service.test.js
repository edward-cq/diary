import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { DiaryError, DiaryService } from '../src/host/diary-service.js'
import {
  diariesDir,
  draftsDir,
  findEntryRecord,
  loadSessionRecords,
  parseRecord,
  recordContentEquals,
} from '../src/host/storage.js'
import {
  assistantMessageEvent,
  deferred,
  fakeLlm,
  makeFakeAgent,
  makeFakeSession,
  userMessageEvent,
} from './support/fixtures.js'

const DEFAULT_EVENTS = [
  { type: 'system/message', seq: 1, data: { message: { content: [{ type: 'text', text: '系统提示' }] } } },
  userMessageEvent(2, '帮我做一个复盘插件'),
  userMessageEvent(3, '计划任务注入的上下文', { kind: 'schedule' }),
  assistantMessageEvent(4, [
    { type: 'reasoning', text: '内部思考' },
    { type: 'text', text: '好的，已经完成核心闭环。' },
    { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
  ]),
  { type: 'tool/result', seq: 5, data: { message: { content: [{ type: 'text', text: '工具输出' }] } } },
  assistantMessageEvent(6, '下一步可以加日志列表。'),
]

async function listEntryFiles(home) {
  const files = []
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.md')) files.push(full)
    }
  }
  await walk(diariesDir(home))
  return files
}

async function waitForIdle(service, sessionId) {
  const job = service.runtime.get(sessionId)?.job
  if (job?.promise) await job.promise
}

function defaultSummary(args) {
  args.onProgress?.({ stage: 'generating', current: 1, total: 1, message: '正在生成复盘日志…' })
  const watermark = args.messages.reduce((max, message) => (typeof message.seq === 'number' && message.seq > max ? message.seq : max), 0)
  return {
    title: args.lockedTitle ?? '生成的复盘',
    body: '## 概述\n测试概述\n\n## 关键进展\n- 测试进展\n\n## 结论 / 决定\n无\n\n## 待办 / 未决\n无\n',
    messageWatermark: watermark,
    chunks: 1,
  }
}

async function setup(options = {}) {
  const home = options.home ?? await mkdtemp(path.join(os.tmpdir(), 'dsh-diary-service-'))
  const events = options.events ?? DEFAULT_EVENTS
  const session = makeFakeSession({ id: options.sessionId ?? 'session-test', cwd: '/tmp/workspace', events })
  let agent = options.noSelection ? makeFakeAgent(session, undefined) : makeFakeAgent(session, options.selection ?? { provider: 'fake', model: 'fake-model' })
  if (options.noSelection) agent.model.current = () => undefined

  let nowMs = Date.parse('2026-12-25T00:00:00.000Z')
  const now = () => {
    nowMs += 1000
    return new Date(nowMs)
  }
  const llm = options.llm ?? fakeLlm(() => JSON.stringify({
    title: '模型生成的标题',
    body: '## 概述\n模型概述\n\n## 关键进展\n- 模型进展\n\n## 结论 / 决定\n无\n\n## 待办 / 未决\n无\n',
  }))
  const calls = []
  const summarize = options.useDefaultSummarize
    ? undefined
    : async (args) => {
      calls.push(args)
      return (options.summarize ?? defaultSummary)(args)
    }
  const service = new DiaryService({
    dshHome: home,
    getSession: (id) => (id === session.id ? session : undefined),
    getAgent: (id) => (id === session.id ? agent : undefined),
    getLlm: () => llm,
    summarize,
    now,
    config: options.config,
  })
  return {
    home,
    session,
    service,
    llm,
    calls,
    agent,
    setAgentSelection(selection) {
      agent = makeFakeAgent(session, selection)
    },
    async cleanup(removeHome = true) {
      service.dispose()
      if (removeHome) await rm(home, { recursive: true, force: true })
    },
  }
}

test('handleCommand backfills a draft, then save persists one entry and repeats do not regenerate', async () => {
  const gate = deferred()
  const started = deferred()
  const env = await setup({
    summarize: async (args) => {
      args.onProgress?.({ stage: 'generating', current: 1, total: 1, message: '正在生成复盘日志…' })
      started.resolve(args)
      await gate.promise
      return defaultSummary(args)
    },
  })
  try {
    const result = await env.service.handleCommand({ agent: env.agent }, '')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /正在根据当前会话生成/)
    assert.equal(env.service.runtime.get(env.session.id).requestedOpen, true)

    const summarizeArgs = await started.promise
    assert.deepEqual(summarizeArgs.messages.map((message) => message.role), ['user', 'assistant', 'assistant'])
    assert.ok(summarizeArgs.messages.every((message) => !message.text.includes('系统提示') && !message.text.includes('内部思考') && !message.text.includes('工具输出') && !message.text.includes('计划任务')))
    assert.equal(summarizeArgs.selection.provider, 'fake')
    assert.equal(summarizeArgs.selection.model, 'fake-model')

    const generating = await env.service.getState(env.session.id)
    assert.equal(generating.status, 'generating')
    assert.equal(generating.open, true)
    assert.equal(generating.generating, true)
    assert.equal(generating.content, null)
    assert.equal(generating.dirty, false)
    assert.equal(generating.progress.stage, 'generating')

    gate.resolve()
    await waitForIdle(env.service, env.session.id)
    const draftState = await env.service.getState(env.session.id)
    assert.equal(draftState.status, 'draft')
    assert.equal(draftState.open, true)
    assert.equal(draftState.dirty, true)
    assert.equal(draftState.file, null)
    assert.equal(draftState.content.title, '生成的复盘')
    assert.equal(draftState.content.titleLocked, false)
    assert.equal(draftState.content.messageWatermark, 6)
    assert.equal(draftState.content.workspace, '/tmp/workspace')
    assert.equal(draftState.content.body, defaultSummary({ messages: [], onProgress: undefined }).body)
    assert.equal(await listEntryFiles(env.home).then((files) => files.length), 0)
    const draftRecord = parseRecord(await readFile(path.join(draftsDir(env.home), `${env.session.id}.md`), 'utf8'))
    assert.equal(draftRecord.meta.recording, false)
    assert.equal(draftRecord.meta.mode, 'manual')
    assert.equal(draftRecord.meta.template, 'retrospective-v1')
    assert.equal(draftRecord.meta.schemaVersion, 1)

    const before = env.calls.length
    const reopened = await env.service.handleCommand({ agent: env.agent }, '')
    assert.equal(reopened.kind, 'success')
    assert.equal(reopened.text, '已打开复盘日志。')
    assert.equal(env.calls.length, before)

    const saved = await env.service.save(env.session.id, {
      title: '生成的复盘',
      body: '## 概述\n保存后的内容\n',
      titleLocked: false,
    })
    assert.equal(saved.status, 'saved')
    assert.equal(saved.open, true)
    assert.equal(saved.dirty, false)
    assert.match(saved.file, /diaries[\\/]2026[\\/]12[\\/]2026-12-25-.*-[a-z0-9]{8}\.md$/)
    assert.equal(saved.content.title, '生成的复盘')
    assert.equal(saved.content.body, '## 概述\n保存后的内容\n')
    assert.equal(saved.content.id, draftState.content.id)
    assert.equal(saved.content.titleLocked, false)
    assert.equal((await env.service.getState(env.session.id)).draftFile, null)

    const entry = await findEntryRecord(env.home, env.session.id)
    assert.equal(entry.file, saved.file)
    assert.equal(entry.meta.id, draftState.content.id)
    assert.equal(entry.meta.messageWatermark, 6)
    assert.equal(entry.meta.workspace, '/tmp/workspace')
    assert.equal(entry.body, '## 概述\n保存后的内容\n')
    assert.equal(await listEntryFiles(env.home).then((files) => files.length), 1)

    const closed = await env.service.cancel(env.session.id)
    assert.equal(closed.open, false)
    assert.equal(closed.status, 'saved')
    assert.equal(closed.dirty, false)
    assert.equal(closed.file, saved.file)
    assert.equal((await env.service.getState(env.session.id)).content.title, '生成的复盘')

    const reopenedEntry = await env.service.handleCommand({ agent: env.agent }, '')
    assert.equal(reopenedEntry.text, '已打开复盘日志。')
    const reopenedState = await env.service.getState(env.session.id)
    assert.equal(reopenedState.open, true)
    assert.equal(reopenedState.status, 'saved')
    assert.equal(env.calls.length, before)
  } finally {
    await env.cleanup()
  }
})

test('save updates the same entry, title edit locks it, and draft edits can be discarded or reverted', async () => {
  const env = await setup({
    summarize: async (args) => ({ ...defaultSummary(args), title: '原始标题' }),
  })
  try {
    await env.service.handleCommand({ agent: env.agent }, '')
    await waitForIdle(env.service, env.session.id)
    const first = await env.service.save(env.session.id, { title: '原始标题', body: '第一版正文', titleLocked: false })
    const firstId = first.content.id
    const firstCreatedAt = first.content.createdAt
    const firstFile = first.file
    assert.equal(first.content.titleLocked, false)

    // Same title, new body: updates in place, title stays unlocked.
    const second = await env.service.save(env.session.id, { title: '原始标题', body: '第二版正文', titleLocked: false })
    assert.equal(second.file, firstFile)
    assert.equal(second.content.id, firstId)
    assert.equal(second.content.createdAt, firstCreatedAt)
    assert.equal(second.content.titleLocked, false)
    assert.equal(second.content.body, '第二版正文')
    assert.equal(second.content.updatedAt > first.content.updatedAt, true)
    assert.equal((await listEntryFiles(env.home)).length, 1)

    // Saved entry + pending edits in a draft.
    const edited = await env.service.updateDraft(env.session.id, { title: '原始标题', body: '第三版草稿正文', titleLocked: false })
    assert.equal(edited.status, 'draft')
    assert.equal(edited.dirty, true)
    assert.equal(edited.open, true)
    assert.equal(edited.content.body, '第三版草稿正文')
    const onDiskBeforeCancel = await findEntryRecord(env.home, env.session.id)
    assert.equal(onDiskBeforeCancel.body, '第二版正文')

    // Cancel with pending edits: draft discarded, saved entry untouched, panel closed.
    const cancelled = await env.service.cancel(env.session.id)
    assert.equal(cancelled.open, false)
    assert.equal(cancelled.status, 'saved')
    assert.equal(cancelled.dirty, false)
    assert.equal(cancelled.content.body, '第二版正文')
    const records = await loadSessionRecords(env.home, env.session.id)
    assert.equal(records.draft, undefined)
    assert.equal(records.entry.body, '第二版正文')

    // Re-open and edit, then revert exactly back to saved content: draft disappears.
    await env.service.open(env.session.id)
    const dirtyDraft = await env.service.updateDraft(env.session.id, { title: '原始标题', body: '临时修改', titleLocked: false })
    assert.equal(dirtyDraft.dirty, true)
    const reverted = await env.service.updateDraft(env.session.id, { title: '原始标题', body: '第二版正文', titleLocked: false })
    assert.equal(reverted.dirty, false)
    assert.equal(reverted.status, 'saved')
    assert.equal(reverted.draftFile, null)
    assert.equal((await loadSessionRecords(env.home, env.session.id)).draft, undefined)

    // Changing the title locks it; no further save changes the lock.
    const retitled = await env.service.updateDraft(env.session.id, { title: '新标题', body: '第二版正文', titleLocked: false })
    assert.equal(retitled.content.titleLocked, true)
    const savedNewTitle = await env.service.save(env.session.id, { title: '新标题', body: '第二版正文', titleLocked: false })
    assert.equal(savedNewTitle.file, firstFile)
    assert.equal(savedNewTitle.content.titleLocked, true)
    const savedAgain = await env.service.save(env.session.id, { title: '新标题', body: '再次更新', titleLocked: false })
    assert.equal(savedAgain.content.titleLocked, true)
    assert.equal(savedAgain.file, firstFile)
    assert.equal((await listEntryFiles(env.home)).length, 1)
  } finally {
    await env.cleanup()
  }
})

test('cancel stops an in-flight generation without resurrecting the draft', async () => {
  const gate = deferred()
  const started = deferred()
  const env = await setup({
    summarize: async (args) => {
      started.resolve(args)
      await gate.promise // deliberately ignores the abort signal
      return defaultSummary(args)
    },
  })
  try {
    await env.service.handleCommand({ agent: env.agent }, '')
    const args = await started.promise
    const jobPromise = env.service.runtime.get(env.session.id).job.promise
    const cancelled = await env.service.cancel(env.session.id)
    assert.equal(args.signal.aborted, true)
    assert.equal(cancelled.open, false)
    assert.equal(cancelled.status, 'none')

    gate.resolve()
    await jobPromise
    await new Promise((resolve) => setTimeout(resolve, 20))
    const state = await env.service.getState(env.session.id)
    assert.equal(state.status, 'none')
    assert.equal(state.open, false)
    assert.equal(state.content, null)
    assert.equal(state.error, null)
    assert.equal((await loadSessionRecords(env.home, env.session.id)).draft, undefined)
    assert.equal((await listEntryFiles(env.home)).length, 0)

    // Draft-only cancel: generated draft is removed and the panel closes.
    const env2 = await setup()
    try {
      await env2.service.handleCommand({ agent: env2.agent }, '')
      await waitForIdle(env2.service, env2.session.id)
      assert.equal((await env2.service.getState(env2.session.id)).status, 'draft')
      const after = await env2.service.cancel(env2.session.id)
      assert.equal(after.open, false)
      assert.equal(after.status, 'none')
      assert.equal(after.content, null)
      assert.equal((await loadSessionRecords(env2.home, env2.session.id)).draft, undefined)
    } finally {
      await env2.cleanup()
    }
  } finally {
    await env.cleanup()
  }
})

test('rebuild asks for confirmation, preserves a locked title, and keeps the saved entry until saved', async () => {
  const env = await setup()
  try {
    await env.service.handleCommand({ agent: env.agent }, '')
    await waitForIdle(env.service, env.session.id)
    const first = await env.service.save(env.session.id, { title: '锁定的标题', body: '旧正文', titleLocked: true })
    const callsBefore = env.calls.length

    const requested = await env.service.handleCommand({ agent: env.agent }, ' rebuild ')
    assert.equal(requested.kind, 'success')
    assert.match(requested.text, /确认重新生成/)
    assert.equal(env.calls.length, callsBefore)
    const pending = await env.service.getState(env.session.id)
    assert.equal(pending.pendingRebuild, true)
    assert.equal(pending.open, true)
    assert.equal(pending.status, 'saved')

    const dismissed = await env.service.dismissRebuild(env.session.id)
    assert.equal(dismissed.pendingRebuild, false)
    assert.equal(env.calls.length, callsBefore)

    await env.service.requestRebuild(env.session.id)
    const rebuilding = await env.service.rebuild(env.session.id)
    assert.equal(rebuilding.pendingRebuild, false)
    assert.equal(rebuilding.generating, true)
    await waitForIdle(env.service, env.session.id)

    const rebuildArgs = env.calls.at(-1)
    assert.equal(rebuildArgs.lockedTitle, '锁定的标题')
    const afterRebuild = await env.service.getState(env.session.id)
    assert.equal(afterRebuild.status, 'draft')
    assert.equal(afterRebuild.dirty, true)
    assert.equal(afterRebuild.content.title, '锁定的标题')
    assert.equal(afterRebuild.content.titleLocked, true)
    assert.notEqual(afterRebuild.content.body, '旧正文')
    // Saved file is unchanged until the user saves.
    assert.equal((await findEntryRecord(env.home, env.session.id)).body, '旧正文')
    assert.equal(afterRebuild.file, first.file)

    const saved = await env.service.save(env.session.id, {
      title: afterRebuild.content.title,
      body: afterRebuild.content.body,
      titleLocked: afterRebuild.content.titleLocked,
    })
    assert.equal(saved.file, first.file)
    assert.equal(saved.content.id, first.content.id)
    assert.equal(saved.content.titleLocked, true)
    assert.equal(saved.content.title, '锁定的标题')
    assert.notEqual(saved.content.body, '旧正文')
    assert.equal((await listEntryFiles(env.home)).length, 1)
  } finally {
    await env.cleanup()
  }
})

test('rebuild of an unlocked title adopts the generated title without locking it on body edits', async () => {
  let generatedTitle = '旧标题'
  const env = await setup({
    summarize: async (args) => ({
      ...defaultSummary(args),
      title: generatedTitle,
      body: generatedTitle === '旧标题' ? '## 概述\n旧正文\n' : '## 概述\n重生成正文\n',
    }),
  })
  try {
    await env.service.handleCommand({ agent: env.agent }, '')
    await waitForIdle(env.service, env.session.id)
    const first = await env.service.save(env.session.id, { title: '旧标题', body: '旧正文', titleLocked: false })
    assert.equal(first.content.title, '旧标题')
    assert.equal(first.content.titleLocked, false)

    generatedTitle = '新标题'
    await env.service.rebuild(env.session.id)
    await waitForIdle(env.service, env.session.id)
    const rebuilt = await env.service.getState(env.session.id)
    assert.equal(rebuilt.content.title, '新标题')
    assert.equal(rebuilt.content.titleLocked, false)

    // Editing the body of the rebuild draft must not lock the generated title.
    const edited = await env.service.updateDraft(env.session.id, {
      title: rebuilt.content.title,
      body: '## 概述\n用户改了一下正文\n',
      titleLocked: false,
    })
    assert.equal(edited.content.titleLocked, false)
    const saved = await env.service.save(env.session.id, {
      title: edited.content.title,
      body: edited.content.body,
      titleLocked: false,
    })
    assert.equal(saved.content.title, '新标题')
    assert.equal(saved.content.titleLocked, false)
    assert.equal(saved.file, first.file)
    assert.equal(saved.content.body, '## 概述\n用户改了一下正文\n')
  } finally {
    await env.cleanup()
  }
})

test('rebuild command without existing content starts generation directly', async () => {
  const env = await setup()
  try {
    const result = await env.service.handleCommand({ agent: env.agent }, 'rebuild')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /正在根据当前会话生成/)
    await waitForIdle(env.service, env.session.id)
    const state = await env.service.getState(env.session.id)
    assert.equal(state.status, 'draft')
    assert.equal(state.pendingRebuild, false)
    assert.equal(state.content.title, '生成的复盘')
    assert.equal(env.calls.length, 1)
  } finally {
    await env.cleanup()
  }
})

test('missing visible messages and missing model are reported before any job starts', async () => {
  const env = await setup({ events: [userMessageEvent(1, '注入内容', { kind: 'schedule' })] })
  try {
    const result = await env.service.handleCommand({ agent: env.agent }, '')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /没有可总结的可见对话/)
    const state = await env.service.getState(env.session.id)
    assert.equal(state.status, 'none')
    assert.equal(state.open, false)
    assert.equal(state.error, null)
  } finally {
    await env.cleanup()
  }

  const env2 = await setup({ noSelection: true })
  try {
    const result = await env2.service.handleCommand({ agent: env2.agent }, '')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /未找到可用模型/)
    const state = await env2.service.getState(env2.session.id)
    assert.equal(state.status, 'none')
    assert.equal(state.open, false)
    assert.equal((await loadSessionRecords(env2.home, env2.session.id)).draft, undefined)
  } finally {
    await env2.cleanup()
  }
})

test('generation failure is surfaced with retry, and mutations are rejected while generating', async () => {
  let fail = true
  const env = await setup({
    summarize: async (args) => {
      if (fail) throw new Error('模型炸了')
      return defaultSummary(args)
    },
  })
  try {
    await env.service.handleCommand({ agent: env.agent }, '')
    await waitForIdle(env.service, env.session.id)
    const failed = await env.service.getState(env.session.id)
    assert.equal(failed.generating, false)
    assert.equal(failed.status, 'none')
    assert.equal(failed.open, true)
    assert.equal(failed.content, null)
    assert.equal(failed.error, '模型炸了')
    assert.equal(failed.dirty, false)

    fail = false
    await env.service.rebuild(env.session.id)
    await waitForIdle(env.service, env.session.id)
    const recovered = await env.service.getState(env.session.id)
    assert.equal(recovered.status, 'draft')
    assert.equal(recovered.error, null)
    assert.equal(recovered.content.title, '生成的复盘')

    // Mutations during a running job are rejected with 409.
    const env2 = await setup({
      summarize: async (args) => {
        await new Promise((resolve) => setTimeout(resolve, 30))
        return defaultSummary(args)
      },
    })
    try {
      await env2.service.handleCommand({ agent: env2.agent }, '')
      assert.equal((await env2.service.getState(env2.session.id)).generating, true)
      await assert.rejects(
        () => env2.service.updateDraft(env2.session.id, { title: 'x', body: 'y', titleLocked: false }),
        (error) => error instanceof DiaryError && error.status === 409 && error.code === 'GENERATING',
      )
      await assert.rejects(
        () => env2.service.save(env2.session.id, { title: 'x', body: 'y', titleLocked: false }),
        (error) => error instanceof DiaryError && error.status === 409 && error.code === 'GENERATING',
      )
      await waitForIdle(env2.service, env2.session.id)
    } finally {
      await env2.cleanup()
    }
  } finally {
    await env.cleanup()
  }
})

test('the default summarizer path uses ctx.llm and resolves provider/model from the agent', async () => {
  const env = await setup({ useDefaultSummarize: true })
  try {
    const result = await env.service.handleCommand({ agent: env.agent }, '')
    assert.equal(result.kind, 'success')
    await waitForIdle(env.service, env.session.id)
    const state = await env.service.getState(env.session.id)
    assert.equal(state.status, 'draft')
    assert.equal(state.content.title, '模型生成的标题')
    assert.match(state.content.body, /## 概述\n模型概述/)
    assert.equal(state.content.messageWatermark, 6)
    assert.equal(env.llm.calls.length, 1)
    assert.equal(env.llm.calls[0].provider, 'fake')
    assert.equal(env.llm.calls[0].model, 'fake-model')
    assert.match(env.llm.calls[0].messages[0].content[0].text, /\[用户\]\n帮我做一个复盘插件/)
    assert.doesNotMatch(env.llm.calls[0].messages[0].content[0].text, /内部思考|工具输出|系统提示|计划任务/)
  } finally {
    await env.cleanup()
  }
})

test('drafts recover on a fresh service instance; saved entries reopen closed and /diary opens them', async () => {
  const env = await setup()
  let home = env.home
  try {
    await env.service.handleCommand({ agent: env.agent }, '')
    await waitForIdle(env.service, env.session.id)
    const draftState = await env.service.getState(env.session.id)
    env.service.dispose()

    const restarted = new DiaryService({
      dshHome: home,
      getSession: () => env.session,
      getAgent: () => env.agent,
      getLlm: () => env.llm,
      summarize: async (args) => defaultSummary(args),
    })
    try {
      const recovered = await restarted.getState(env.session.id)
      assert.equal(recovered.open, true)
      assert.equal(recovered.status, 'draft')
      assert.equal(recovered.dirty, true)
      assert.equal(recovered.content.title, '生成的复盘')
      assert.ok(recordContentEquals(
        { meta: { title: recovered.content.title, titleLocked: recovered.content.titleLocked }, body: recovered.content.body },
        { meta: { title: draftState.content.title, titleLocked: draftState.content.titleLocked }, body: draftState.content.body },
      ))

      const saved = await restarted.save(env.session.id, { title: '重启后保存', body: '正文', titleLocked: false })
      restarted.dispose()
      const restartedAgain = new DiaryService({
        dshHome: home,
        getSession: () => env.session,
        getAgent: () => env.agent,
        getLlm: () => env.llm,
        summarize: async () => { throw new Error('should not regenerate') },
      })
      try {
        const closedSaved = await restartedAgain.getState(env.session.id)
        assert.equal(closedSaved.open, false)
        assert.equal(closedSaved.status, 'saved')
        assert.equal(closedSaved.content.title, '重启后保存')
        assert.equal(closedSaved.file, saved.file)

        const opened = await restartedAgain.handleCommand({ agent: env.agent }, '')
        assert.equal(opened.text, '已打开复盘日志。')
        const openedState = await restartedAgain.getState(env.session.id)
        assert.equal(openedState.open, true)
        assert.equal(openedState.status, 'saved')
        assert.equal(openedState.content.body, '正文')
      } finally {
        restartedAgain.dispose()
      }
    } finally {
      restarted.dispose()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
