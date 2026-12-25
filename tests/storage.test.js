import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  SCHEMA_VERSION,
  TEMPLATE_ID,
  diariesDir,
  draftFilePath,
  entryFilePath,
  findEntryRecord,
  loadSessionRecords,
  newDiaryId,
  parseRecord,
  recordContentEquals,
  removeDraftRecord,
  resolveDshHome,
  saveEntryRecord,
  serializeRecord,
  sessionFileKey,
  shortIdOf,
  slugify,
  writeDraftRecord,
} from '../src/host/storage.js'

function makeMeta(overrides = {}) {
  return {
    id: 'diary_abcdef1234567890',
    sessionId: 'session-1',
    title: '复盘：第一阶段',
    titleLocked: false,
    createdAt: '2026-12-25T01:00:00.000Z',
    updatedAt: '2026-12-25T01:00:00.000Z',
    workspace: '/tmp/workspace',
    messageWatermark: 12,
    recording: false,
    mode: 'manual',
    template: TEMPLATE_ID,
    schemaVersion: SCHEMA_VERSION,
    ...overrides,
  }
}

async function withTempHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-diary-storage-'))
  try {
    return await fn(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test('resolveDshHome: env DSH_HOME wins, blank falls back to ~/.dsh, tilde expands', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '/tmp/dsh-x' }, '/home/me'), '/tmp/dsh-x')
  assert.equal(resolveDshHome({ DSH_HOME: '  ' }, '/home/me'), path.join('/home/me', '.dsh'))
  assert.equal(resolveDshHome({}, '/home/me'), path.join('/home/me', '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: '~/custom' }, '/home/me'), path.join('/home/me', 'custom'))
})

test('slugify and id helpers are path-safe', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world')
  assert.equal(slugify('复盘：第一阶段 / Retro'), '复盘-第一阶段-retro')
  assert.equal(slugify(''), 'diary')
  assert.equal(slugify('../../etc/passwd'), 'etc-passwd')
  assert.ok(!slugify('a/b\\c:d*e?f').includes('/'))
  assert.ok(!slugify('a/b\\c:d*e?f').includes('\\'))

  const id = newDiaryId()
  assert.match(id, /^diary_[a-f0-9]{16}$/)
  assert.match(shortIdOf(id), /^[a-z0-9]{8}$/)

  assert.equal(sessionFileKey('session-abc_123'), 'session-abc_123')
  const weird = sessionFileKey('../session/with/slash')
  assert.ok(!weird.includes('/'))
  assert.ok(!weird.includes('..'))
  assert.notEqual(sessionFileKey('../a'), sessionFileKey('../b'))
})

test('frontmatter round-trip preserves special characters and body exactly', () => {
  const meta = makeMeta({ title: '含 "引号"、冒号: 和 \\ 的标题' })
  const body = '\n## 概述\n第一行\n\n## 关键进展\n- 完成 A\n- 完成 B\n'
  const text = serializeRecord(meta, body)
  assert.ok(text.startsWith('---\n'))
  const parsed = parseRecord(text)
  assert.equal(parsed.meta.title, meta.title)
  assert.equal(parsed.meta.titleLocked, false)
  assert.equal(parsed.meta.messageWatermark, 12)
  assert.equal(parsed.meta.schemaVersion, 1)
  assert.equal(parsed.body, body)
})

test('parseRecord rejects files without frontmatter', () => {
  assert.throws(() => parseRecord('# no frontmatter'), /missing frontmatter/)
  assert.throws(() => parseRecord('---\nid: "x"\n'), /missing frontmatter/)
})

test('entryFilePath follows YYYY/MM/YYYY-MM-DD-slug-shortId.md', () => {
  const meta = makeMeta({ id: 'diary_abcdef1234567890', title: 'My Retro', createdAt: '2026-12-25T10:00:00.000Z' })
  const file = entryFilePath('/dsh', meta)
  assert.equal(file, path.join('/dsh', 'diaries', '2026', '12', '2026-12-25-my-retro-abcdef12.md'))
})

test('saveEntryRecord upserts one file per session and keeps stable id/createdAt/path', async () => {
  await withTempHome(async (home) => {
    const meta = makeMeta()
    const first = await saveEntryRecord(home, { meta, body: 'first body' })
    assert.equal(first.file, entryFilePath(home, meta))
    assert.equal(await readFile(first.file, 'utf8'), serializeRecord(meta, 'first body'))

    const second = await saveEntryRecord(home, {
      meta: makeMeta({
        title: '完全不同的标题',
        updatedAt: '2026-12-25T02:00:00.000Z',
        id: 'diary_other',
        createdAt: '2020-01-01T00:00:00.000Z',
      }),
      body: 'second body',
    })
    assert.equal(second.file, first.file)
    assert.equal(second.meta.id, meta.id)
    assert.equal(second.meta.createdAt, meta.createdAt)
    assert.equal(second.meta.title, '完全不同的标题')

    const files = []
    async function walk(dir) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) await walk(full)
        else files.push(full)
      }
    }
    await walk(diariesDir(home))
    assert.equal(files.length, 1)

    const found = await findEntryRecord(home, 'session-1')
    assert.equal(found.file, first.file)
    assert.equal(found.body, 'second body')
    assert.equal(found.meta.title, '完全不同的标题')
  })
})

test('saveEntryRecord avoids overwriting a different diary file at the target path', async () => {
  await withTempHome(async (home) => {
    const meta = makeMeta({ id: 'diary_abcdef1234567890', title: 'Same Title' })
    const base = entryFilePath(home, meta)
    await mkdir(path.dirname(base), { recursive: true })
    await writeFile(base, serializeRecord(makeMeta({ id: 'diary_other', sessionId: 'session-other', title: 'Same Title' }), 'other'), 'utf8')

    const saved = await saveEntryRecord(home, { meta, body: 'mine' })
    assert.equal(saved.file, base.replace(/\.md$/, '-2.md'))
    assert.equal((await findEntryRecord(home, 'session-other')).body, 'other')
    assert.equal((await findEntryRecord(home, 'session-1')).body, 'mine')
  })
})

test('drafts live under .drafts, are not treated as saved entries, and can be removed', async () => {
  await withTempHome(async (home) => {
    const meta = makeMeta({ title: '草稿标题' })
    await writeDraftRecord(home, 'session-1', { meta, body: 'draft body' })
    assert.equal(await readFile(draftFilePath(home, 'session-1'), 'utf8'), serializeRecord(meta, 'draft body'))

    assert.equal(await findEntryRecord(home, 'session-1'), undefined)
    const records = await loadSessionRecords(home, 'session-1')
    assert.equal(records.entry, undefined)
    assert.equal(records.draft.meta.title, '草稿标题')
    assert.equal(records.draft.body, 'draft body')

    await removeDraftRecord(home, 'session-1')
    const after = await loadSessionRecords(home, 'session-1')
    assert.equal(after.draft, undefined)
    await removeDraftRecord(home, 'missing-session')
  })
})

test('findEntryRecord skips corrupt files and recordContentEquals compares title/body/lock', async () => {
  await withTempHome(async (home) => {
    const meta = makeMeta()
    const saved = await saveEntryRecord(home, { meta, body: 'body' })
    const corruptFile = path.join(path.dirname(saved.file), 'corrupt.md')
    await writeFile(corruptFile, 'not a diary file', 'utf8')
    const otherMeta = makeMeta({ id: 'diary_second', sessionId: 'session-2', title: 'Other' })
    await saveEntryRecord(home, { meta: otherMeta, body: 'other' })

    const found = await findEntryRecord(home, 'session-1')
    assert.equal(found.file, saved.file)

    const draft = { meta, body: 'body' }
    const entry = { meta, body: 'body' }
    assert.equal(recordContentEquals(draft, entry), true)
    assert.equal(recordContentEquals(draft, { meta, body: 'different' }), false)
    assert.equal(recordContentEquals(draft, { meta: { ...meta, titleLocked: true }, body: 'body' }), false)
    assert.equal(recordContentEquals(draft, undefined), false)
  })
})
