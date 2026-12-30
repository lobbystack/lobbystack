import { useEffect, useRef, useState } from "react";

export type WebVoiceWidgetStatus =
  | "idle"
  | "requesting_microphone"
  | "connecting"
  | "connected"
  | "ending"
  | "ended"
  | "error";

/** Browser calls start here; the server records the call and connects it to GPT-Live. */
export const LIVE_WEB_CALL_ENDPOINT = "/api/voice/live/session";

/** Call lifecycle events. Each app maps them to its own telemetry event names. */
export type WebVoiceCallEvent = "started" | "connected" | "ended" | "error" | "session_created";

type UseWebVoiceCallOptions = {
  businessSlug: string;
  /** Defaults to the app's same-origin session endpoint. */
  endpoint?: string;
  widgetId?: string;
  getStartPayload?: () => Promise<Record<string, string>>;
  /** Extra request headers, such as the widget's session token. */
  getHeaders?: () => Record<string, string>;
  onEvent?: (event: WebVoiceCallEvent, properties: Record<string, unknown>) => void;
};

export type WebVoiceErrorKey =
  | "microphoneBlocked"
  | "microphoneNotFound"
  | "microphoneInUse"
  | "gatewayTimeout"
  | "gatewayUnreachable"
  | "connectionDropped"
  | "browserNoMicrophone"
  | "browserNoWebRtc"
  | "businessNotFound"
  | "rateLimited"
  | "voiceLimitReached"
  | "callsAtLimit"
  | "unavailable"
  | "generic";

export function getWebVoiceErrorKey(error: unknown): WebVoiceErrorKey {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "microphoneBlocked";
  }
  if (error instanceof DOMException && error.name === "NotFoundError") {
    return "microphoneNotFound";
  }
  if (error instanceof DOMException && error.name === "NotReadableError") {
    return "microphoneInUse";
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return "gatewayTimeout";
  }
  if (error instanceof TypeError && error.message === "Load failed") {
    return "gatewayUnreachable";
  }
  if (error instanceof Error) {
    if (error.message === "The voice connection dropped.") {
      return "connectionDropped";
    }
    if (error.message === "This browser does not support microphone calls.") {
      return "browserNoMicrophone";
    }
    if (error.message === "This browser does not support live voice calls.") {
      return "browserNoWebRtc";
    }
    if (error.message === "not_found") {
      return "businessNotFound";
    }
    if (error.message === "web_voice_rate_limited") {
      return "rateLimited";
    }
    if (error.message === "voice_limit_reached") {
      return "voiceLimitReached";
    }
    if (error.message === "concurrent_call_limit_reached") {
      return "callsAtLimit";
    }
    if (error.message === "voice_unavailable" || error.message === "The AI receptionist is unavailable right now.") {
      return "unavailable";
    }
  }
  return "generic";
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "Something went wrong while starting the call.";
}

function getVisitorId(): string | undefined {
  try {
    const key = "lobbystack.webVoiceVisitorId";
    const existing = window.localStorage.getItem(key);
    if (existing) {
      return existing;
    }

    const next = crypto.randomUUID();
    window.localStorage.setItem(key, next);
    return next;
  } catch {
    return undefined;
  }
}

type StartedSession = { sessionId: string; endToken: string };

/** Who ended a call that ended normally. */
export type WebVoiceEndedBy = "caller" | "agent";

// How long a "disconnected" peer connection may take to recover before we
// count the call as dropped.
export const DISCONNECT_GRACE_MS = 5_000;

// OpenAI's WebRTC guide: after session.close, keep receiving until
// session.closed before closing the peer connection and microphone.
export const SESSION_CLOSE_TIMEOUT_MS = 15_000;
// The guide also waits for ICE candidate gathering before sending the offer.
const ICE_GATHERING_TIMEOUT_MS = 10_000;

// How long a call shows as connecting after the peer connects, when neither
// side has spoken. The worker sends the greeting command once the caller's
// audio reaches the session, about when the peer connects, or 2.5 seconds
// after the session starts. OpenAI acknowledges it within 0.7 seconds, and on
// November 2 GPT-Live spoke within 1.6 seconds of the worker attaching
// (docs/voice/runtime.md). The worker sends an unspoken command again 4.5
// seconds after its acknowledgment, so that retry speaks by about 7 seconds.
// Later ones land up to 19 seconds in; by then the caller needs to see they
// can talk first.
export const AGENT_SPEECH_WAIT_MS = 9_000;
// The worker's voice threshold (VOICE_RMS 400 on 16-bit PCM), as a -1 to 1 level.
const VOICE_LEVEL = 400 / 32_768;
const VOICE_POLL_MS = 50;
// Two reads in a row, so a single click on the line doesn't count as a word.
const VOICE_POLLS = 2;

/**
 * Calls onVoice when the remote stream gets loud. GPT-Live is full duplex, so
 * its audio track runs through silence and only its level marks speech. Without
 * Web Audio this does nothing, and the transcript still ends the wait.
 */
function watchForVoice(stream: MediaStream, onVoice: () => void): () => void {
  if (typeof AudioContext === "undefined") return () => undefined;
  try {
    const context = new AudioContext();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    void context.resume().catch(() => undefined);
    const samples = new Float32Array(analyser.fftSize);
    let loudPolls = 0;
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      const level = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
      loudPolls = level >= VOICE_LEVEL ? loudPolls + 1 : 0;
      if (loudPolls >= VOICE_POLLS) onVoice();
    }, VOICE_POLL_MS);
    return () => {
      window.clearInterval(timer);
      source.disconnect();
      analyser.disconnect();
      void context.close().catch(() => undefined);
    };
  } catch {
    return () => undefined;
  }
}

function waitForIceGathering(connection: RTCPeerConnection): Promise<void> {
  if (connection.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(timer);
      connection.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => {
      if (connection.iceGatheringState === "complete") done();
    };
    const timer = window.setTimeout(done, ICE_GATHERING_TIMEOUT_MS);
    connection.addEventListener("icegatheringstatechange", check);
  });
}

/**
 * Returns the close reason when a data channel message is GPT-Live's
 * session.closed event. Only the event type and reason are read: this channel
 * also carries the conversation transcript, which must never leave the call.
 */
export function readSessionClosedReason(data: unknown): string | undefined {
  if (typeof data !== "string" || !data.includes("session.closed")) return undefined;
  try {
    const event = JSON.parse(data) as { type?: unknown; reason?: unknown } | null;
    if (event?.type !== "session.closed") return undefined;
    return typeof event.reason === "string" ? event.reason : "unknown";
  } catch {
    return undefined;
  }
}

/** One speaker's stretch of a browser call, as the live captions show it. */
export type WebVoiceTranscriptTurn = { speaker: "caller" | "assistant"; text: string };

type TranscriptDelta = { speaker: WebVoiceTranscriptTurn["speaker"]; delta: string };

/**
 * Returns the caption text when a data channel message is one of GPT-Live's
 * transcript deltas for the caller or the agent. The captions only
 * render in this browser; they are never sent anywhere, including telemetry.
 */
export function readTranscriptDelta(data: unknown): TranscriptDelta | undefined {
  if (typeof data !== "string" || !data.includes("_transcript.delta")) return undefined;
  try {
    const event = JSON.parse(data) as { type?: unknown; delta?: unknown } | null;
    if (typeof event?.delta !== "string" || !event.delta) return undefined;
    if (event.type === "session.input_transcript.delta") return { speaker: "caller", delta: event.delta };
    if (event.type === "session.output_transcript.delta") return { speaker: "assistant", delta: event.delta };
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Adds a delta the way the worker builds the saved transcript: the current
 * speaker's turn grows, and a new speaker starts a turn. A blank delta from
 * the other speaker starts nothing, so it can't split a sentence in two.
 */
export function appendTranscriptDelta(turns: readonly WebVoiceTranscriptTurn[], { speaker, delta }: TranscriptDelta): WebVoiceTranscriptTurn[] {
  const last = turns.at(-1);
  if (last?.speaker === speaker) return [...turns.slice(0, -1), { speaker, text: last.text + delta }];
  if (!delta.trim()) return [...turns];
  return [...turns, { speaker, text: delta }];
}

// Asks the server to end a session whose audio channel never opened. The end
// route sits next to the start endpoint, and only accepts the start response's token.
function requestSessionEnd(endpoint: string, session: StartedSession): void {
  const url = new URL(endpoint, window.location.href);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/end`;
  url.search = "";
  void fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(session),
    keepalive: true,
  }).catch(() => undefined);
}

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 15_000,
) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(input, {
      ...init,
      signal: init.signal ?? controller.signal,
    });
  } finally {
    window.clearTimeout(timeout);
  }
}

/**
 * A browser voice call on GPT-Live. The server records the call, answers
 * the agent's requests and keeps the recording; the browser only carries
 * audio, asks OpenAI to close the session when the caller hangs up, and
 * watches for the session closing when the agent hangs up.
 */
export type WebVoiceCall = ReturnType<typeof useWebVoiceCall>;

export function useWebVoiceCall({
  businessSlug,
  endpoint = LIVE_WEB_CALL_ENDPOINT,
  getStartPayload,
  getHeaders,
  widgetId,
  onEvent,
}: UseWebVoiceCallOptions) {
  const [status, setStatus] = useState<WebVoiceWidgetStatus>("idle");
  const [muted, setMuted] = useState(false);
  // The peer connected, so hanging up reaches the session even before anyone speaks.
  const [peerConnected, setPeerConnected] = useState(false);
  const [errorKey, setErrorKey] = useState<WebVoiceErrorKey | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  // Captions for the current or last call; a new call starts them over.
  const [transcript, setTranscript] = useState<WebVoiceTranscriptTurn[]>([]);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const eventsChannelRef = useRef<RTCDataChannel | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const sessionRef = useRef<StartedSession | null>(null);
  // Bumped when a call ends, so a start still in flight knows to stand down.
  const startCallAttemptRef = useRef(0);
  const disconnectTimerRef = useRef<number | undefined>(undefined);
  // Set while a call waits for session.closed after session.close; calling it finishes the close.
  const closingRef = useRef<(() => void) | null>(null);
  // Stops whatever is watching for the first words of the current call.
  const agentWaitRef = useRef<Array<() => void>>([]);
  // Stops waiting for a tap or key press to start audio the browser refused to play.
  const playbackRetryRef = useRef<(() => void) | null>(null);

  const stopAgentWait = () => {
    agentWaitRef.current.forEach((stop) => stop());
    agentWaitRef.current = [];
  };

  const stopPlaybackRetry = () => {
    playbackRetryRef.current?.();
    playbackRetryRef.current = null;
  };

  const invalidatePendingStart = () => {
    startCallAttemptRef.current += 1;
  };

  const emit = (event: WebVoiceCallEvent, properties?: Record<string, unknown>) => {
    onEvent?.(event, {
      businessSlug,
      widgetId,
      ...properties,
    });
  };

  // Closing the session ends the call and its billing at OpenAI. Before the
  // channel opens, the server ends it instead.
  // Returns true when session.close went out on the channel, so session.closed will follow.
  const endRemoteSession = (): boolean => {
    const channel = eventsChannelRef.current;
    const session = sessionRef.current;
    sessionRef.current = null;
    if (channel?.readyState === "open") {
      try {
        channel.send(JSON.stringify({ type: "session.close" }));
        return true;
      } catch {
        // Fall back to the server below.
      }
    }
    if (session) requestSessionEnd(endpoint, session);
    return false;
  };

  // Ends the session, then releases the call once OpenAI confirms with
  // session.closed or the timeout passes. The microphone is muted meanwhile.
  const closeGracefully = (onClosed: () => void) => {
    stopAgentWait();
    localStreamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = false;
    });
    if (!endRemoteSession()) {
      onClosed();
      return;
    }
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      closingRef.current = null;
      onClosed();
    };
    const timer = window.setTimeout(settle, SESSION_CLOSE_TIMEOUT_MS);
    closingRef.current = settle;
  };

  const cleanup = (options: { resetState?: boolean } = {}) => {
    const resetState = options.resetState ?? true;
    invalidatePendingStart();
    stopAgentWait();
    stopPlaybackRetry();
    window.clearTimeout(disconnectTimerRef.current);
    disconnectTimerRef.current = undefined;
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    eventsChannelRef.current = null;
    peerConnectionRef.current?.close();
    peerConnectionRef.current = null;
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }
    if (resetState) {
      setRemoteStream(null);
      setMuted(false);
      setPeerConnected(false);
    }
  };

  useEffect(
    () => () => {
      // The call's UI is gone, so the microphone stops now; only the session
      // close waits for session.closed.
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      closeGracefully(() => cleanup({ resetState: false }));
    },
    // The cleanup path must use the current refs at unmount, not restart on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const endCall = async () => {
    if (status !== "connected" && status !== "connecting" && status !== "requesting_microphone") {
      return;
    }
    invalidatePendingStart();
    setStatus("ending");
    emit("ended", { endedBy: "caller" satisfies WebVoiceEndedBy });
    closeGracefully(() => {
      cleanup();
      setStatus("ended");
    });
  };

  const forceEndCall = async () => {
    if (status === "idle" || status === "ended" || status === "error") {
      cleanup();
      setStatus("idle");
      setErrorKey(null);
      return;
    }

    if (status === "ending") {
      // endCall is already tearing the call down; avoid duplicate telemetry.
      return;
    }

    invalidatePendingStart();
    setStatus("ending");
    emit("ended", { endedBy: "caller" satisfies WebVoiceEndedBy });
    closeGracefully(() => {
      cleanup();
      setStatus("idle");
      setErrorKey(null);
    });
  };

  const startCall = async () => {
    if (isBusy || isCallActive) {
      return;
    }
    // A call still closing is released first, so its cleanup can't end this one.
    closingRef.current?.();

    const attemptId = ++startCallAttemptRef.current;
    let localStream: MediaStream | null = null;
    let peerConnection: RTCPeerConnection | null = null;

    const stopAttemptResources = () => {
      if (localStream) {
        localStream.getTracks().forEach((track) => track.stop());
        if (localStreamRef.current === localStream) {
          localStreamRef.current = null;
        }
        localStream = null;
      }
      if (peerConnection) {
        peerConnection.close();
        if (peerConnectionRef.current === peerConnection) {
          peerConnectionRef.current = null;
        }
        peerConnection = null;
      }
    };

    setErrorKey(null);
    setTranscript([]);
    setPeerConnected(false);
    setStatus("requesting_microphone");
    emit("started");

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("This browser does not support microphone calls.");
      }
      if (typeof RTCPeerConnection === "undefined") {
        throw new Error("This browser does not support live voice calls.");
      }

      // Acquire the microphone synchronously inside the click handler before any
      // await or network request consumes the WebKit/Safari user-gesture token.
      const mediaPromise = navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      localStream = await mediaPromise;
      const stream = localStream;
      if (!stream) {
        throw new Error("This browser does not support microphone calls.");
      }
      if (attemptId !== startCallAttemptRef.current) {
        stopAttemptResources();
        return;
      }
      localStreamRef.current = stream;
      setStatus("connecting");
      const visitorId = getVisitorId();

      const connection = new RTCPeerConnection();
      peerConnection = connection;
      peerConnectionRef.current = connection;
      stream.getAudioTracks().forEach((track) => connection.addTrack(track, stream));
      // GPT-Live reads client events from this channel; we only ever send
      // session.close, and only read session.closed and the transcript deltas.
      const eventsChannel = connection.createDataChannel("oai-events");
      eventsChannelRef.current = eventsChannel;
      // Ignore events from a call this hook has already torn down.
      const isCurrentCall = () => peerConnectionRef.current === connection;

      // The peer connects about 2 seconds before GPT-Live says anything, so the
      // call shows as connecting until it does. emit("connected") still marks
      // the peer connecting; only the status waits.
      // A blip before the first "connected" still has to mark the call live, so only a
      // recovery after that stays quiet.
      let hasConnected = false;
      let agentSpeaking = false;
      const markAgentSpeaking = () => {
        // The caller may already be hanging up, while the channel still delivers words.
        if (agentSpeaking || attemptId !== startCallAttemptRef.current) return;
        agentSpeaking = true;
        stopAgentWait();
        if (hasConnected) setStatus("connected");
      };

      const dropCall = (properties: Record<string, unknown>) => {
        // Losing the connection while the caller hangs up just finishes the close.
        if (closingRef.current) {
          closingRef.current();
          return;
        }
        setStatus("error");
        setErrorKey("connectionDropped");
        emit("error", properties);
        endRemoteSession();
        cleanup();
      };

      // The agent can end the call itself: its endCall tool, the
      // silence timeout or the plan's time limit make the worker close the
      // GPT-Live session. The browser then only sees its peer go away, which
      // looks like a dropped connection. OpenAI sends the terminal
      // session.closed event, with its reason, on this channel before it
      // closes the transport (buildBrowserSessionConfig allows it), so that
      // event is how we tell a hang-up from a failure. It needs no extra
      // request and works the same for the dashboard and the website widget.
      // Asking the admin API how the call ended would need a new public
      // endpoint that finds a call by session across workspaces, and would
      // race the worker saving the call. Without session.closed, a lost
      // connection still shows as an error.
      eventsChannel.onmessage = (event: MessageEvent) => {
        if (!isCurrentCall()) return;
        // The same channel carries both sides' words as they are spoken,
        // which the widget shows as live captions.
        const caption = readTranscriptDelta(event.data);
        if (caption) {
          setTranscript((turns) => appendTranscriptDelta(turns, caption));
          // Each delta covers audio that already started, so this follows the
          // voice watcher when that works. Words from the caller count too: the
          // worker stops sending the greeting once they speak.
          if (caption.delta.trim()) markAgentSpeaking();
          return;
        }
        const reason = readSessionClosedReason(event.data);
        if (reason === undefined) return;
        // The session is already closed at OpenAI, so there is nothing to end.
        sessionRef.current = null;
        // The caller ended the call and was waiting for this confirmation.
        if (closingRef.current) {
          closingRef.current();
          return;
        }
        if (reason === "connection_lost") {
          dropCall({ closeReason: reason });
          return;
        }
        cleanup();
        setStatus("ended");
        emit("ended", { endedBy: "agent" satisfies WebVoiceEndedBy });
      };

      // A browser can refuse to play audio that didn't start from a tap or a
      // click, and the caller then hears nothing while the call goes on. The
      // refusal goes to the call's error event once, and the caller's next tap
      // or key press tries again. An AbortError only means the call replaced
      // or cleared the audio first.
      let reportedBlocked = false;
      const playRemoteAudio = (audio: HTMLAudioElement) => {
        void audio.play().catch((error: unknown) => {
          if (attemptId !== startCallAttemptRef.current || !isCurrentCall()) return;
          const errorName = error instanceof Error || error instanceof DOMException ? error.name : "unknown";
          if (errorName === "AbortError") return;
          if (!reportedBlocked) {
            reportedBlocked = true;
            emit("error", { reason: "audio_blocked", errorName });
          }
          stopPlaybackRetry();
          const retry = () => {
            stopPlaybackRetry();
            playRemoteAudio(audio);
          };
          window.addEventListener("pointerdown", retry, true);
          window.addEventListener("keydown", retry, true);
          playbackRetryRef.current = () => {
            window.removeEventListener("pointerdown", retry, true);
            window.removeEventListener("keydown", retry, true);
          };
        });
      };

      connection.ontrack = (event) => {
        const [stream] = event.streams;
        const remote = stream ?? new MediaStream([event.track]);
        if (remoteAudioRef.current) {
          setRemoteStream(remote);
          remoteAudioRef.current.srcObject = remote;
          playRemoteAudio(remoteAudioRef.current);
        }
        if (!agentSpeaking && attemptId === startCallAttemptRef.current) {
          agentWaitRef.current.push(watchForVoice(remote, markAgentSpeaking));
        }
      };

      // "disconnected" often recovers on its own after a network blip, so it
      // only starts a grace period. "failed", or no recovery in time, is a
      // dropped call. A session.closed that arrives meanwhile ends it normally.
      connection.onconnectionstatechange = () => {
        if (!isCurrentCall()) return;
        const state = connection.connectionState;
        if (state === "connected") {
          if (disconnectTimerRef.current !== undefined) {
            window.clearTimeout(disconnectTimerRef.current);
            disconnectTimerRef.current = undefined;
          }
          if (hasConnected || attemptId !== startCallAttemptRef.current) return;
          hasConnected = true;
          setPeerConnected(true);
          emit("connected");
          if (agentSpeaking) {
            setStatus("connected");
            return;
          }
          const timer = window.setTimeout(markAgentSpeaking, AGENT_SPEECH_WAIT_MS);
          agentWaitRef.current.push(() => window.clearTimeout(timer));
          return;
        }
        if (state === "disconnected") {
          if (disconnectTimerRef.current !== undefined) return;
          disconnectTimerRef.current = window.setTimeout(() => {
            disconnectTimerRef.current = undefined;
            if (isCurrentCall()) dropCall({ connectionState: "disconnected" });
          }, DISCONNECT_GRACE_MS);
          return;
        }
        if (state === "failed") dropCall({ connectionState: state });
      };

      const offer = await connection.createOffer({
        offerToReceiveAudio: true,
      });
      await connection.setLocalDescription(offer);
      await waitForIceGathering(connection);

      if (attemptId !== startCallAttemptRef.current) {
        stopAttemptResources();
        return;
      }

      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(getHeaders ? getHeaders() : {}) },
        body: JSON.stringify({
          businessSlug,
          widgetId,
          visitorId,
          ...(getStartPayload ? await getStartPayload() : {}),
          sdp: connection.localDescription?.sdp ?? offer.sdp,
          pageUrl: `${window.location.origin}${window.location.pathname}`,
        }),
      });

      if (!response.ok) {
        const detail = await response
          .json()
          .then((body: unknown) => {
            if (typeof body !== "object" || body === null) {
              return null;
            }
            if ("code" in body && typeof body.code === "string") {
              return body.code;
            }
            if ("error" in body && typeof body.error === "string") {
              return body.error;
            }
            return null;
          })
          .catch(() => null);
        throw new Error(
          detail ?? "The AI receptionist is unavailable right now.",
        );
      }

      const payload = (await response.json()) as StartedSession & { sdp: string; agentGreets?: boolean };
      const session = { sessionId: payload.sessionId, endToken: payload.endToken };
      if (attemptId !== startCallAttemptRef.current) {
        stopAttemptResources();
        // The caller gave up while connecting, but the server already started
        // the session; end it so it doesn't run and bill until the silence timeout.
        requestSessionEnd(endpoint, session);
        return;
      }
      sessionRef.current = session;
      // An agent with no greeting waits for the caller, so nothing is coming to wait for.
      if (payload.agentGreets === false) agentSpeaking = true;
      await connection.setRemoteDescription({
        type: "answer",
        sdp: payload.sdp,
      });
      emit("session_created", { sessionId: payload.sessionId });
    } catch (error) {
      if (attemptId !== startCallAttemptRef.current) {
        stopAttemptResources();
        return;
      }
      // The server may already have started a session, for example when the
      // browser rejects OpenAI's answer; end it rather than leave it billing.
      endRemoteSession();
      cleanup();
      setStatus("error");
      setErrorKey(getWebVoiceErrorKey(error));
      emit("error", {
        reason: getErrorMessage(error),
      });
    }
  };

  const isCallActive = status === "connecting" || status === "connected";
  const isBusy = status === "requesting_microphone" || status === "connecting";
  const canHangUp = status === "connected" || (status === "connecting" && peerConnected);

  return {
    status,
    muted,
    errorKey,
    remoteAudioRef,
    remoteStream,
    transcript,
    startCall,
    endCall,
    forceEndCall,
    isCallActive,
    isBusy,
    canHangUp,
  };
}
