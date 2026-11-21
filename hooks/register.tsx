// Context and plan-limit meters above the desktop prompt, on 1 line when the band is wide enough.
// Trimmed from centminmod/desktop-statusline v0.2.0 (MIT): same data, only the meters drawn.
// The context label carries the session's compaction count (Ctx-0, Ctx-1, ...).
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Limit, Snapshot } from '../types'

const snapshot = atom({ plugin: 'ctx-meters', key: 'snap' } as const, null)

const REFRESH_MS = 60_000
const LABELS: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'Week',
  '5-hour limit': '5h',
  'Weekly · all models': 'Week',
  'Weekly · Fable': 'Fable',
}
const PERCENT_CELLS = 4
const GAP = 1
const COLUMN_GAP = 2
// Desktop metrics in CSS px, measured off a retina capture of the band: a cell (and a
// bodyColumns column) is about 9px, a character of the band's text about 7px.
const CELL_PX = 9
const CHAR_PX = 8
const SPARE = 0.95
// Bars stay short so all meters share 1 line. Under MIN_BAR_PX the details go first, then the line splits.
const MIN_BAR_PX = 24
const MAX_BAR_PX = 80

const label = (kind: string) => LABELS[kind] ?? kind.replace(/_/g, ' ')
const tone = (percent: number) => (percent >= 95 ? 'error' : percent >= 80 ? 'warning' : undefined)
const tokens = (n: number) =>
  n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`
// Cells a text needs at the band's character width.
const cells = (text: string) => Math.ceil((text.length * CHAR_PX) / CELL_PX)

const bar = (percent: number, width: number) => {
  const fill = percent >= 95 ? '#e5484d' : percent >= 80 ? '#e0a030' : '#2f7de1'
  const filled = Math.round((Math.min(percent, 100) / 100) * width)
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="8" viewBox="0 0 ${width} 8">` +
    `<rect width="${width}" height="8" rx="4" fill="#808080" fill-opacity="0.3"/>` +
    `<rect width="${filled}" height="8" rx="4" fill="${fill}"/></svg>`
  )
}

const until = (iso: string, now: number) => {
  const minutes = Math.max(0, Math.round((Date.parse(iso) - now) / 60_000))
  if (minutes < 60) return `${minutes}m`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`
}

const isOnDesktop = async ($: EngineInterface) => (await $.session.surfaces()).includes('desktop')

// The desktop app's usage card has the per-model window ("Weekly · Fable") the engine's
// rate-limit headers do not. Fall back to the engine's five_hour / seven_day pair.
const appLimits = async ($: EngineInterface): Promise<Limit[] | null> => {
  try {
    const res = await $.mcp.call('ccd_session_mgmt', 'get_usage', {})
    if (res.isError) return null
    const text = res.content.find(b => b.type === 'text') as { text: string } | undefined
    const plan = text ? JSON.parse(text.text).plan : null
    if (!plan || plan.status !== 'ok' || !Array.isArray(plan.windows)) return null
    return plan.windows.map((w: { label: string; percentUsed: number; resetsAt?: string }) => ({
      kind: w.label,
      percent: Math.round(w.percentUsed),
      resetsAt: w.resetsAt ?? null,
    }))
  } catch {
    return null
  }
}

// Counts compact_boundary rows in the session's whole transcript file. The file outgrows
// $.fs.read's 4 MiB cap, and a hook-side counter misses compactions made before the mod
// loaded, so grep reads it on the host.
const compactions = async ($: EngineInterface) => {
  try {
    const script =
      'cat "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/"$1".jsonl 2>/dev/null | ' +
        "grep -cF '\"subtype\":\"compact_boundary\"'"
    const { stdout } = await $.process.run(['sh', '-c', script, 'sh', await $.session.id()])
    return parseInt(stdout, 10) || 0
  } catch {
    return 0
  }
}

const refresh = async ($: EngineInterface) => {
  if (!(await isOnDesktop($))) return

  const [usage, now, fromApp, compacts] = await Promise.all([
    $.session.usage({ breakdown: 'summary' }),
    $.clock.now(),
    appLimits($),
    compactions($),
  ])
  const limits: Limit[] =
    fromApp ?? usage.rateLimits.map(r => ({ kind: r.kind, percent: r.percentUsed, resetsAt: r.resetsAt ?? null }))
  // Measure against the auto-compact window when a smaller one is set, as /context does.
  const { tokens: contextTokens, window: modelWindow, breakdown } = usage.context
  const contextWindow = breakdown?.isAutoCompactEnabled ? Math.min(modelWindow, breakdown.rawMaxTokens) : modelWindow

  const snap: Snapshot = {
    at: now,
    compacts,
    contextPercent: contextTokens === undefined ? null : Math.round((contextTokens / contextWindow) * 100),
    contextTokens: contextTokens ?? null,
    contextWindow,
    limits,
  }
  await update($, snapshot, () => snap)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await refresh($)
    $.clock.every(REFRESH_MS, () => void refresh($))
    return started
  })

  on('session.attach', { surface: 'desktop' }, async ($, e, next) => {
    const attached = await next(e)
    await refresh($)
    return attached
  })

  on('session.measure', async ($, e, next) => {
    const measured = await next(e)
    await refresh($)
    return measured
  })

  on('session.compact', async ($, e, next) => {
    const compacted = await next(e)
    if (!e.agentId && e.trigger !== 'precompute' && !compacted.skip) await refresh($)
    return compacted
  })

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    if (!e.agentId) await refresh($)
    return completed
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'desktop' || e.props.hasSurvey) return next(e)

    const snap = await read($, snapshot)
    if (snap === null) return next(e)

    const { Box, Svg, Text } = $.ui.resolve(e)

    type Meter = { name: string; percent: number | null; detail: string }
    const used = snap.contextTokens === null ? '' : `${tokens(snap.contextTokens)}/${tokens(snap.contextWindow)}`
    // Non-breaking spaces keep each text on one row whatever its box measures.
    const keep = (text: string) => text.replace(/ /g, ' ')
    const resets = (l: Limit) => (l.resetsAt ? until(l.resetsAt, snap.at) : '')
    // Limits that reset together show the countdown once, on the last of them.
    const isLast = (l: Limit, i: number) => !snap.limits.slice(i + 1).some(o => resets(o) === resets(l))
    const meters: Meter[] = [
      { name: `Ctx-${snap.compacts ?? 0}`, percent: snap.contextPercent, detail: used.replace(/k\//, '/') },
      ...snap.limits.map((l, i) => ({
        name: label(l.kind),
        percent: l.percent,
        detail: resets(l) && isLast(l, i) ? keep(`↻ ${resets(l)}`) : '',
      })),
    ]

    // A grid of `cols` columns: per column one label width and one detail width, so every
    // row's parts line up, and one bar width shared by all meters.
    const availPx = e.props.bodyColumns * CELL_PX * SPARE
    const layout = (cols: number, hasDetail: boolean) => {
      const detail = (m: Meter) => (hasDetail ? m.detail : '')
      const widest = (c: number, text: (m: Meter) => string) =>
        Math.max(0, ...meters.filter((_, i) => i % cols === c).map(m => cells(text(m))))
      const colsAt = [...Array(cols).keys()].map(c => ({ label: widest(c, m => m.name), detail: widest(c, detail) }))
      const fixedPx =
        colsAt.reduce((sum, c) => sum + (c.label + PERCENT_CELLS + c.detail + 3 * GAP) * CELL_PX, 0) +
          (cols - 1) * COLUMN_GAP * CELL_PX
      const barPx = Math.min(MAX_BAR_PX, Math.floor((availPx - fixedPx) / cols))
      return { cols, colsAt, detail, barPx, isOk: barPx >= MIN_BAR_PX }
    }
    // All meters on 1 line when they fit, with their details and then without, else 2 columns, else 1.
    const tries = [layout(meters.length, true), layout(meters.length, false), layout(2, true), layout(1, true)]
    const grid = tries.find(t => t.isOk) ?? tries[3]!
    const barPx = Math.max(MIN_BAR_PX, grid.barPx)

    const meter = (m: Meter, i: number) => {
      const col = grid.colsAt[i % grid.cols]!
      return (
        <Box flexDirection="row" alignItems="center" columnGap={GAP} flexShrink={0}>
          <Box minWidth={col.label} flexShrink={0}>
            <Text>{m.name}</Text>
          </Box>
          <Svg source={bar(m.percent ?? 0, barPx)} alt={`${m.name} ${m.percent ?? 0}% used`} width={barPx} height={8} />
          <Box minWidth={PERCENT_CELLS} flexShrink={0}>
            <Text color={m.percent === null ? undefined : tone(m.percent)} dimColor={m.percent === null}>
              {m.percent === null ? '–' : `${m.percent}%`}
            </Text>
          </Box>
          <Box minWidth={col.detail} flexShrink={0}>
            <Text dimColor>{grid.detail(m)}</Text>
          </Box>
        </Box>
      )
    }
    const rows = [...Array(Math.ceil(meters.length / grid.cols)).keys()].map(r =>
      meters.slice(r * grid.cols, (r + 1) * grid.cols))

    return (
      <Box flexDirection="column">
        {rows.map((row, r) => (
          <Box flexDirection="row" columnGap={COLUMN_GAP}>
            {row.map((m, i) => meter(m, r * grid.cols + i))}
          </Box>
        ))}
      </Box>
    )
  })
}
