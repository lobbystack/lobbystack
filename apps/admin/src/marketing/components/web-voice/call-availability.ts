"use client"

import { useEffect, useState } from "react"

/** The availability check that sits beside a session endpoint. */
export function availabilityEndpoint(sessionEndpoint: string): string {
  return sessionEndpoint.replace(/\/session\/?$/, "/availability")
}

let pending: { endpoint: string; answer: Promise<boolean> } | null = null

/**
 * Asks the app whether this visitor can start the demo call. The pages are
 * cached at the edge, so the browser asks once per page load. An error or
 * unreachable check hides the call button instead of exposing a broken one.
 */
export function checkCallAvailability(endpoint: string): Promise<boolean> {
  if (pending?.endpoint === endpoint) return pending.answer
  const answer = fetch(endpoint, { cache: "no-store", credentials: "omit" })
    .then(async (response) => response.ok ? (await response.json() as { available?: unknown }).available !== false : false)
    .catch(() => false)
  pending = { endpoint, answer }
  return answer
}

/** `undefined` until the answer arrives. */
export function useCallAvailability(endpoint: string): boolean | undefined {
  const [available, setAvailable] = useState<boolean | undefined>(undefined)
  useEffect(() => {
    let current = true
    void checkCallAvailability(endpoint).then((answer) => { if (current) setAvailable(answer) })
    return () => { current = false }
  }, [endpoint])
  return available
}

/** For tests: forget the answer so the next check asks again. */
export function resetCallAvailability(): void {
  pending = null
}
