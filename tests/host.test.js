import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  HEALTH_PATH,
  SESSION_PREFIX,
  SMOKE_PATH,
  apply,
  createWebHandler,
  diariesDir,
  readSmokeDiary,
  resolveDshHome,
  writeSmokeDiary,
} from '../src/host/index.js'
import { DiaryService } from '../src/host/diary-service.js'
import {
  assistantMessageEvent,
  callHttp,
  fakeLlm,
  makeFakeAgent,
  makeFakeSession,
  userMessageEvent,
} from './support/fixtures.js'

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

test('resolveDshHome: env DSH_HOME wins, blank falls back to ~/.dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '/tmp/dsh-x' }, '/home/me'), '/tmp/dsh-x')
  assert.equal(resolveDshHome({ DSH_HOME: '  ' }, '/home/me'), path.join('/home/me', '.dsh'))
  assert.equal(resolveDshHome({}, '/home/me'), path.join('/home/me', '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: '~/custom' }, '/home/me'), path.join('/home/me', 'custom'))
})

test('writeSmokeDiary writes to $DSH_HOME/diaries and reads back identically', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-diary-home-'))
  try {
    const written = await writeSmokeDiary({ dshHome: home, now: new Date('2026-12-25T00:00:00.000Z') })
    assert.equal(written.file, path.join(home, 'diaries', '_smoke.md'))
    assert.equal(written.roundTrip, true)
    assert.match(written.content, /kind: phase-0-smoke/)
    assert.match(written.content, /2026-12-25T00:00:00\.000Z/)

    const onDisk = await readFile(path.join(diariesDir(home), '_smoke.md'), 'utf8')
    assert.equal(onDisk, written.content)

    const readBack = await readSmokeDiary({ dshHome: home })
    assert.deepEqual(readBack, { file: written.file, content: written.content })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('web routes: health, smoke write/read, method and path errors', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-diary-home-'))
  try {
    const handler = createWebHandler({ dshHome: home })

    const health = await callHttp(handler, 'GET', HEALTH_PATH)
    assert.equal(health.status, 200)
    assert.equal(health.json.ok, true)
    assert.equal(health.json.plugin, 'dsh-diary-plugin')
    assert.equal(health.json.phase, 1)
    assert.equal(health.json.diariesDir, path.join(home, 'diaries'))

    const missing = await callHttp(handler, 'GET', SMOKE_PATH)
    assert.equal(missing.status, 404)

    const created = await callHttp(handler, 'POST', SMOKE_PATH)
    assert.equal(created.status, 200)
    assert.equal(created.json.ok, true)
    assert.equal(created.json.roundTrip, true)
    assert.match(created.json.content, /冒烟测试/)

    const fetched = await callHttp(handler, 'GET', SMOKE_PATH)
    assert.equal(fetched.status, 200)
    assert.equal(fetched.json.content, created.json.content)

    assert.equal((await callHttp(handler, 'DELETE', SMOKE_PATH)).status, 405)
    assert.equal((await callHttp(handler, 'GET', '/api/dsh-diary/nope')).status, 404)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('session routes: state, draft autosave, save, rebuild confirm flags, cancel', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-diary-home-'))
  const sessionId = 'session/a b'
  const session = makeFakeSession({
    id: sessionId,
    events: [
      userMessageEvent(2, '你好'),
      assistantMessageEvent(3, '你好，有什么可以帮你？'),
    ],
  })
  const llm = fakeLlm(() => JSON.stringify({ title: '生成标题', body: '## 概述\n生成正文' }))
  const service = new DiaryService({
    dshHome: home,
    getSession: (id) => (id === sessionId ? session : undefined),
    getAgent: (id) => (id === sessionId ? makeFakeAgent(session) : undefined),
    getLlm: () => llm,
    summarize: async (args) => ({
      title: args.lockedTitle ?? '生成标题',
      body: '## 概述\n生成正文\n',
      messageWatermark: 3,
      chunks: 1,
    }),
  })
  const handler = createWebHandler({ service })
  const base = `${SESSION_PREFIX}${encodeURIComponent(sessionId)}`
  try {
    const initial = await callHttp(handler, 'GET', `${base}/state`)
    assert.equal(initial.status, 200)
    assert.equal(initial.json.status, 'none')
    assert.equal(initial.json.open, false)
    assert.equal(initial.json.content, null)

    assert.equal((await callHttp(handler, 'GET', `${base}/save`)).status, 405)
    assert.equal((await callHttp(handler, 'GET', `${SESSION_PREFIX}only-id`)).status, 404)
    assert.equal((await callHttp(handler, 'POST', `${base}/unknown`, {})).status, 404)

    const badJson = await callHttp(handler, 'POST', `${base}/draft`, '{not json')
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json.code, 'BAD_JSON')

    const badPayload = await callHttp(handler, 'POST', `${base}/draft`, { title: 123, body: 'x' })
    assert.equal(badPayload.status, 400)
    assert.equal(badPayload.json.code, 'BAD_TITLE')

    const draft = await callHttp(handler, 'POST', `${base}/draft`, {
      title: '手动草稿',
      body: '## 概述\n草稿正文',
      titleLocked: false,
    })
    assert.equal(draft.status, 200)
    assert.equal(draft.json.status, 'draft')
    assert.equal(draft.json.dirty, true)
    assert.equal(draft.json.content.title, '手动草稿')
    assert.equal(draft.json.content.titleLocked, false)
    assert.equal((await callHttp(handler, 'GET', `${base}/state`)).json.dirty, true)

    const bodyEdit = await callHttp(handler, 'POST', `${base}/draft`, {
      title: '手动草稿',
      body: '## 概述\n改过的草稿正文',
      titleLocked: false,
    })
    assert.equal(bodyEdit.json.content.body, '## 概述\n改过的草稿正文')

    const saved = await callHttp(handler, 'POST', `${base}/save`, {
      title: '手动草稿',
      body: '## 概述\n最终正文',
      titleLocked: true,
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.status, 'saved')
    assert.equal(saved.json.dirty, false)
    assert.ok(saved.json.file)
    assert.equal(saved.json.content.titleLocked, true)
    assert.equal(saved.json.content.body, '## 概述\n最终正文')

    const pending = await callHttp(handler, 'POST', `${base}/rebuild-request`)
    assert.equal(pending.status, 200)
    assert.equal(pending.json.pendingRebuild, true)
    const dismissed = await callHttp(handler, 'POST', `${base}/rebuild-dismiss`)
    assert.equal(dismissed.json.pendingRebuild, false)

    const rebuilt = await callHttp(handler, 'POST', `${base}/rebuild`)
    assert.equal(rebuilt.status, 200)
    assert.equal(rebuilt.json.generating, true)
    for (let i = 0; i < 50; i += 1) {
      const state = await callHttp(handler, 'GET', `${base}/state`)
      if (!state.json.generating) break
      await sleep(5)
    }
    const afterRebuild = await callHttp(handler, 'GET', `${base}/state`)
    assert.equal(afterRebuild.json.status, 'draft')
    assert.equal(afterRebuild.json.dirty, true)
    assert.equal(afterRebuild.json.content.title, '手动草稿') // locked title preserved
    assert.match(afterRebuild.json.content.body, /生成正文/)

    const cancelled = await callHttp(handler, 'POST', `${base}/cancel`)
    assert.equal(cancelled.status, 200)
    assert.equal(cancelled.json.open, false)
    assert.equal(cancelled.json.status, 'saved')
    assert.equal(cancelled.json.content.body, '## 概述\n最终正文')

    const opened = await callHttp(handler, 'POST', `${base}/open`)
    assert.equal(opened.json.open, true)
  } finally {
    service.dispose()
    await rm(home, { recursive: true, force: true })
  }
})

test('apply registers routes and /diary, and /diary smoke still works with a fake ctx', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-diary-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const session = makeFakeSession({
      id: 'session-apply',
      events: [userMessageEvent(2, '帮我复盘'), assistantMessageEvent(3, '已完成')],
    })
    session.requestHeader = () => ({ config: { provider: 'fake', model: 'fake-model' } })
    const llm = fakeLlm(() => JSON.stringify({ title: '应用级标题', body: '## 概述\n应用级正文' }))
    const routes = []
    const registrations = []
    const effects = []
    const services = new Map([
      ['sessions', { get: (id) => (id === session.id ? session : undefined) }],
      ['agents', { get: (id) => (id === session.id ? { id, session, model: { current: () => undefined }, options: {} } : undefined) }],
      ['llm', llm],
    ])
    const innerContext = {
      commands: {
        register(definition) {
          registrations.push(definition)
          return () => {}
        },
      },
      effect(fn) {
        fn()
      },
    }
    const ctx = {
      get: (key) => services.get(key),
      effect(fn) {
        effects.push(fn())
      },
      webServer: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
      inject(deps, callback) {
        assert.deepEqual(deps, ['commands'])
        callback(innerContext)
      },
    }

    apply(ctx, {})
    assert.equal(routes.length, 1)
    assert.equal(routes[0].kind, 'prefix')
    assert.equal(routes[0].path, '/api/dsh-diary')
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].name, 'diary')

    const smoke = await registrations[0].handler({ rawInput: 'smoke' })
    assert.equal(smoke.kind, 'success')
    assert.match(smoke.text, /_smoke\.md/)
    const content = await readFile(path.join(home, 'diaries', '_smoke.md'), 'utf8')
    assert.match(content, /冒烟测试/)

    const invocation = { rawInput: '', agent: { id: session.id, session } }
    const started = await registrations[0].handler(invocation)
    assert.equal(started.kind, 'success')
    assert.match(started.text, /正在根据当前会话生成/)

    const stateUrl = `${SESSION_PREFIX}${encodeURIComponent(session.id)}/state`
    let state
    for (let i = 0; i < 100; i += 1) {
      state = await callHttp(routes[0].handler, 'GET', stateUrl)
      if (state.json.generating === false) break
      await sleep(5)
    }
    assert.equal(state.status, 200)
    assert.equal(state.json.status, 'draft')
    assert.equal(state.json.content.title, '应用级标题')
    assert.match(state.json.content.body, /应用级正文/)
    assert.equal(llm.calls.length, 1)
    assert.equal(llm.calls[0].provider, 'fake')
    assert.equal(llm.calls[0].model, 'fake-model')

    // Cleanup effect returned by apply disposes the service; draft remains on disk.
    for (const dispose of effects) if (typeof dispose === 'function') dispose()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})
