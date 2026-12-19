// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { callLanguage } from "@/marketing/components/web-voice/LobbyStackAuraVoiceDemo"
import { LobbyStackHeroVoiceDemo } from "@/marketing/components/web-voice/LobbyStackWebVoiceWidget"
import { resetCallAvailability } from "@/marketing/components/web-voice/call-availability"
import { DISCONNECT_GRACE_MS } from "@lobbystack/web-voice"

// Drives the real hero voice demo (LobbyStackHeroVoiceDemo,
// LobbyStackAuraVoiceDemo and useWebVoiceCall) with fake WebRTC, and checks
// what reaches PostHog.

const capture = vi.hoisted(() => vi.fn())
vi.mock("@/marketing/lib/posthog", () => ({ posthog: { capture } }))
vi.mock("@/marketing/lib/cookie-consent", () => ({ hasAnalyticsConsent: () => true }))

class FakePeerConnection {
  static last: FakePeerConnection | undefined
  connectionState: RTCPeerConnectionState = "new"
  onconnectionstatechange: (() => void) | null = null
  ontrack: ((event: RTCTrackEvent) => void) | null = null
  readonly channel = {
    readyState: "open" as RTCDataChannelState,
    send: vi.fn(),
    onmessage: null as ((event: MessageEvent) => void) | null,
  }
  readonly close = vi.fn(() => {
    this.connectionState = "closed"
  })
  readonly addTrack = vi.fn()
  readonly createDataChannel = vi.fn(() => this.channel)
  readonly createOffer = vi.fn(async () => ({ type: "offer", sdp: "offer-sdp" }))
  // Host candidates gather at once, so the hook can send the offer right away.
  iceGatheringState: RTCIceGatheringState = "complete"
  localDescription: { sdp: string } | null = null
  readonly setLocalDescription = vi.fn(async (description: { sdp: string }) => {
    this.localDescription = description
  })
  readonly setRemoteDescription = vi.fn(async () => undefined)

  constructor() {
    FakePeerConnection.last = this
  }

  setState(state: RTCPeerConnectionState) {
    this.connectionState = state
    this.onconnectionstatechange?.()
  }

  receive(event: Record<string, unknown>) {
    this.channel.onmessage?.({ data: JSON.stringify(event) } as MessageEvent)
  }
}

beforeEach(() => {
  resetCallAvailability()
  FakePeerConnection.last = undefined
  const track = { stop: vi.fn() }
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection)
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ sessionId: "sess_1", endToken: "token_1", sdp: "answer-sdp" }),
          { status: 201, headers: { "content-type": "application/json" } }
        )
    )
  )
  vi.stubGlobal("navigator", {
    ...navigator,
    languages: ["en-US", "en"],
    mediaDevices: {
      getUserMedia: vi.fn(async () => ({
        getAudioTracks: () => [track],
        getTracks: () => [track],
      })),
    },
  })
  // Skips the canvas animation, which jsdom can't draw.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: true,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }))
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function startConnectedCall(): Promise<FakePeerConnection> {
  render(<LobbyStackHeroVoiceDemo locale="en" />)
  fireEvent.click(await screen.findByRole("button", { name: "Start call" }))
  await waitFor(() =>
    expect(FakePeerConnection.last?.setRemoteDescription).toHaveBeenCalled()
  )
  const connection = FakePeerConnection.last!
  act(() => connection.setState("connected"))
  act(() => connection.receive({ type: "session.output_transcript.delta", delta: "Thanks for calling." }))
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("Live with the AI receptionist")
  )
  return connection
}

// PostHog is loaded lazily, so captured events arrive a tick later.
async function capturedEvents() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return capture.mock.calls as Array<[string, Record<string, unknown> | undefined]>
}

describe("landing hero voice demo language", () => {
  const sentLanguage = () => JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string).language

  it("asks for the page's own language", async () => {
    render(<LobbyStackHeroVoiceDemo locale="es" />)
    fireEvent.click(await screen.findByRole("button", { name: "Iniciar llamada" }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(sentLanguage()).toBe("es")
  })

  it("asks for the browser's language on the English page when the site has no pages in it", async () => {
    vi.stubGlobal("navigator", { ...navigator, languages: ["de-DE", "de", "en"] })
    render(<LobbyStackHeroVoiceDemo locale="en" />)
    fireEvent.click(await screen.findByRole("button", { name: "Start call" }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(sentLanguage()).toBe("de")
  })
})

describe("callLanguage", () => {
  it("keeps a translated page's language whatever the browser prefers", () => {
    expect(callLanguage("fr", ["de-DE"])).toBe("fr")
  })

  it("takes the first browser language the AI speaks on the English page", () => {
    expect(callLanguage("en", ["ja", "pt-BR", "it"])).toBe("pt")
    expect(callLanguage("en", ["nl-BE"])).toBe("nl")
  })

  it("stays in English when the browser prefers a site language first", () => {
    // A French browser on the English page chose it over the French pages.
    expect(callLanguage("en", ["fr-FR", "de"])).toBe("en")
    expect(callLanguage("en", ["en-US", "de"])).toBe("en")
    expect(callLanguage("en", ["ja"])).toBe("en")
  })
})

describe("landing hero voice demo availability", () => {
  const answer = (available: boolean | null) => vi.mocked(fetch).mockImplementation(async (input) =>
    String(input).endsWith("/api/voice/live/availability")
      ? available === null ? new Promise<Response>(() => {}) : Response.json({ available })
      : Response.json({ sessionId: "sess_1", endToken: "token_1", sdp: "answer-sdp" }, { status: 201 }))

  it("asks the app beside the call endpoint, and offers the call when it may", async () => {
    answer(true)
    render(<LobbyStackHeroVoiceDemo locale="en" />)
    expect(await screen.findByRole("button", { name: "Start AI voice demo" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Start call" })).toBeTruthy()
    expect(vi.mocked(fetch).mock.calls[0]).toEqual(["https://app.lobbystack.com/api/voice/live/availability", { cache: "no-store", credentials: "omit" }])
  })

  it("keeps the aura's square and leaves out the call where the visitor can't call", async () => {
    answer(false)
    const { container } = render(<LobbyStackHeroVoiceDemo locale="en" />)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    expect(container.querySelector(".aspect-square")).toBeTruthy()
  })

  it("holds the same square, without the call, while the answer loads", () => {
    answer(null)
    const { container } = render(<LobbyStackHeroVoiceDemo locale="en" />)
    expect(screen.queryByRole("button")).toBeNull()
    expect(container.querySelector(".aspect-square")).toBeTruthy()
  })

  it.each([500, 503])("hides the call button on HTTP %i availability responses without firing a call error", async (status) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("error", { status }))
    const { container } = render(<LobbyStackHeroVoiceDemo locale="en" />)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    expect(container.querySelector(".aspect-square")).toBeTruthy()
    expect((await capturedEvents()).map(([name]) => name)).not.toContain("landing.web_voice_call_error")
  })

  it("hides the call button when the availability check rejects without firing a call error", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"))
    const { container } = render(<LobbyStackHeroVoiceDemo locale="en" />)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    expect(container.querySelector(".aspect-square")).toBeTruthy()
    expect((await capturedEvents()).map(([name]) => name)).not.toContain("landing.web_voice_call_error")
  })
})

describe("landing hero voice demo start failures", () => {
  it("tells the visitor in a toast when the demo's call limit is reached", async () => {
    render(<LobbyStackHeroVoiceDemo locale="en" />)
    // The page asks whether it can call first; the start request is the one that fails.
    const start = await screen.findByRole("button", { name: "Start call" })
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ code: "web_voice_rate_limited", error: "The call couldn't start." }), { status: 429, headers: { "content-type": "application/json" } }))
    fireEvent.click(start)
    expect(await screen.findByText("You've reached the demo limit for now. Try again in an hour.", { selector: "[data-sonner-toast] *" })).toBeTruthy()
  })

  it("says it in the page's language", async () => {
    render(<LobbyStackHeroVoiceDemo locale="fr" />)
    // The page asks whether it can call first; the start request is the one that fails.
    const start = await screen.findByRole("button", { name: "Lancer l’appel" })
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ code: "web_voice_rate_limited" }), { status: 429, headers: { "content-type": "application/json" } }))
    fireEvent.click(start)
    expect(await screen.findByText("Vous avez atteint la limite de la démo. Réessayez dans une heure.", { selector: "[data-sonner-toast] *" })).toBeTruthy()
  })
})

describe("landing hero voice demo call endings", () => {
  it("ends the call normally when the receptionist hangs up", async () => {
    const connection = await startConnectedCall()

    act(() => {
      connection.receive({ type: "session.output_transcript.delta", delta: "Goodbye!" })
      connection.receive({ type: "session.closed", reason: "close_requested" })
    })

    expect(screen.getByRole("status").textContent).toBe("Call ended")
    const events = await capturedEvents()
    expect(events).toContainEqual([
      "landing.web_voice_call_ended",
      expect.objectContaining({ endedBy: "agent", widgetId: "lobbystack-landing" }),
    ])
    expect(events.map(([name]) => name)).not.toContain("landing.web_voice_call_error")
    expect(JSON.stringify(events)).not.toContain("Goodbye")
    expect(connection.channel.send).not.toHaveBeenCalled()

    act(() => connection.setState("disconnected"))
    expect((await capturedEvents()).map(([name]) => name)).not.toContain(
      "landing.web_voice_call_error"
    )
  })

  it("reports the caller hanging up as ended by the caller, once OpenAI confirms the close", async () => {
    const connection = await startConnectedCall()

    fireEvent.click(screen.getByRole("button", { name: "Hang up" }))

    // OpenAI's WebRTC guide: keep the connection until session.closed arrives.
    expect(connection.channel.send).toHaveBeenCalledWith(JSON.stringify({ type: "session.close" }))
    expect(connection.close).not.toHaveBeenCalled()
    act(() => connection.receive({ type: "session.closed", reason: "close_requested" }))
    expect(connection.close).toHaveBeenCalled()
    expect(screen.getByRole("status").textContent).toBe("Call ended")
    expect(await capturedEvents()).toContainEqual([
      "landing.web_voice_call_ended",
      expect.objectContaining({ endedBy: "caller" }),
    ])
  })

  it("still shows a failed connection as dropped", async () => {
    const connection = await startConnectedCall()

    act(() => connection.setState("failed"))

    expect(screen.getByRole("status").textContent).toBe("The voice connection dropped.")
    const events = await capturedEvents()
    expect(events).toContainEqual([
      "landing.web_voice_call_error",
      expect.objectContaining({ connectionState: "failed" }),
    ])
    expect(events.map(([name]) => name)).not.toContain("landing.web_voice_call_ended")
  })

  it("goes live when it recovers from a disconnect before ever connecting", async () => {
    render(<LobbyStackHeroVoiceDemo locale="en" />)
    fireEvent.click(await screen.findByRole("button", { name: "Start call" }))
    await waitFor(() =>
      expect(FakePeerConnection.last?.setRemoteDescription).toHaveBeenCalled()
    )
    const connection = FakePeerConnection.last!
    act(() => connection.setState("disconnected"))
    act(() => connection.setState("connected"))
    act(() => connection.receive({ type: "session.output_transcript.delta", delta: "Thanks for calling." }))

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Live with the AI receptionist")
    )
  })

  it("keeps the call going when a disconnect recovers, and drops it when it doesn't", async () => {
    const connection = await startConnectedCall()
    vi.useFakeTimers()

    act(() => connection.setState("disconnected"))
    act(() => connection.setState("connected"))
    act(() => vi.advanceTimersByTime(DISCONNECT_GRACE_MS * 2))
    expect(screen.getByRole("status").textContent).toBe("Live with the AI receptionist")

    act(() => connection.setState("disconnected"))
    act(() => vi.advanceTimersByTime(DISCONNECT_GRACE_MS))
    expect(screen.getByRole("status").textContent).toBe("The voice connection dropped.")
    vi.useRealTimers()

    const events = await capturedEvents()
    expect(events.filter(([name]) => name === "landing.web_voice_call_connected")).toHaveLength(1)
    expect(events).toContainEqual([
      "landing.web_voice_call_error",
      expect.objectContaining({ connectionState: "disconnected" }),
    ])
  })
})
