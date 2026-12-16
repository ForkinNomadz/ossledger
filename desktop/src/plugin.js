/**
 * OSSLedger for Hermes Desktop — the plugin source.
 *
 * This file is the one the blob is built from: `npm run build:plugin` bundles it into
 * `desktop/desktop/plugin.js` (esbuild, ESM) and then runs the two contract gates on the built file
 * (G4 loader contract, G5 admission lint).
 *
 * It is deliberately small and deliberately read-only. Three surfaces, all of them reads:
 *
 *   - **Your pull requests**  — the ones that need you.
 *   - **Pending alerts**      — the unseen ones.
 *   - **Leaderboard**         — the pod's current week.
 *
 * None of them is fetched here. The panel asks this plugin's own backend (`dashboard/plugin_api.py`,
 * reached with `ctx.rest`), which reads the member's settings from where Hermes stores them,
 * holds the read token, and makes the three GET calls to the platform. The renderer never sees
 * the platform URL's credentials, because it never has them: see `desktop/README.md`.
 *
 * The SDK is the only import. Nothing here is a relative import.
 */

import { createElement as h, useCallback, useEffect, useState } from 'react'

/** One read from this plugin's own backend, unwrapped from its `{ ok, data | message }` envelope. */
async function readBackend(ctx, path) {
  const answer = await ctx.rest(path)
  if (answer && answer.ok === true) return answer.data
  throw new Error(answer && typeof answer.message === 'string' ? answer.message : '')
}

/**
 * A failure as a sentence. A message that is a bare code ("not_found", "HTTP 404") or nothing at
 * all is replaced by a plain line naming the section; a message the backend already wrote as a
 * sentence is shown as it is.
 */
function describeFailure(error, what) {
  const message = error && typeof error.message === 'string' ? error.message.trim() : ''
  const looksLikeACode = message === '' || !/\s/.test(message) || /^HTTP \d+$/i.test(message)
  return looksLikeACode ? `The ${what} could not be loaded.` : message
}

/** The three sections, each loaded and shown on its own. */
const SECTIONS = [
  { id: 'needs', route: '/needs', title: 'What needs you', what: 'pull requests' },
  { id: 'alerts', route: '/alerts', title: 'Pending alerts', what: 'alerts' },
  { id: 'board', route: '/leaderboard', title: 'Leaderboard', what: 'leaderboard', optional: true },
]

/** A list row: a title, a small line under it, and a link out. Plain, because it is a list. */
function row(item) {
  return h(
    'li',
    { key: item.key, style: { marginBottom: 6 } },
    h('div', { style: { fontWeight: 600 } }, item.title),
    item.detail ? h('div', { style: { opacity: 0.7, fontSize: 12 } }, item.detail) : null,
  )
}

function section(title, note, items) {
  return h(
    'section',
    { style: { padding: 12 } },
    h('h3', { style: { margin: '0 0 8px', fontSize: 14 } }, title),
    note ? h('p', { style: { margin: '0 0 8px', opacity: 0.7, fontSize: 12 } }, note) : null,
    items.length === 0
      ? h('p', { style: { margin: 0, opacity: 0.7, fontSize: 12 } }, 'Nothing here right now.')
      : h('ul', { style: { margin: 0, paddingLeft: 18 } }, items.map(row)),
  )
}

/** A section that could not be loaded: its own sentence and its own way to try again. */
function failedSection(title, message, retry) {
  return h(
    'section',
    { style: { padding: 12 } },
    h('h3', { style: { margin: '0 0 8px', fontSize: 14 } }, title),
    h('p', { style: { margin: '0 0 8px', fontSize: 12 } }, message),
    h('button', { type: 'button', onClick: retry }, 'Try again'),
  )
}

/**
 * The panel. It reads, it shows, and it offers one action: reload. Everything that changes a
 * row lives in the platform, where the member is already signed in and can see the full page.
 */
function Panel({ ctx }) {
  const [state, setState] = useState({ configured: true, checked: false, hasPod: false, parts: {} })

  const loadSection = useCallback(
    (section) => {
      setState((current) => ({ ...current, parts: { ...current.parts, [section.id]: { status: 'loading' } } }))
      return readBackend(ctx, section.route)
        .then((data) => setState((current) => ({ ...current, parts: { ...current.parts, [section.id]: { status: 'ok', data } } })))
        .catch((error) =>
          setState((current) => ({
            ...current,
            parts: { ...current.parts, [section.id]: { status: 'error', message: describeFailure(error, section.what) } },
          })),
        )
    },
    [ctx],
  )

  const load = useCallback(() => {
    return ctx
      .rest('/status')
      .then((status) => {
        const configured = !!status && status.configured === true
        setState((current) => ({ ...current, checked: true, statusFailed: false, configured, hasPod: !!status && status.has_pod === true }))
        if (!configured) return
        // Each section is read and fails on its own, so one bad answer never blanks another.
        for (const section of SECTIONS) {
          if (section.optional && !(status && status.has_pod === true)) continue
          loadSection(section)
        }
      })
      .catch(() => setState((current) => ({ ...current, checked: true, configured: true, statusFailed: true })))
  }, [ctx, loadSection])

  useEffect(() => {
    load()
    // Saving the settings form broadcasts this event, so the panel refreshes without a restart.
    // An older host has no `ctx.onEvent`: the panel then refreshes on Reload, as before.
    return typeof ctx.onEvent === 'function' ? ctx.onEvent('plugin.ossledger.settings.changed', () => load()) : undefined
  }, [load])

  if (!state.configured) {
    return h(
      'section',
      { style: { padding: 12 } },
      h('h3', { style: { margin: '0 0 8px', fontSize: 14 } }, 'OSSLedger'),
      h(
        'p',
        { style: { margin: 0, fontSize: 12, opacity: 0.8 } },
        'Set the platform URL and a read-only personal API token in this plugin’s settings. The token can only read your own data and can be revoked in OSSLedger under Settings.',
      ),
    )
  }

  if (state.statusFailed) {
    return failedSection('OSSLedger', 'The plugin’s backend did not answer. Check that the plugin is enabled in Hermes.', () => load())
  }
  if (!state.checked) return h('section', { style: { padding: 12 } }, h('p', { style: { margin: 0 } }, 'Reading your ledger…'))

  const render = (spec) => {
    const part = state.parts[spec.id]
    if (!part || part.status === 'loading') {
      return h('section', { key: spec.id, style: { padding: 12 } }, h('p', { style: { margin: 0, opacity: 0.7, fontSize: 12 } }, `Reading ${spec.what}…`))
    }
    if (part.status === 'error') return h('div', { key: spec.id }, failedSection(spec.title, part.message, () => loadSection(spec)))

    if (spec.id === 'needs') {
      const rows = Array.isArray(part.data && part.data.rows) ? part.data.rows : []
      return h('div', { key: spec.id }, section(
        spec.title,
        rows.length === 0 ? '' : 'Pull requests where the next move is yours.',
        rows.map((pr) => ({ key: pr.id, title: pr.title, detail: `${pr.repo} #${pr.number} · ${pr.next_step || pr.reason || ''}` })),
      ))
    }
    if (spec.id === 'alerts') {
      const unread = Array.isArray(part.data && part.data.unread) ? part.data.unread : []
      return h('div', { key: spec.id }, section(
        spec.title,
        '',
        unread.map((alert) => ({ key: alert.id, title: alert.text, detail: `${alert.kind_label}${alert.when_display ? ' · ' + alert.when_display : ''}` })),
      ))
    }
    const entries = Array.isArray(part.data && part.data.rows) ? part.data.rows : []
    return h('div', { key: spec.id }, section(
      spec.title,
      '',
      entries.map((entry) => ({
        key: entry.login,
        title: `${entry.rank}. ${entry.login}${entry.you ? ' (you)' : ''}`,
        detail: `${entry.score_display} points · week ${part.data.week}`,
      })),
    ))
  }

  return h(
    'div',
    null,
    SECTIONS.filter((section) => !section.optional || state.hasPod).map(render),
    h('div', { style: { padding: '0 12px 12px' } }, h('button', { type: 'button', onClick: () => load() }, 'Reload')),
  )
}

/** The plugin object the host loads. `id` becomes the `plugin:<id>` source tag. */
const plugin = {
  id: 'ossledger',
  name: 'OSSLedger',
  description: 'Your OSSLedger pull requests, pending alerts and pod leaderboard, read-only.',
  // Off until the member turns it on: the plugin shows their own contribution data, and a
  // plugin that starts reading as soon as the app opens is a surprise, not a feature.
  defaultEnabled: false,
  register(ctx) {
    ctx.register({
      id: 'panel',
      area: 'secondarySidebar',
      title: 'OSSLedger',
      order: 60,
      render: () => h(Panel, { ctx }),
    })
  },
}

export default plugin
