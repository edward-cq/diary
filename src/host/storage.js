/**
 * Diary persistence layer.
 *
 * Layout under the DSH home (defaults to ~/.dsh, overridable through DSH_HOME):
 *
 *   $DSH_HOME/diaries/YYYY/MM/YYYY-MM-DD-<slug>-<shortId>.md   saved entries
 *   $DSH_HOME/diaries/.drafts/<sessionKey>.md                  unsaved drafts / pending edits
 *
 * Saved entries are plain Markdown with a small YAML-compatible frontmatter
 * block. One session maps to exactly one saved entry (upsert by sessionId).
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const TEMPLATE_ID = 'retrospective-v1'
export const SCHEMA_VERSION = 1

const FRONTMATTER_ORDER = [
  'id',
  'sessionId',
  'title',
  'titleLocked',
  'createdAt',
  'updatedAt',
  'workspace',
  'messageWatermark',
  'recording',
  'mode',
  'template',
  'schemaVersion',
]

/**
 * Resolve the DSH home directory: explicit env `DSH_HOME` (with `~` expansion)
 * wins, otherwise `~/.dsh`, matching `@deepseek-ai/dsh-home-paths`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [homedir]
 * @returns {string}
 */
export function resolveDshHome(env = process.env, homedir = os.homedir()) {
  const raw = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (raw.length === 0) return path.join(homedir, '.dsh')
  if (raw === '~') return homedir
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(homedir, raw.slice(2))
  return path.resolve(raw)
}

export function diariesDir(dshHome = resolveDshHome()) {
  return path.join(dshHome, 'diaries')
}

export function draftsDir(dshHome = resolveDshHome()) {
  return path.join(diariesDir(dshHome), '.drafts')
}

/**
 * Filesystem-safe key for a session id. Safe ids stay readable; anything else
 * gets a short hash suffix to avoid collisions after sanitising.
 */
export function sessionFileKey(sessionId) {
  const raw = String(sessionId ?? '')
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 90)
  if (safe.length > 0 && safe === raw) return safe
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8)
  return `${safe || 'session'}-${hash}`
}

export function draftFilePath(dshHome, sessionId) {
  return path.join(draftsDir(dshHome), `${sessionFileKey(sessionId)}.md`)
}

export function newDiaryId() {
  return `diary_${randomUUID().replace(/-/g, '').slice(0, 16)}`
}

export function shortIdOf(id) {
  const compact = String(id ?? '').replace(/^diary_/, '').replace(/[^A-Za-z0-9]/g, '')
  const short = compact.slice(0, 8).toLowerCase()
  return short.length > 0 ? short : 'diary'
}

/** Lowercase slug safe for file names; unicode letters are kept. */
export function slugify(title) {
  const base = String(title ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  return base || 'diary'
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

/** UTC calendar date `YYYY-MM-DD`. */
export function dateStamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return dateStamp(new Date())
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/**
 * Compute the canonical saved-entry path for a record. Callers handle
 * collisions (see {@link saveEntryRecord}).
 */
export function entryFilePath(dshHome, meta) {
  const date = new Date(meta.createdAt || Date.now())
  const year = String(date.getUTCFullYear())
  const month = pad2(date.getUTCMonth() + 1)
  return path.join(
    diariesDir(dshHome),
    year,
    month,
    `${dateStamp(date)}-${slugify(meta.title)}-${shortIdOf(meta.id)}.md`,
  )
}

/** Atomic write: write to a sibling temporary file, then rename over target. */
export async function atomicWriteFile(file, content) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  try {
    await writeFile(temp, content, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

function formatScalar(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return JSON.stringify(value)
}

function parseScalar(raw) {
  const value = raw.trim()
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      return value.replace(/^"|"$/g, '')
    }
  }
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

/** Serialize meta + body into Markdown with frontmatter. */
export function serializeRecord(meta, body) {
  const lines = ['---']
  const keys = [...FRONTMATTER_ORDER, ...Object.keys(meta).filter((key) => !FRONTMATTER_ORDER.includes(key))]
  for (const key of keys) {
    if (!(key in meta) || meta[key] === undefined) continue
    lines.push(`${key}: ${formatScalar(meta[key])}`)
  }
  lines.push('---', '')
  return `${lines.join('\n')}\n${typeof body === 'string' ? body : ''}`
}

/** Parse a diary Markdown file into `{ meta, body }`. Throws on malformed frontmatter. */
export function parseRecord(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n')
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized)
  if (!match) throw new Error('invalid diary file: missing frontmatter')
  const meta = {}
  for (const line of match[1].split('\n')) {
    if (line.trim().length === 0) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) continue
    meta[key] = parseScalar(line.slice(colon + 1))
  }
  let body = normalized.slice(match[0].length)
  if (body.startsWith('\n')) body = body.slice(1)
  return { meta, body }
}

async function readRecordFile(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return undefined
    throw error
  }
  return { file, ...parseRecord(text) }
}

async function* walkMarkdownFiles(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      yield* walkMarkdownFiles(full)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      yield full
    }
  }
}

/**
 * Find the saved entry belonging to a session. Returns the newest readable
 * record when duplicates somehow exist; corrupt files are skipped.
 */
export async function findEntryRecord(dshHome, sessionId) {
  let found
  for await (const file of walkMarkdownFiles(diariesDir(dshHome))) {
    let record
    try {
      record = await readRecordFile(file)
    } catch {
      continue
    }
    if (!record || record.meta.sessionId !== sessionId || typeof record.meta.id !== 'string') continue
    if (found === undefined || String(record.meta.updatedAt ?? '') > String(found.meta.updatedAt ?? '')) {
      found = record
    }
  }
  return found
}

/** Load the formal entry and the pending draft (if any) for one session. */
export async function loadSessionRecords(dshHome, sessionId) {
  const [entry, draft] = await Promise.all([
    findEntryRecord(dshHome, sessionId),
    readRecordFile(draftFilePath(dshHome, sessionId)),
  ])
  return { entry, draft }
}

/** True when a draft carries the same user-visible fields as a saved entry. */
export function recordContentEquals(a, b) {
  if (!a || !b) return false
  const left = a.meta ?? a
  const right = b.meta ?? b
  const leftBody = 'body' in a ? a.body : undefined
  const rightBody = 'body' in b ? b.body : undefined
  return left.title === right.title
    && Boolean(left.titleLocked) === Boolean(right.titleLocked)
    && leftBody === rightBody
}

/**
 * Write a saved entry. Existing entries for the session are overwritten in
 * place (stable file path); new entries get `YYYY/MM/YYYY-MM-DD-slug-shortId.md`.
 */
export async function saveEntryRecord(dshHome, record) {
  const { meta, body } = record
  const existing = await findEntryRecord(dshHome, meta.sessionId)
  let file = existing?.file
  if (file === undefined) {
    const base = entryFilePath(dshHome, meta)
    file = base
    let suffix = 2
    // Never overwrite a file owned by another diary id.
    for (;;) {
      try {
        const other = await readRecordFile(file)
        if (other === undefined) break
        if (other.meta.id === meta.id && other.meta.sessionId === meta.sessionId) break
      } catch {
        // Unreadable existing file: do not overwrite it.
      }
      file = base.replace(/\.md$/, `-${suffix}.md`)
      suffix += 1
    }
  }
  const storedMeta = existing
    ? { ...meta, id: existing.meta.id ?? meta.id, createdAt: existing.meta.createdAt ?? meta.createdAt }
    : meta
  await atomicWriteFile(file, serializeRecord(storedMeta, body))
  return { file, meta: storedMeta, body }
}

export async function writeDraftRecord(dshHome, sessionId, record) {
  const file = draftFilePath(dshHome, sessionId)
  await atomicWriteFile(file, serializeRecord(record.meta, record.body))
  return { file, meta: record.meta, body: record.body }
}

export async function removeDraftRecord(dshHome, sessionId) {
  await rm(draftFilePath(dshHome, sessionId), { force: true })
}
