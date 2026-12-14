'use client'
import { useState, useEffect } from 'react'
import { clearSession, hasSessionHint } from './utils/hash'
import AdminLogin from './components/AdminLogin'
import AdminShell from './components/AdminShell'

/* Admin-only styles — route-scoped to /iww-hq/* so they stay off the global
   bundle (and the public homepage). */
import '../styles/seo-editor.css'
import '../styles/admin-forms.css'
/* Shared dashboard shell styles — gives the admin the same white/coral
   compact sidebar (.tp-*) as the user dashboard. Imported last so the
   .tp-root layout wins any same-element overlap with .adm-scope. */
import '../styles/dashboard-shell.css'
/* Compact blog editor (Blog Studio) styles — .bs-* namespace. */
import '../styles/blog-studio.css'

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const [authed, setAuthed] = useState<boolean | null>(null)
  const [mounted, setMounted] = useState(false)
  /* Signed in from this tab within the last 4 h (utils/hash session hint,
     set at login, younger than the server session): safe to start the page
     before /api/admin/me answers. */
  const [optimistic, setOptimistic] = useState(false)

  useEffect(() => {
    setMounted(true)
    setOptimistic(hasSessionHint())
    let cancelled = false
    fetch('/api/admin/me', { credentials: 'same-origin', cache: 'no-store' })
      .then((res) => {
        if (cancelled) return
        if (res.ok) {
          setAuthed(true)
        } else {
          clearSession()
          setAuthed(false)
        }
      })
      .catch(() => {
        if (!cancelled) {
          clearSession()
          setAuthed(false)
        }
      })
    return () => { cancelled = true }
  }, [])

  if (!mounted) return null // hydration guard: the static HTML stays an empty shell

  if (authed === false) return <AdminLogin onSuccess={() => setAuthed(true)} />

  /* No recent sign-in from this tab: wait for the session check (as before). */
  if (authed === null && !optimistic) return null

  /* Recent sign-in: while /api/admin/me is in flight the page is already
     mounted, just hidden, so its own data requests run in parallel with the
     session check instead of after it (one round trip less per admin page
     load). Every admin API checks the session itself, so nothing is
     exposed; if the session turns out invalid the login screen replaces it. */
  return <>
    <meta name="robots" content="noindex, nofollow" />
    <AdminShell hidden={authed !== true} onLogout={() => setAuthed(false)}>{children}</AdminShell>
  </>
}
