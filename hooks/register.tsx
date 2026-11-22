// Context and plan-limit meters above the desktop prompt, on 1 line when the band is wide enough.
// Trimmed from centminmod/desktop-statusline v0.2.0 (MIT): same data, only the meters drawn.
// The context label carries the session's compaction count (Context-0, Context-1, ...).
// The plan limits come from the desktop app's usage card and are shared between sessions through the mod's
// store, so the Fable bar draws in every chat, also one whose own lookup failed.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Limit, Snapshot } from '../types'

const snapshot = atom({ plugin: 'ctx-meters', key: 'snap' } as const, null)

const REFRESH_MS = 60_000
// App limits that any session stored in the last SHARED_MS are used as they are, so the open sessions make 1
// lookup a minute between them. When the lookup fails, stored limits up to STALE_MS old still draw.
const SHARED_MS = 55_000
const STALE_MS = 6 * 3_600_000
const FABLE = 'Weekly · Fable'
// Each limit's label and the short form it takes when the line is too narrow.
const LABELS: Record<string, [string, string]> = {
  five_hour: ['5-hour', '5h'],
  seven_day: ['Weekly', 'Wk'],
  '5-hour limit': ['5-hour', '5h'],
  'Weekly · all models': ['Weekly', 'Wk'],
  [FABLE]: ['Fable', 'Fable'],
}
const GAP = 1
const COLUMN_GAP = 2
// Desktop metrics in CSS px, measured off retina captures of the band: a cell (a gap or minWidth unit) is 7.2px,
// a bodyColumns column 7.8px, taken a little under so the line never outgrows the band.
const CELL_PX = 7.2
const COLUMN_PX = 7.6
// Bars stay short so all meters share 1 line. Under MIN_BAR_PX the week's label shortens, then the details go,
// then the line splits.
const MIN_BAR_PX = 24
const MAX_BAR_PX = 110

const tone = (percent: number) => (percent >= 95 ? 'error' : percent >= 80 ? 'warning' : undefined)
const tokens = (n: number) =>
  n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`
// Px a text takes in the band's font, by glyph class (wide, narrow, capital, digit, else 6.8). Each class is
// rounded up, so the sum runs 4-17% over what the capture measures and a line that fits here fits on screen.
const GLYPHS: [RegExp, number][] = [[/[WMmw%↻]/, 11], [/[iljtfr\-/.: \u00a0]/, 4.5], [/[A-Z]/, 8.5], [/\d/, 7.3]]
const px = (text: string) => [...text].reduce((sum, ch) => sum + (GLYPHS.find(([re]) => re.test(ch))?.[1] ?? 6.8), 0)
// Cells a text is given: its width with hours, minutes and percents taken as 2 digits and used tokens as 3, so
// the line does not move when a number grows by a digit.
const room = (text: string) =>
  Math.ceil(
    px(text.replace(/\d+(?=[hm%])/g, n => n.padStart(2, '0')).replace(/^\d+(?=\/)/, n => n.padStart(3, '0'))) /
      CELL_PX,
  )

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

// The desktop app's usage card has the per-model window ("Weekly · Fable") the engine's rate-limit headers do
// not. The limits are the account's, so a session stores what it looked up and the others reuse it: within
// SHARED_MS instead of a lookup of their own, and up to STALE_MS when their lookup fails. Returns null when
// there is neither, and the caller falls back to the engine's five_hour / seven_day pair.
const appLimits = async ($: EngineInterface, now: number): Promise<Limit[] | null> => {
  const kept = (await $.store.get('limits').catch(() => undefined)) as { at: number; limits: Limit[] } | undefined
  if (kept && now - kept.at < SHARED_MS) return kept.limits

  let why: string
  try {
    const res = await $.mcp.call('ccd_session_mgmt', 'get_usage', {})
    const text = res.content.find(b => b.type === 'text') as { text: string } | undefined
    const plan = !res.isError && text ? JSON.parse(text.text).plan : null
    if (plan && plan.status === 'ok' && Array.isArray(plan.windows)) {
      const limits: Limit[] = plan.windows.map((w: { label: string; percentUsed: number; resetsAt?: string }) => ({
        kind: w.label,
        percent: Math.round(w.percentUsed),
        resetsAt: w.resetsAt ?? null,
      }))
      await $.store.set('limits', { at: now, limits }).catch(() => {})

      return limits
    }
    why = res.isError ? `error: ${text?.text ?? ''}` : `plan status: ${plan?.status ?? 'none'}`
  } catch (err) {
    why = String(err)
  }
  // Keeps the last failed lookup's reason in the store file, to tell why a chat drew no fresh limits.
  await $.store.set('failed', { at: now, why: why.slice(0, 300) }).catch(() => {})

  return kept && now - kept.at < STALE_MS ? kept.limits : null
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

  const now = await $.clock.now()
  const [usage, fromApp, compacts] = await Promise.all([
    $.session.usage({ breakdown: 'summary' }),
    appLimits($, now),
    compactions($),
  ])
  const limits: Limit[] =
    fromApp ?? usage.rateLimits.map(r => ({ kind: r.kind, percent: r.percentUsed, resetsAt: r.resetsAt ?? null }))
  // The Fable bar always draws, empty when no session has its figure yet.
  if (!limits.some(l => l.kind === FABLE)) limits.push({ kind: FABLE, percent: null, resetsAt: null })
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

    type Meter = { name: string; short: string; percent: number | null; detail: string }
    const used = snap.contextTokens === null ? '' : `${tokens(snap.contextTokens)}/${tokens(snap.contextWindow)}`
    // Non-breaking spaces keep each text on one row whatever its box measures.
    const keep = (text: string) => text.replace(/ /g, '\u00a0')
    const resets = (l: Limit) => (l.resetsAt ? until(l.resetsAt, snap.at) : '')
    // Limits that reset together show the countdown once, on the last of them.
    const isLast = (l: Limit, i: number) => !snap.limits.slice(i + 1).some(o => resets(o) === resets(l))
    const context = `Context-${snap.compacts ?? 0}`
    const meters: Meter[] = [
      { name: context, short: context, percent: snap.contextPercent, detail: used.replace(/k\//, '/') },
      ...snap.limits.map((l, i) => ({
        name: LABELS[l.kind]?.[0] ?? l.kind.replace(/_/g, ' '),
        short: LABELS[l.kind]?.[1] ?? l.kind.replace(/_/g, ' '),
        percent: l.percent,
        detail: resets(l) && isLast(l, i) ? keep(`↻ ${resets(l)}`) : '',
      })),
    ]
    const percent = (m: Meter) => (m.percent === null ? '–' : `${m.percent}%`)

    // A grid of `cols` columns with one bar width shared by all meters. A column's parts take the room of its
    // widest text, in whole cells, so the rows line up and a growing number moves nothing.
    const availPx = e.props.bodyColumns * COLUMN_PX
    const layout = (cols: number, isShort: boolean, hasDetail: boolean) => {
      const name = (m: Meter) => (isShort ? m.short : m.name)
      const detail = (m: Meter) => (hasDetail ? m.detail : '')
      const widest = (c: number, text: (m: Meter) => string) =>
        Math.max(0, ...meters.filter((_, i) => i % cols === c).map(m => room(text(m))))
      const colsAt = [...Array(cols).keys()].map(c => ({
        label: widest(c, name),
        percent: widest(c, percent),
        detail: widest(c, detail),
      }))
      const fixed =
        colsAt.reduce((sum, c) => sum + c.label + c.percent + c.detail + (c.detail > 0 ? 3 : 2) * GAP, 0) +
          (cols - 1) * COLUMN_GAP
      const barPx = Math.min(MAX_BAR_PX, Math.floor((availPx - fixed * CELL_PX) / cols))

      return { cols, colsAt, name, detail, barPx, isOk: barPx >= MIN_BAR_PX }
    }
    // All meters on 1 line when they fit: as they are, then with the short labels, then without the details.
    // Else 2 columns, else 1.
    const n = meters.length
    const tries = [
      layout(n, false, true),
      layout(n, true, true),
      layout(n, true, false),
      layout(2, false, true),
      layout(1, false, true),
    ]
    const grid = tries.find(t => t.isOk) ?? tries[4]!
    const barPx = Math.max(MIN_BAR_PX, grid.barPx)

    // On 1 line the last meter's detail ends at the band's right edge, whatever room its slot keeps.
    const last = grid.cols === n ? n - 1 : -1
    const meter = (m: Meter, i: number) => {
      const col = grid.colsAt[i % grid.cols]!
      return (
        <Box flexDirection="row" alignItems="center" columnGap={GAP} flexShrink={0}>
          <Box minWidth={col.label} flexShrink={0}>
            <Text>{grid.name(m)}</Text>
          </Box>
          <Svg source={bar(m.percent ?? 0, barPx)} alt={`${m.name} ${m.percent ?? 0}% used`} width={barPx} height={8} />
          <Box minWidth={col.percent} flexShrink={0}>
            <Text color={m.percent === null ? undefined : tone(m.percent)} dimColor={m.percent === null}>
              {percent(m)}
            </Text>
          </Box>
          {col.detail > 0 && (
            <Box
              minWidth={col.detail}
              flexShrink={0}
              flexDirection="row"
              justifyContent={i === last ? 'flex-end' : 'flex-start'}
            >
              <Text dimColor>{grid.detail(m)}</Text>
            </Box>
          )}
        </Box>
      )
    }
    const rows = [...Array(Math.ceil(meters.length / grid.cols)).keys()].map(r =>
      meters.slice(r * grid.cols, (r + 1) * grid.cols))
    // 1 line spreads its meters edge to edge with equal gaps. A meter the estimate got wrong wraps to the next
    // line instead of being cut off.
    const spread = rows.length === 1 ? 'space-between' : 'flex-start'

    return (
      <Box flexDirection="column">
        {rows.map((row, r) => (
          <Box flexDirection="row" flexWrap="wrap" justifyContent={spread} columnGap={COLUMN_GAP}>
            {row.map((m, i) => meter(m, r * grid.cols + i))}
          </Box>
        ))}
      </Box>
    )
  })
}
