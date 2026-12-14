import { NextRequest } from 'next/server'
import { query, queryOne, execute } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import { saveLocalBusinessFields } from '@/lib/local-business'
import { checkRateLimit } from '@/lib/rate-limit'
import { getClientIp } from '@/lib/tracking'
import { getUserFromRequest } from '@/lib/user-auth'
import { getUserHighestPaidPlan } from '@/lib/user-plan'
import { TIER_RANK, type PlanTier } from '@/lib/user-plan-types'
import { notifyOnNewSubmission } from '@/lib/notify-submission'
import { trackServerEvent } from '@/lib/analytics/server-events'

/**
 * GET /api/submissions — admin moderation feed.
 * Admin-only: returns every submission with full columns (emails, IPs, etc.),
 * so it must be gated. The admin console loads the whole set and does its own
 * search / filtering / sorting client-side. High LIMIT is a runaway guard only.
 */
export async function GET(request: NextRequest) {
  const guard = await requireAdmin(request)
  if (guard instanceof Response) return guard

  const view = request.nextUrl.searchParams.get('view')
  const idsParam = request.nextUrl.searchParams.get('ids')

  try {
    /* ?ids=1,2,3 - full rows for specific listings (max 25): the moderation
       console's detail pane and its look-ahead prefetch. */
    if (idsParam !== null) {
      const ids = [...new Set(
        idsParam.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0),
      )].slice(0, 25)
      if (ids.length === 0) return Response.json([])
      const rows = await query(
        `SELECT s.*, p.name as plan_name, p.slug as plan_slug,
                c.name as category_name, c.slug as category_slug, c.color as category_color, c.icon as category_icon,
                co.name as country_name
           FROM submissions s
           LEFT JOIN plans p ON p.id = s.plan_id
           LEFT JOIN categories c ON c.id = s.category_id
           LEFT JOIN countries co ON co.id = s.country_id
          WHERE s.id IN (${ids.map(() => '?').join(',')})`,
        ids,
      )
      return Response.json(rows)
    }

    /* ?view=list - slim rows for the moderation list: only what the list,
       filters, search and counters read. The full rows below were 29 MB
       (3 MB gzipped) for 7.4K listings on Dec 14 2026; this is ~10x smaller. */
    if (view === 'list') {
      const rows = await query(`
        SELECT s.id, s.company_name, s.contact_name, s.email, s.slug, s.status, s.listing_mode,
               s.logo_url, s.verified, s.created_at,
               p.name as plan_name, p.slug as plan_slug,
               c.name as category_name,
               co.name as country_name
        FROM submissions s
        LEFT JOIN plans p ON p.id = s.plan_id
        LEFT JOIN categories c ON c.id = s.category_id
        LEFT JOIN countries co ON co.id = s.country_id
        ORDER BY s.created_at DESC LIMIT 50000
      `)
      return Response.json(rows)
    }

    const rows = await query(`
      SELECT s.*, p.name as plan_name, p.slug as plan_slug,
             c.name as category_name, c.slug as category_slug, c.color as category_color, c.icon as category_icon,
             co.name as country_name
      FROM submissions s
      LEFT JOIN plans p ON p.id = s.plan_id
      LEFT JOIN categories c ON c.id = s.category_id
      LEFT JOIN countries co ON co.id = s.country_id
      ORDER BY s.created_at DESC LIMIT 50000
    `)
    return Response.json(rows)
  } catch (err) {
    console.error('GET /api/submissions error:', err)
    return Response.json({ error: 'Server error' }, { status: 500 })
  }
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export async function POST(request: NextRequest) {
  try {
    const ip = await getClientIp()

    const limited = await checkRateLimit(ip, 'submission', 3, 300)
    if (!limited) {
      return Response.json({ error: 'Too many requests. Please try again later.' }, { status: 429 })
    }

    const body = await request.json()

    /* Listing mode — defaults to product so existing API callers keep
       working unchanged. Company listings travel through the same POST
       endpoint with mode='company'. */
    const listingMode: 'product' | 'company' =
      body.listingMode === 'company' ? 'company' : 'product'

    const required = ['companyName', 'contactName', 'email', 'country', 'tagline']
    for (const field of required) {
      if (!body[field] || (typeof body[field] === 'string' && !body[field].trim())) {
        return Response.json({ error: `${field} is required` }, { status: 400 })
      }
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!emailRegex.test(body.email.trim())) {
      return Response.json({ error: 'Invalid email address' }, { status: 400 })
    }

    // Look up category_id
    let categoryId: number | null = null
    if (body.category || body.categorySlug) {
      const catKey = body.categorySlug || body.category
      const cat = await queryOne(
        'SELECT id FROM categories WHERE slug = ? OR name = ? OR id = ? LIMIT 1',
        [catKey, catKey, catKey]
      )
      categoryId = cat ? Number(cat.id) : null
    }

    // Look up listing_type_id
    let listingTypeId: number | null = null
    if (body.listingTypeId) {
      listingTypeId = Number(body.listingTypeId)
    }

    // Look up country_id
    let countryId: number | null = null
    if (body.country) {
      const co = await queryOne(
        'SELECT id FROM countries WHERE name = ? OR id = ? LIMIT 1',
        [body.country, body.country]
      )
      countryId = co ? Number(co.id) : null
    }

    // Look up plan_id
    let planId: number | null = null
    if (body.plan) {
      const plan = await queryOne(
        'SELECT id FROM plans WHERE slug = ? OR id = ? LIMIT 1',
        [body.plan, body.plan]
      )
      planId = plan ? Number(plan.id) : null
    }

    // Attach the authenticated business user (if any) so it shows on their dashboard
    const authedUser = await getUserFromRequest(request)
    const userId: number | null = authedUser ? authedUser.id : null

    /* Paid-plan gate: a paid plan slug requires a logged-in user with at
       least that tier already paid for. Free tier (or missing slug) is open. */
    const requested = (typeof body.plan === 'string' ? body.plan : 'free') as PlanTier
    if (requested && requested !== 'free') {
      if (!authedUser) {
        return Response.json({ error: 'Login required for paid plans' }, { status: 401 })
      }
      const paidTier = await getUserHighestPaidPlan(authedUser.id)
      if (TIER_RANK[paidTier] < (TIER_RANK[requested] ?? 0)) {
        return Response.json(
          { error: 'Payment required for this plan tier', requiresPayment: true, plan: requested },
          { status: 402 }
        )
      }
    }

    const uuid = crypto.randomUUID()

    /* Slug rule: from this point onward, no random suffix is appended.
       The user-typed name is slugified directly, and a collision is a hard
       reject — the user picks a more distinct name.

       The check is GLOBAL, not per-mode. An earlier version scoped it with
       `AND COALESCE(listing_mode,'product') = ?` on the theory that
       /profile/<slug> and /listing/<slug> are separate namespaces — but
       the database disagrees: `uk_submissions_slug` (database/
       migration-listings-v2.sql:8) is a single-column UNIQUE KEY on slug
       alone. So a product slug colliding with a company slug slipped past
       this friendly 409 and blew up on the INSERT as a raw duplicate-key
       500. Match the constraint that actually exists. */
    const slug = slugify(body.companyName)
    if (!slug) {
      return Response.json(
        { error: 'Name must contain at least one letter or number.' },
        { status: 400 }
      )
    }
    const collision = await queryOne<{ id: number }>(
      `SELECT id FROM submissions WHERE slug = ? LIMIT 1`,
      [slug]
    )
    if (collision) {
      return Response.json(
        {
          error:
            listingMode === 'company'
              ? 'That company name is already taken on InfoWebWorld. Try a different name.'
              : 'That product name is already taken on InfoWebWorld. Try a different name.',
          code: 'SLUG_TAKEN',
        },
        { status: 409 }
      )
    }

    /* One-company-per-user enforcement. A user can have many product
       listings but only a single company profile (it represents *them*
       as a business). Edit-existing flows go through PUT, not this
       POST, so this only blocks fresh creates. */
    if (listingMode === 'company') {
      if (!authedUser) {
        return Response.json(
          { error: 'Login required to create a company profile' },
          { status: 401 }
        )
      }
      const existing = await queryOne<{ id: number; slug: string }>(
        `SELECT id, slug FROM submissions
          WHERE user_id = ? AND listing_mode = 'company'
          LIMIT 1`,
        [authedUser.id]
      )
      if (existing) {
        return Response.json(
          {
            error: 'You already have a company profile. Edit your existing one instead.',
            code: 'COMPANY_EXISTS',
            existingSlug: existing.slug,
          },
          { status: 409 }
        )
      }
    }

    /* parent_company_id linkage. Two paths:

       1) Explicit pick — the form sends parentCompanyId. We validate
          ownership so a client can't link to someone else's company.
       2) Auto-link — when the form sends nothing AND the user is
          authed AND they have a live company profile, auto-attach it.
          One-company-per-user means there's at most one match.

       The auto-link is the common case. New products from a company
       owner all show "Made by {Company} ↗" on the live page without
       any extra UI in the product form. */
    let parentCompanyId: number | null = null
    if (listingMode === 'product' && authedUser) {
      if (body.parentCompanyId) {
        const parent = await queryOne<{ id: number; user_id: number | null }>(
          `SELECT id, user_id FROM submissions
            WHERE id = ? AND listing_mode = 'company'
            LIMIT 1`,
          [Number(body.parentCompanyId)]
        )
        if (parent && parent.user_id === authedUser.id) {
          parentCompanyId = parent.id
        }
      } else {
        const myCompany = await queryOne<{ id: number }>(
          `SELECT id FROM submissions
            WHERE user_id = ? AND listing_mode = 'company'
              AND status IN ('active','paid')
            LIMIT 1`,
          [authedUser.id]
        )
        if (myCompany) parentCompanyId = myCompany.id
      }
    }

    // Handle JSON fields
    const arrJson = (v: unknown) => Array.isArray(v) && v.length > 0 ? JSON.stringify(v) : null
    const features = body.features ? JSON.stringify(body.features) : null
    const integrations = body.integrations ? JSON.stringify(body.integrations) : null
    const pricingTiers = body.pricingTiers ? JSON.stringify(body.pricingTiers) : null
    const screenshots = body.screenshots ? JSON.stringify(body.screenshots) : null
    const faqs = body.faqs ? JSON.stringify(body.faqs) : null
    /* Listings V3 JSON fields */
    const headerTags = arrJson(body.headerTags)
    const pros = arrJson(body.pros)
    const cons = arrJson(body.cons)
    const industriesServed = arrJson(body.industriesServed)
    const useCases = arrJson(body.useCases)
    const targetCompanySizes = arrJson(body.targetCompanySizes)
    const keyFeatures = arrJson(body.keyFeatures)
    const supportChannels = arrJson(body.supportChannels)
    const trainingOptions = arrJson(body.trainingOptions)
    const languages = arrJson(body.languages)
    const compliance = arrJson(body.compliance)
    const awards = arrJson(body.awards)
    /* Company-mode Clutch-style JSON fields. arrJson returns NULL when the
       array is empty so old non-company rows don't get JSON "[]" written
       in. Strings stay as plain VARCHARs. */
    const timezones = arrJson(body.timezones)
    const serviceLines = arrJson(body.serviceLines)
    const focusBreakdown = arrJson(body.focusBreakdown)
    const clientLogos = arrJson(body.clientLogos)

    const startingPrice = body.startingPrice != null && body.startingPrice !== ''
      ? Number(body.startingPrice) : null
    const hasFreeTrial = body.hasFreeTrial ? 1 : 0
    const hasFreeVersion = body.hasFreeVersion ? 1 : 0
    const hasIosApp = body.hasIosApp ? 1 : 0
    const hasAndroidApp = body.hasAndroidApp ? 1 : 0

    const isPaid = body.paypalOrderId ? true : false
    const paymentStatus = isPaid ? 'completed' : 'pending'
    const status = 'pending'

    await execute(
      `INSERT INTO submissions (
        uuid, slug, listing_mode, parent_company_id, is_hiring,
        company_name, contact_name, email, phone_code, phone, website,
        category_id, listing_type_id, country_id, city, state, tagline, description,
        founded_year, team_size, plan_id, user_id,
        logo_url, screenshots, demo_video,
        features, integrations, pricing_model, pricing_tiers,
        funding, hq_location, linkedin, twitter, facebook, faqs,
        header_tags, pros, cons, industries_served, use_cases, target_company_sizes,
        key_features, starting_price, starting_price_period,
        has_free_trial, has_free_version,
        support_channels, training_options, languages,
        has_ios_app, has_android_app, compliance, awards,
        min_project_size, hourly_rate, common_project_size, intro_video_url,
        timezones, service_lines, focus_breakdown, client_logos, clients_summary,
        paypal_order_id, payment_status, status, ip_address
      ) VALUES (?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?,
                ?, ?,
                ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?, ?,
                ?, ?, ?, ?)`,
      [
        uuid, slug, listingMode, parentCompanyId, body.isHiring ? 1 : 0,
        body.companyName.trim(),
        body.contactName.trim(),
        body.email.trim().toLowerCase(),
        body.phoneCode || '+1',
        body.phone || null,
        body.website || null,
        categoryId,
        listingTypeId,
        countryId,
        body.city || null,
        body.state || null,
        body.tagline.trim(),
        body.description || null,
        body.founded ? Number(body.founded) : null,
        body.employees || null,
        planId,
        userId,
        body.logoUrl || null,
        screenshots,
        body.demoVideo || null,
        features, integrations,
        body.pricingModel || null,
        pricingTiers,
        body.funding || null,
        body.hqLocation || null,
        body.linkedin || null,
        body.twitter || null,
        body.facebook || null,
        faqs,
        headerTags, pros, cons, industriesServed, useCases, targetCompanySizes,
        keyFeatures, startingPrice, body.startingPricePeriod || null,
        hasFreeTrial, hasFreeVersion,
        supportChannels, trainingOptions, languages,
        hasIosApp, hasAndroidApp, compliance, awards,
        body.minProjectSize || null,
        body.hourlyRate || null,
        body.commonProjectSize || null,
        body.introVideoUrl || null,
        timezones, serviceLines, focusBreakdown, clientLogos,
        body.clientsSummary || null,
        body.paypalOrderId || null,
        paymentStatus,
        status,
        ip
      ]
    )

    /* Local-business profile fields. Written as an ADDITIVE update so the big
       INSERT above stays untouched (zero risk of column/value desync), and
       wrapped in try/catch so a pre-migration DB (columns absent) can never
       fail the submission. NULL for every non-local-business listing. */
    await saveLocalBusinessFields(uuid, body, 'uuid')

    // Insert submission tags if provided
    if (Array.isArray(body.tagIds) && body.tagIds.length > 0) {
      const subRow = await queryOne('SELECT id FROM submissions WHERE uuid = ? LIMIT 1', [uuid])
      if (subRow) {
        const subId = Number(subRow.id)
        for (const tagId of body.tagIds) {
          await execute('INSERT IGNORE INTO submission_tags (submission_id, tag_id) VALUES (?, ?)', [subId, Number(tagId)])
        }
      }
    }

    // If paid, increment listing_count on the category
    if (isPaid && categoryId) {
      await execute(
        'UPDATE categories SET listing_count = listing_count + 1 WHERE id = ?',
        [categoryId]
      )
    }

    /* Email the submitter ("we received your listing") + alert the admin
       review inbox. Awaited so it completes in this serverless invocation;
       never throws (sendEmail swallows failures), so it can't fail the POST. */
    await notifyOnNewSubmission({
      companyName: body.companyName.trim(),
      contactName: typeof body.contactName === 'string' ? body.contactName.trim() : null,
      contactEmail: body.email.trim().toLowerCase(),
      category: (body.categorySlug || body.category || null) as string | null,
      listingMode,
    })

    const categoryKey = body.categorySlug || body.category
    trackServerEvent('listing_submitted', {
      userId,
      target: slug,
      props: {
        mode: listingMode,
        plan: String(requested || 'free').slice(0, 40),
        category: categoryKey ? String(categoryKey).slice(0, 100) : null,
      },
    })

    return Response.json({ ok: true, uuid, slug, message: 'Submission received' }, { status: 201 })
  } catch (err) {
    console.error('POST /api/submissions error:', err)
    return Response.json({ error: 'Server error' }, { status: 500 })
  }
}
