/**
 * Client half of dsh-diary-plugin.
 *
 * Phase 0 registers placeholder UI through the official slots:
 * - `sidebar.panellist` + `main` (keyed): 「复盘日志」global panel entry
 * - `conversation.session.panel.section`: placeholder section in the built-in chat session panel
 *
 * The actual diary editor, log list and preview are implemented in later phases.
 */
import React, { useCallback, useEffect, useState } from 'react'

export const name = 'dsh-diary-plugin-client'

export const inject = ['slots', 'locale', 'layout']

const NS = 'dshDiary'
const PANEL_ID = 'retro-diary'
const API = {
  health: '/api/dsh-diary/health',
  smoke: '/api/dsh-diary/smoke',
}

const zh = {
  sidebarLabel: '复盘日志',
  pageTitle: '复盘日志',
  phaseBadge: '阶段 0 · 技术预研',
  pageIntro: '插件骨架已加载。这里将在后续阶段承载复盘日志的列表、预览与编辑面板。',
  healthTitle: 'Host 接口',
  healthDesc: '验证插件与 DSH Host 的本地通道是否连通。',
  healthBtn: '检查 Host 接口',
  smokeTitle: '存储冒烟测试',
  smokeDesc: '向 $DSH_HOME/diaries/_smoke.md 写入测试复盘并读回。',
  smokeBtn: '写入测试复盘',
  backBtn: '返回会话',
  loading: '请求中…',
  sectionTitle: '复盘日志',
  sectionBody: '阶段 0 占位：记录开关、标题与正文编辑将在阶段 1 接入。',
  sectionHint: '当前为会话面板占位分栏。',
  errorPrefix: '请求失败：',
}

const en = {
  sidebarLabel: 'Retro diary',
  pageTitle: 'Retro diary',
  phaseBadge: 'Phase 0 · API probe',
  pageIntro: 'Plugin skeleton loaded. The log list, preview and editor arrive in later phases.',
  healthTitle: 'Host API',
  healthDesc: 'Checks the local channel between the plugin and the DSH host.',
  healthBtn: 'Check host API',
  smokeTitle: 'Storage smoke test',
  smokeDesc: 'Writes a test entry to $DSH_HOME/diaries/_smoke.md and reads it back.',
  smokeBtn: 'Write smoke diary',
  backBtn: 'Back to conversation',
  loading: 'Requesting…',
  sectionTitle: 'Retro diary',
  sectionBody: 'Phase 0 placeholder: recording toggle, title and body editor land in phase 1.',
  sectionHint: 'Placeholder section in the session panel.',
  errorPrefix: 'Request failed: ',
}

const STYLES = `
.dsh-diary-page {
  box-sizing: border-box;
  height: 100%;
  overflow: auto;
  padding: 32px clamp(20px, 4vw, 48px) 48px;
  color: inherit;
  font-size: 14px;
  line-height: 1.6;
}
.dsh-diary-shell { max-width: 880px; margin: 0 auto; }
.dsh-diary-header { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
.dsh-diary-title { margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.01em; }
.dsh-diary-badge {
  display: inline-flex; align-items: center; height: 22px; padding: 0 9px;
  border-radius: 999px; font-size: 12px;
  background: color-mix(in srgb, currentColor 9%, transparent);
  opacity: 0.85;
}
.dsh-diary-intro { margin: 0 0 24px; opacity: 0.72; max-width: 60ch; }
.dsh-diary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin-bottom: 18px; }
.dsh-diary-card {
  border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
  border-radius: 12px; padding: 16px 18px;
  background: color-mix(in srgb, currentColor 2.5%, transparent);
}
.dsh-diary-card h2 { margin: 0 0 4px; font-size: 14px; font-weight: 600; }
.dsh-diary-card p { margin: 0 0 14px; opacity: 0.68; font-size: 13px; }
.dsh-diary-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.dsh-diary-btn {
  appearance: none; height: 32px; padding: 0 12px; border-radius: 8px;
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
  background: transparent; color: inherit; font: inherit; font-size: 13px; cursor: pointer;
}
.dsh-diary-btn:hover:not(:disabled) { background: color-mix(in srgb, currentColor 7%, transparent); }
.dsh-diary-btn:disabled { opacity: 0.5; cursor: default; }
.dsh-diary-btn-primary {
  border-color: transparent; color: #fff;
  background: color-mix(in srgb, #4d6bfe 88%, #000 12%);
}
.dsh-diary-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, #4d6bfe 78%, #000 22%); }
.dsh-diary-output {
  margin: 16px 0 0; padding: 14px 16px; border-radius: 10px; max-height: 320px; overflow: auto;
  border: 1px solid color-mix(in srgb, currentColor 12%, transparent);
  background: color-mix(in srgb, currentColor 3%, transparent);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px; line-height: 1.55; white-space: pre-wrap; word-break: break-word;
}
.dsh-diary-section {
  display: flex; flex-direction: column; gap: 4px; padding: 4px 0;
  font-size: 13px; line-height: 1.5;
}
.dsh-diary-section-title { font-weight: 600; font-size: 13px; }
.dsh-diary-section-body { opacity: 0.75; }
.dsh-diary-section-hint { opacity: 0.5; font-size: 12px; }
`

async function requestJson(url, options) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    ...options,
  })
  const text = await response.text()
  let payload
  try {
    payload = text.length > 0 ? JSON.parse(text) : null
  } catch {
    payload = { raw: text }
  }
  if (!response.ok) {
    const message = payload && typeof payload === 'object' && typeof payload.error === 'string'
      ? payload.error
      : `HTTP ${response.status}`
    throw new Error(message)
  }
  return payload
}

function DiaryIcon({ size = 16 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6.5 3.5h9a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2Z" />
      <path d="M8 8h6M8 12h6M8 16h4" />
    </svg>
  )
}

/** Sidebar global panel row icon (id must match the `main` panel key). */
function SidebarIcon({ size = 16 }) {
  return <DiaryIcon size={size} />
}

function formatError(t, error) {
  const message = error instanceof Error ? error.message : String(error)
  return `${t('errorPrefix')}${message}`
}

function DiaryPanel({ t, selectPanel, checkHealth, writeSmoke }) {
  const [busy, setBusy] = useState(false)
  const [output, setOutput] = useState('')

  const run = useCallback(async (label, action) => {
    setBusy(true)
    setOutput(`${label} …`)
    try {
      const result = await action()
      setOutput(`${label}\n\n${JSON.stringify(result, null, 2)}`)
    } catch (error) {
      setOutput(formatError(t, error))
    } finally {
      setBusy(false)
    }
  }, [t])

  return (
    <div className="dsh-diary-page" data-dsh-diary-panel="phase-0">
      <style>{STYLES}</style>
      <div className="dsh-diary-shell">
        <header className="dsh-diary-header">
          <h1 className="dsh-diary-title">{t('pageTitle')}</h1>
          <span className="dsh-diary-badge">{t('phaseBadge')}</span>
        </header>
        <p className="dsh-diary-intro">{t('pageIntro')}</p>

        <div className="dsh-diary-grid">
          <section className="dsh-diary-card">
            <h2>{t('healthTitle')}</h2>
            <p>{t('healthDesc')}</p>
            <div className="dsh-diary-actions">
              <button
                type="button"
                className="dsh-diary-btn"
                disabled={busy}
                onClick={() => run(t('healthBtn'), checkHealth)}
              >
                {t('healthBtn')}
              </button>
            </div>
          </section>

          <section className="dsh-diary-card">
            <h2>{t('smokeTitle')}</h2>
            <p>{t('smokeDesc')}</p>
            <div className="dsh-diary-actions">
              <button
                type="button"
                className="dsh-diary-btn dsh-diary-btn-primary"
                disabled={busy}
                onClick={() => run(t('smokeBtn'), writeSmoke)}
              >
                {t('smokeBtn')}
              </button>
            </div>
          </section>
        </div>

        <div className="dsh-diary-actions">
          <button type="button" className="dsh-diary-btn" onClick={() => selectPanel(null)}>
            {t('backBtn')}
          </button>
          {busy && <span className="dsh-diary-section-hint">{t('loading')}</span>}
        </div>

        {output.length > 0 && (
          <pre className="dsh-diary-output" aria-live="polite">{output}</pre>
        )}
      </div>
    </div>
  )
}

/** Placeholder section inside the built-in chat session panel. */
function DiarySection({ t }) {
  return (
    <div className="dsh-diary-section" data-dsh-diary-section="phase-0">
      <span className="dsh-diary-section-title">{t('sectionTitle')}</span>
      <span className="dsh-diary-section-body">{t('sectionBody')}</span>
      <span className="dsh-diary-section-hint">{t('sectionHint')}</span>
    </div>
  )
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-diary-plugin: dictionaries')
  const t = ctx.locale.bind(NS)

  ctx.slots.inject('main', () => ctx.slots.register(
    {
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: () => ({
        selectPanel: (panelId) => ctx.layout.selectPanel(panelId),
        checkHealth: () => requestJson(API.health),
        writeSmoke: () => requestJson(API.smoke, { method: 'POST' }),
      }),
    },
    DiaryPanel,
  ))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
    {
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: 30,
      label: () => t('sidebarLabel'),
      locale: NS,
    },
    SidebarIcon,
  ))

  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register(
    {
      name: 'conversation.session.panel.section',
      id: PANEL_ID,
      order: 60,
      label: () => t('sidebarLabel'),
      locale: NS,
    },
    DiarySection,
  ))
}
