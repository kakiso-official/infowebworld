'use client'
import { useEffect } from 'react'
import { useRouter } from 'next/navigation'

export default function AdminIndex() {
  const router = useRouter()
  /* The layout already gates the session (it shows the login screen when
     signed out, and only mounts this page otherwise), so go straight to the
     dashboard instead of waiting on a second /api/admin/me round trip. */
  useEffect(() => {
    router.replace('/iww-hq/dashboard')
  }, [router])
  return null // Layout handles the login gate
}
