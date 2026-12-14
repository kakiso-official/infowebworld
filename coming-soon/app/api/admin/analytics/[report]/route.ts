import type { NextRequest } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { REPORTS, ACTIONS } from '@/lib/analytics/reports'
import { parseReportParams } from '@/lib/analytics/query'
import { isMissingTable, missingAnalyticsTables } from '@/lib/analytics/db'

/**
 * GET  /api/admin/analytics/{report}?range=28d&tz=Asia/Kolkata&compare=previous&f.channel=...
 * POST /api/admin/analytics/{action}
 *
 * Admin-only (iww_adm_token). Every report is a module in lib/analytics/reports.
 * When the an_* tables don't exist yet, answers 503 { needsMigration, missingTables }
 * so the UI can show "run database/migration-analytics-v1.sql".
 */
export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' }

/* Short-lived memory cache for report responses (Dec 2026). Most reports scan
   up to a month of an_* rows, which are mostly bot traffic, so a view costs
   seconds on the shared DB. The same report with the same params is answered
   from memory for 2 minutes; up to 10 minutes old it is answered instantly
   while one background refresh runs. Live views (realtime, health) and the
   single session / visitor lookups always run fresh; any POST action clears
   the cache. Admin-only data in this server process, never a shared cache. */
const REPORT_FRESH_MS = 2 * 60_000
const REPORT_STALE_MS = 10 * 60_000
const REPORT_CACHE_MAX = 300
const UNCACHED_REPORTS = new Set(['realtime', 'health', 'session', 'visitor'])
const reportCache = new Map<string, { at: number; data: unknown }>()
const reportRuns = new Map<string, Promise<unknown>>()

function reportKey(report: string, params: URLSearchParams): string {
  const pairs = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
  return `${report}?${new URLSearchParams(pairs).toString()}`
}

function cachedReport(key: string, compute: () => Promise<unknown>): Promise<unknown> {
  const hit = reportCache.get(key)
  const age = hit ? Date.now() - hit.at : Infinity
  if (hit && age < REPORT_FRESH_MS) return Promise.resolve(hit.data)

  let pending = reportRuns.get(key)
  if (!pending) {
    pending = compute()
      .then((data) => {
        reportCache.delete(key)
        reportCache.set(key, { at: Date.now(), data })
        while (reportCache.size > REPORT_CACHE_MAX) {
          const oldest = reportCache.keys().next().value
          if (oldest === undefined) break
          reportCache.delete(oldest)
        }
        return data
      })
      .finally(() => { reportRuns.delete(key) })
    reportRuns.set(key, pending)
  }

  if (hit && age < REPORT_STALE_MS) {
    pending.catch(() => { /* keep serving the cached copy */ })
    return Promise.resolve(hit.data)
  }
  return pending
}

async function migrationResponse(): Promise<Response> {
  let missingTables: string[] = []
  try { missingTables = await missingAnalyticsTables() } catch { /* ignore */ }
  return Response.json({ needsMigration: true, missingTables }, { status: 503, headers: NO_STORE })
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ report: string }> }) {
  const guard = await requireAdmin(request)
  if (guard instanceof Response) return guard

  const { report } = await params
  const run = REPORTS[report]
  if (!run) return Response.json({ error: 'Unknown report' }, { status: 404, headers: NO_STORE })

  try {
    const params = request.nextUrl.searchParams
    const compute = () => run(parseReportParams(report, params))
    const data = UNCACHED_REPORTS.has(report)
      ? await compute()
      : await cachedReport(reportKey(report, params), compute)
    return Response.json(data, { headers: NO_STORE })
  } catch (err) {
    if (isMissingTable(err)) return migrationResponse()
    /* session?id= / visitor?id= that doesn't exist (bad id, or removed by
       retention): a real 404 so the UI can say so instead of "failed". */
    if (err instanceof Error && err.name === 'ReportNotFoundError') {
      return Response.json({ error: err.message, notFound: true }, { status: 404, headers: NO_STORE })
    }
    console.error(`[analytics] report ${report} failed:`, err)
    return Response.json({ error: 'Report failed' }, { status: 500, headers: NO_STORE })
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ report: string }> }) {
  const guard = await requireAdmin(request)
  if (guard instanceof Response) return guard

  const { report } = await params
  const action = ACTIONS[report]
  if (!action) return Response.json({ error: 'Unknown action' }, { status: 404, headers: NO_STORE })

  /* An action can change what reports show, so drop every cached report. */
  reportCache.clear()

  try {
    return await action(request, guard)
  } catch (err) {
    if (isMissingTable(err)) return migrationResponse()
    console.error(`[analytics] action ${report} failed:`, err)
    return Response.json({ error: 'Action failed' }, { status: 500, headers: NO_STORE })
  }
}
