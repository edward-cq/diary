import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CHUNK_SYSTEM_PROMPT,
  SECTION_TITLES,
  SYSTEM_PROMPT,
  callModel,
  normalizeRetroBody,
  parseSummaryOutput,
  summarizeVisibleMessages,
} from '../src/host/summary.js'
import {
  chunkMessages,
  deriveFallbackTitle,
  extractVisibleMessages,
  messagesToTranscript,
} from '../src/host/transcript.js'
import { assistantMessageEvent, fakeLlm, userMessageEvent } from './support/fixtures.js'

test('extractVisibleMessages keeps only direct user text and assistant visible text', () => {
  const events = [
    { type: 'system/message', seq: 1, data: { message: { content: [{ type: 'text', text: '系统提示' }] } } },
    userMessageEvent(2, '用户真正的问题'),
    userMessageEvent(3, '注入的计划任务上下文', { kind: 'schedule' }),
    { type: 'tool/call', seq: 4, data: { name: 'bash', arguments: '{"command":"ls"}' } },
    { type: 'tool/result', seq: 5, data: { message: { content: [{ type: 'text', text: '工具原始输出' }] } } },
    assistantMessageEvent(6, '第一段回答'),
    assistantMessageEvent(7, [
      { type: 'reasoning', text: '不应该泄露的思考过程' },
      { type: 'text', text: '助手可见回答' },
      { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' },
    ]),
    assistantMessageEvent(8, [{ type: 'reasoning', text: '只有思考' }]),
    { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'stop' } } },
  ]

  const messages = extractVisibleMessages(events)
  assert.deepEqual(messages, [
    { seq: 2, role: 'user', text: '用户真正的问题' },
    { seq: 6, role: 'assistant', text: '第一段回答' },
    { seq: 7, role: 'assistant', text: '助手可见回答' },
  ])
  const transcript = messagesToTranscript(messages)
  assert.match(transcript, /\[用户\]\n用户真正的问题/)
  assert.match(transcript, /\[助手\]\n助手可见回答/)
  assert.doesNotMatch(transcript, /系统提示|注入的计划任务|工具原始输出|思考过程|bash/)
})

test('chunkMessages groups small messages and splits oversized ones', () => {
  const messages = [
    { seq: 1, role: 'user', text: 'a'.repeat(400) },
    { seq: 2, role: 'assistant', text: 'b'.repeat(400) },
    { seq: 3, role: 'user', text: 'c'.repeat(1500) },
  ]
  const chunks = chunkMessages(messages, 900)
  assert.ok(chunks.length >= 3)
  const all = chunks.flat().map((message) => message.text.replace(/（续 \d+）\n/, '')).join('')
  assert.ok(all.includes('a'.repeat(400)))
  assert.ok(all.includes('b'.repeat(400)))
  assert.ok(all.includes('c'.repeat(1500)))
  assert.ok(chunks.flat().some((message) => message.text.includes('（续 2）')))
  assert.ok(chunks.every((chunk) => chunk.length > 0))
})

test('normalizeRetroBody fills missing sections and keeps unknown headings inline', () => {
  const normalized = normalizeRetroBody('# 标题\n\n## 概述\n简短介绍\n\n## 关键进展\n- 完成 A\n\n## 自定义小节\n补充说明')
  const headings = [...normalized.matchAll(/^## (.+)$/gm)]
    .map((match) => match[1])
    .filter((heading) => heading !== '自定义小节')
  assert.deepEqual(headings, SECTION_TITLES)
  assert.match(normalized, /## 概述\n简短介绍/)
  assert.match(normalized, /## 关键进展\n- 完成 A\n\n## 自定义小节\n补充说明/)
  assert.match(normalized, /## 结论 \/ 决定\n无/)
  assert.match(normalized, /## 待办 \/ 未决\n无/)

  const plain = normalizeRetroBody('只有一段文字，没有小标题')
  assert.match(plain, /## 概述\n只有一段文字，没有小标题/)
  assert.match(plain, /## 关键进展\n无/)
  assert.equal(normalizeRetroBody(''), '## 概述\n无\n\n## 关键进展\n无\n\n## 结论 / 决定\n无\n\n## 待办 / 未决\n无\n')
})

test('parseSummaryOutput handles fenced JSON, plain JSON, Markdown fallback and locked titles', () => {
  const json = JSON.stringify({
    title: '模型给的标题',
    body: '## 概述\n介绍\n## 关键进展\n进展\n## 结论 / 决定\n结论\n## 待办 / 未决\n待办',
  })
  const fenced = parseSummaryOutput('```json\n' + json + '\n```')
  assert.equal(fenced.title, '模型给的标题')
  assert.match(fenced.body, /## 概述\n介绍/)
  assert.match(fenced.body, /## 待办 \/ 未决\n待办/)

  const locked = parseSummaryOutput(json, { lockedTitle: '用户标题' })
  assert.equal(locked.title, '用户标题')

  const markdown = parseSummaryOutput('# 普通标题\n\n## 概述\n内容\n\n## 关键进展\n- 进展')
  assert.equal(markdown.title, '普通标题')
  assert.match(markdown.body, /## 结论 \/ 决定\n无/)

  const noTitle = parseSummaryOutput(json, { fallbackTitle: '回退标题' })
  assert.equal(noTitle.title, '模型给的标题')
  assert.equal(parseSummaryOutput('没有标题结构', { fallbackTitle: '回退标题' }).title, '回退标题')

  const emptyTitle = parseSummaryOutput(JSON.stringify({ title: '   ', body: '## 概述\n内容' }), { fallbackTitle: '回退标题' })
  assert.equal(emptyTitle.title, '回退标题')
})

test('deriveFallbackTitle uses the first user message and truncates long text', () => {
  assert.equal(deriveFallbackTitle([{ role: 'assistant', text: 'ignore' }, { role: 'user', text: '帮我整理 这一段   对话' }]), '帮我整理 这一段 对话')
  const long = deriveFallbackTitle([{ role: 'user', text: '长'.repeat(50) }])
  assert.equal(long.length, 25)
  assert.ok(long.endsWith('…'))
  assert.equal(deriveFallbackTitle([]), '未命名复盘')
})

test('callModel streams text deltas, supports block-end fallback, and maps failures', async () => {
  const llm = fakeLlm(() => 'hello model')
  const text = await callModel({
    llm,
    selection: { provider: 'fake', model: 'm1' },
    system: 'sys',
    prompt: 'user prompt',
    maxTokens: 123,
    temperature: 0.1,
  })
  assert.equal(text, 'hello model')
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'fake')
  assert.equal(llm.calls[0].model, 'm1')
  assert.equal(llm.calls[0].system, 'sys')
  assert.equal(llm.calls[0].maxTokens, 123)
  assert.equal(llm.calls[0].temperature, 0.1)
  assert.equal(llm.calls[0].purpose, 'dsh-diary-summary')
  assert.deepEqual(llm.calls[0].messages[0].content, [{ type: 'text', text: 'user prompt' }])

  const blockOnly = fakeLlm(() => ({
    chunks: [
      { type: 'block-end', index: 0, block: { type: 'text', text: 'block text' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  }))
  assert.equal(await callModel({ llm: blockOnly, selection: { provider: 'fake', model: 'm' }, system: 's', prompt: 'p' }), 'block text')

  const failing = fakeLlm(() => ({ error: 'upstream exploded' }))
  await assert.rejects(
    () => callModel({ llm: failing, selection: { provider: 'fake', model: 'm' }, system: 's', prompt: 'p' }),
    /upstream exploded/,
  )

  await assert.rejects(
    () => callModel({ llm, selection: undefined, system: 's', prompt: 'p' }),
    /未找到可用模型/,
  )
  await assert.rejects(
    () => callModel({ llm: undefined, selection: { provider: 'fake', model: 'm' }, system: 's', prompt: 'p' }),
    /LLM 服务不可用/,
  )

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => callModel({ llm, selection: { provider: 'fake', model: 'm' }, system: 's', prompt: 'p', signal: controller.signal }),
    /已取消/,
  )
})

test('summarizeVisibleMessages performs one call for short sessions', async () => {
  const progress = []
  const llm = fakeLlm((options) => {
    assert.equal(options.system, SYSTEM_PROMPT)
    assert.match(options.messages[0].content[0].text, /<conversation>/)
    return JSON.stringify({
      title: '短会话复盘',
      body: '## 概述\n完成了核心闭环。\n## 关键进展\n- 页面可用\n## 结论 / 决定\n- 保存到本地\n## 待办 / 未决\n- 列表预览',
    })
  })
  const messages = [
    { seq: 2, role: 'user', text: '做一个复盘插件' },
    { seq: 5, role: 'assistant', text: '核心闭环已经完成' },
  ]
  const result = await summarizeVisibleMessages({
    llm,
    selection: { provider: 'fake', model: 'm' },
    messages,
    onProgress: (event) => progress.push(event),
  })
  assert.equal(llm.calls.length, 1)
  assert.equal(result.title, '短会话复盘')
  assert.match(result.body, /## 概述\n完成了核心闭环。/)
  assert.equal(result.messageWatermark, 5)
  assert.equal(result.chunks, 1)
  assert.ok(progress.some((event) => event.stage === 'generating'))
  assert.equal(progress.at(-1).stage, 'done')
})

test('summarizeVisibleMessages chunk-summarizes long sessions and preserves locked title', async () => {
  const progress = []
  const llm = fakeLlm((options, callIndex) => {
    if (options.system === CHUNK_SYSTEM_PROMPT) {
      return `- 片段要点 ${callIndex}`
    }
    assert.equal(options.system, SYSTEM_PROMPT)
    const prompt = options.messages[0].content[0].text
    assert.match(prompt, /标题已由用户锁定为：「锁定标题」/)
    assert.match(prompt, /<chunk-notes>/)
    assert.match(prompt, /片段要点 1/)
    return JSON.stringify({
      title: '模型想改标题',
      body: '## 概述\n汇总后的概述\n## 关键进展\n- 汇总进展',
    })
  })
  const messages = [
    { seq: 10, role: 'user', text: '甲'.repeat(700) },
    { seq: 11, role: 'assistant', text: '乙'.repeat(700) },
    { seq: 12, role: 'user', text: '丙'.repeat(700) },
  ]
  const result = await summarizeVisibleMessages({
    llm,
    selection: { provider: 'fake', model: 'm' },
    messages,
    lockedTitle: '锁定标题',
    chunkChars: 1000,
    onProgress: (event) => progress.push(event),
  })
  assert.ok(llm.calls.length >= 3)
  assert.equal(llm.calls[0].system, CHUNK_SYSTEM_PROMPT)
  assert.equal(llm.calls.at(-1).system, SYSTEM_PROMPT)
  assert.equal(result.title, '锁定标题')
  assert.equal(result.messageWatermark, 12)
  assert.ok(result.chunks >= 2)
  assert.match(result.body, /## 概述\n汇总后的概述/)
  assert.match(result.body, /## 结论 \/ 决定\n无/)
  assert.ok(progress.some((event) => event.stage === 'summarizing'))
  assert.ok(progress.some((event) => event.stage === 'merging'))
  assert.equal(progress.at(-1).stage, 'done')
})

test('summarizeVisibleMessages rejects empty messages and propagates aborts', async () => {
  await assert.rejects(
    () => summarizeVisibleMessages({ llm: fakeLlm(() => ''), selection: { provider: 'f', model: 'm' }, messages: [] }),
    /没有可总结的可见对话/,
  )
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => summarizeVisibleMessages({
      llm: fakeLlm(() => 'x'),
      selection: { provider: 'f', model: 'm' },
      messages: [{ seq: 1, role: 'user', text: 'hello' }],
      signal: controller.signal,
    }),
    /已取消/,
  )
})
