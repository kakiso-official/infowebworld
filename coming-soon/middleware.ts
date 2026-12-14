import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { SECTOR_URL_SEGMENTS } from '@/lib/sector-paths'
import { isCountryDirectoryPath, routeCountryDirectoryPath } from '@/lib/country-paths'

/* ── Bot user-agents blocked at the edge ──
   robots.txt already disallows these, but robots is voluntary — MJ12bot,
   Bytespider and friends ignore it and each full crawl of the category
   space costs real Vercel money (April 2026 + July 2026 quota incidents).
   A middleware 403 is a single edge request: no function render, no DB,
   no origin transfer. Search engines we want (Googlebot, Bingbot,
   DuckDuckBot) and AEO answer-engine bots (OAI-SearchBot, PerplexityBot,
   ClaudeBot, Applebot) are NOT in this list. */
const BLOCKED_UA_RE = /AhrefsBot|SemrushBot|DotBot|MJ12bot|BLEXBot|DataForSeoBot|serpstatbot|PetalBot|Bytespider|CCBot|GPTBot|Amazonbot|meta-externalagent|SeekportBot|Timpibot|ImagesiftBot|magpie-crawler|Scrapy|HeadlessChrome/i

/* ── Exact-match indexable static pages ── */
const INDEXABLE_PATHS = new Set([
  '', '/',
  '/business',
  '/business/plans',
  '/categories',
  '/about',
  '/terms',
  '/privacy',
  '/cookies',
  '/content-guidelines',
  '/do-not-sell',
  '/faqs',
  '/help',
  '/glossary',
  '/category-guides',
  '/removals',
  '/agencies',
  '/affiliates',
  '/media',
  '/investors',
  '/team',
  '/team/past',
  '/insights',
  '/write-review',
  /* The six sector landings (moved from /{sector}, Oct 2026) — see
     lib/sector-paths.ts. Their category pages live under them. */
  '/ai-si-directory',
  '/saas-directory',
  '/it-directory',
  '/startup-directory',
  '/local-businesses-directory',
  '/professional-service-directory',
])

/* The OLD L1 sector URL prefixes (/software-saas, /software-saas/...).
   next.config.ts 308s them to the directory URLs before middleware runs;
   kept so a slipped-through request isn't stamped noindex. */
const SECTOR_SLUGS = new Set([
  'ai-ml', 'software-saas', 'it-services-agencies',
  'startups-innovation', 'local-businesses', 'professional-services',
])

function shouldNoindex(pathname: string): boolean {
  if (INDEXABLE_PATHS.has(pathname)) return false

  const segments = pathname.split('/').filter(Boolean)

  /* /{sector} — the old L1 landing URLs. They 308 to the directory URLs
     above in next.config.ts before middleware runs; kept as a safety net. */
  if (segments.length === 1 && SECTOR_SLUGS.has(segments[0])) return false

  /* /{sector path}/{categorySlug} — L2/L3/L4/L5 category detail pages AND
     the view-all-sub-categories-{sector} index pages, under each sector's
     directory path (/saas-directory/crm-platforms; lib/sector-paths.ts).
     Both are indexable here: the page's own meta-robots makes the per-page
     decision via isCategoryIndexable (lib/category-indexing.ts: L2/L3
     always, L4/L5 only with listings), and the view-all pages carry a full
     @graph (CollectionPage + ItemList + Dataset + DefinedTermSet + HowTo +
     sector-specific FAQ) — a real AEO/GEO surface. */
  if (segments.length === 2 && (SECTOR_URL_SEGMENTS.has(segments[0]) || SECTOR_SLUGS.has(segments[0]))) return false

  /* Country directory (Oct 2026): the /countries index, the country hubs
     /{country}-business-directory and their sector pages
     /{country}-business-directory/{segment}. Not blanket-noindexed here —
     the page's own metadata decides (robots is index,follow only once the
     country/pair clears COUNTRY_INDEX_MIN_LISTINGS; see lib/country-paths.ts
     + app/countries/*). The old /countries/{country}/... URLs 308 below. */
  if (segments[0] === 'countries' && segments.length <= 3) return false
  if (isCountryDirectoryPath(pathname)) return false

  /* Individual listing + company profile pages. */
  if (segments.length === 2 && (segments[0] === 'listing' || segments[0] === 'profile')) return false

  /* Product comparison pages — let the page's own metadata decide index vs
     noindex (real 2-4 product comparisons are index+follow; empty, invalid-
     slug, and single-product variants set their own noindex). Without this,
     the blanket header below would noindex every /compare URL regardless. */
  if (segments.length === 2 && segments[0] === 'compare') return false

  /* Blog index + posts. */
  if (segments[0] === 'blog') return false

  /* InfoWebWorld for Developers (Oct 2026): /developers, /developers/open-source/...,
     /developers/free-apis/... Each page sets its own meta robots from
     lib/developers/indexing.ts (index only with enough real, verified data). */
  if (segments[0] === 'developers') return false

  /* Sector standalone routes used by the legacy /sector/<slug> path. */
  if (segments[0] === 'sector' && segments.length === 2) return false

  /* Everything else (auth, admin, signup, dashboard, settings, etc.) stays noindex. */
  return true
}

/* Routes that serve per-user content — must never be cached in a shared cache.
   This includes the business dashboard and the admin panel. A previous version
   of this file unconditionally set CDN-Cache-Control: public, s-maxage=3600 on
   every response, which would have allowed the Vercel edge to serve one user's
   logged-in dashboard HTML to the next visitor. Auth paths now get explicit
   no-store on every cache layer. */
const AUTH_PATH_RE = /(^|\/)(dashboard|iww-hq)(\/|$)/

/** Apply noindex header to non-indexable pages + all vercel.app requests, then
    cache headers per route class:
    - Auth paths (/dashboard, /iww-hq): hard no-store on browser, CDN, and
      Vercel's own CDN — never share a logged-in response.
    - Public pages: short browser cache + Vercel edge cache for instant back /
      forward navigation. */
function applyHeaders(response: NextResponse, pathname: string, isVercelApp: boolean) {
  if (isVercelApp || shouldNoindex(pathname)) {
    /* Search results stay out of the index but keep their links crawlable
       (follow) so PageRank flows to the listings + categories they surface. */
    const robots = (!isVercelApp && pathname === '/search') ? 'noindex, follow' : 'noindex, nofollow'
    response.headers.set('X-Robots-Tag', robots)
  }

  if (AUTH_PATH_RE.test(pathname)) {
    response.headers.set('Cache-Control', 'private, no-store, no-cache, must-revalidate, max-age=0')
    response.headers.set('CDN-Cache-Control', 'no-store')
    response.headers.set('Vercel-CDN-Cache-Control', 'no-store')
    response.headers.set('Cloudflare-CDN-Cache-Control', 'no-store')
    return
  }

  /* Every public page gets the Cloudflare edge policy (see CF_EDGE_CACHE). */
  response.headers.set('Cloudflare-CDN-Cache-Control', CF_EDGE_CACHE)

  /* ISR routes (/listing, /profile) manage their own freshness via
     revalidate=172800. The old unconditional CDN-Cache-Control s-maxage=3600
     here forced the edge to re-fetch every one of the ~6.5K pages from
     origin up to 48x more often than designed (verified live:
     X-Vercel-Cache STALE at 16h). Leave their other headers alone. */
  if (ISR_PATH_RE.test(pathname)) {
    return
  }

  /* Directory content (categories, sectors, blog, compare) changes slowly.
     24h edge TTL + a short SWR window collapses the hourly re-render churn
     across the ~9K crawlable category URLs into at most one render per URL
     per region per day. */
  if (LONG_CACHE_RE.test(pathname)) {
    response.headers.set('CDN-Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=3600')
    response.headers.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600')
    return
  }

  response.headers.set('CDN-Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=3600')
  response.headers.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
}

/* Cloudflare edge cache (Dec 2026). Cloudflare reads Cloudflare-CDN-Cache-Control
   ahead of every other cache header and browsers ignore it, so this sets ONLY
   Cloudflare's copy of a public page:
   - max-age=600: a copy is fresh for 10 min. Cloudflare is NOT purged by
     revalidatePath or a deploy, so edits, approvals and a missing page that
     goes live show up within ~10 min.
   - stale-while-revalidate=86400: for a day after that, Cloudflare answers
     instantly from its copy and refreshes it in the background, so rarely
     visited pages stay fast too. (s-maxage would turn that off, hence max-age.)
   Inert until the Cloudflare Cache Rule ("Use cache-control header if present,
   bypass cache if not") is switched on; Always Online must be off for the
   stale-while-revalidate part. Pages served here read no cookies, so one
   cached copy is right for every visitor. */
const CF_EDGE_CACHE = 'public, max-age=600, stale-while-revalidate=86400'

/* /listing + /profile are real ISR routes with their own 48h revalidate. */
const ISR_PATH_RE = /^\/(listing|profile)\//

/* Slow-changing public directory surfaces — safe at a 24h edge TTL.
   Blog is deliberately NOT here: new posts should surface within the
   default 1h edge TTL, not a day later. */
const LONG_CACHE_RE = /^\/(ai-ml|ai-si-directory|software-saas|saas-directory|it-services-agencies|it-directory|startups-innovation|startup-directory|local-businesses|local-businesses-directory|professional-services|professional-service-directory|categories|sector|compare|compare-companies|all|countries|developers(?!\/search)|[a-z0-9-]+-business-directory)(\/|$)/

/* ── Removed country URL space ──
   The site used to serve /{country}/* URLs (/uk/blog, /us/ai-ml, bare /uk, …).
   Those are gone. We REWRITE them to /url-removed (handler below), which renders
   the real branded site 404 (app/not-found.tsx — navbar, footer, styles) with a
   TRUE 404 status, instead of a bare middleware-authored HTML string. Why a
   rewrite, and not a redirect or just the catch-all:
     - a redirect would keep Google following/holding the old URL, and
     - the app/[...segments] catch-all calls notFound() but, under
       `dynamic = 'force-dynamic'`, its shell streams with a 200 status BEFORE
       notFound() throws — a soft-404 (HTTP 200) Google treats as a live page.
       /url-removed has no dynamic config, so it renders non-streamed and its
       notFound() returns a real 404 (streamed → 200, non-streamed → 404).
   The (\/|$) boundary keeps real routes safe: /insights, /investors,
   /categories, /glossary, /us... never match (they need a / or end after the
   country code). */
const COUNTRY_PREFIX_RE = /^\/(in|us|uk|ca|au|eu|global)(\/|$)/

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl
  const isVercelApp = request.headers.get('host')?.includes('vercel.app') ?? false

  /* Impolite crawlers get a 403 straight from the edge — before any
     function invocation, DB query, or origin transfer is billed. */
  const ua = request.headers.get('user-agent') || ''
  if (BLOCKED_UA_RE.test(ua)) {
    return new NextResponse(null, { status: 403 })
  }

  /* Removed country URL space → rewrite to /url-removed so the visitor keeps
     their original URL but gets the real branded 404 page with a TRUE 404
     status (see COUNTRY_PREFIX_RE above for why a rewrite, not a redirect or
     the soft-404'ing catch-all). Cached at the edge — bots retry these dead
     URLs for months and each retry was a full origin round-trip. */
  if (COUNTRY_PREFIX_RE.test(pathname)) {
    const gone = NextResponse.rewrite(new URL('/url-removed', request.url))
    gone.headers.set('x-robots-tag', 'noindex, nofollow')
    gone.headers.set('cdn-cache-control', 'public, s-maxage=86400')
    gone.headers.set('cache-control', 'public, max-age=3600')
    return gone
  }

  /* Forward the pathname to server components via a request header so the
     shared InfoPageShell can auto-generate per-page JSON-LD (canonical URL,
     breadcrumbs) without each page having to plumb it through props. */
  const requestHeaders = new Headers(request.headers)
  requestHeaders.set('x-pathname', pathname)

  /* Country directory (Oct 8 2026 URL change, lib/country-paths.ts):
     /us-business-directory[/{sector path}] is served by the
     app/countries/[country] routes under its own URL; the Oct 7 URLs
     (/countries/united-states[/...]), short-name aliases and wrong-case
     variants 308 to it in one hop, query string kept (?page=N). */
  const countryRoute = routeCountryDirectoryPath(pathname)
  if (countryRoute) {
    if (countryRoute.kind === 'gone') {
      const gone = NextResponse.rewrite(new URL('/url-removed', request.url))
      gone.headers.set('x-robots-tag', 'noindex, nofollow')
      return gone
    }
    const url = request.nextUrl.clone()
    url.pathname = countryRoute.path
    if (countryRoute.kind === 'redirect') return NextResponse.redirect(url, 308)
    const rewritten = NextResponse.rewrite(url, { request: { headers: requestHeaders } })
    applyHeaders(rewritten, pathname, isVercelApp)
    return rewritten
  }

  const response = NextResponse.next({ request: { headers: requestHeaders } })
  applyHeaders(response, pathname, isVercelApp)
  return response
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|api|iww-hq|sitemap|favicon|logo|uploads|og-image|icon\\.svg|robots\\.txt).*)',
  ],
}
