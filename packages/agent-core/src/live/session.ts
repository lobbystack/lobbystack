import { LIVE_MODEL, normalizeAgentVoice, type BusinessContextSnapshot, type AgentVoice } from "@lobbystack/shared";
import type { BuiltInVoice, MediaSessionConfig } from "openai/resources/live/live";
import type { SessionAcceptParams } from "openai/resources/live/sessions";

import { buildLiveInstructions } from "../instructions";

export { LIVE_MODEL };

// OpenAI's GPT-Live voice table lists these, and GPT-Live accepts them, but the
// SDK's BuiltInVoice type doesn't yet. Drop each one when the SDK adds it.
type VoicesMissingFromSdk = "brise" | "calandria" | "compas" | "destello" | "flitz" | "halo" | "hornero" | "juni" | "luciernaga" | "nuri" | "pearl" | "sillage";

// Fails to compile when the shared list offers a voice the SDK doesn't list and that isn't one of those.
true satisfies (Exclude<AgentVoice, VoicesMissingFromSdk> extends BuiltInVoice ? true : never);

/** The business's voice from the snapshot. Snapshots from before the choice, or with a retired voice, speak in marin. */
function sessionVoice(snapshot: BusinessContextSnapshot): AgentVoice {
  return normalizeAgentVoice(snapshot.voice);
}

// Events the browser may see. It can watch the conversation and end it, but it
// can't inject instructions or answer delegations: only our sideband does that.
const BROWSER_SERVER_EVENTS = [
  "session.started",
  "session.closed",
  "session.input_transcript.delta",
  "session.output_transcript.delta",
  "session.delegation.created",
  "session.commentary.appended",
  "error",
].map((type) => ({ type }));

export function buildBrowserSessionConfig(snapshot: BusinessContextSnapshot): MediaSessionConfig {
  return {
    model: LIVE_MODEL,
    instructions: buildLiveInstructions(snapshot, "web_voice"),
    audio: { output: { voice: sessionVoice(snapshot) } },
    delegation: { type: "client" },
    client: { data_channel: { allowed_client_events: ["session.close"], allowed_server_events: BROWSER_SERVER_EVENTS } },
    // Keep OpenAI's recording so the worker can copy it into our storage.
    store: true,
  };
}

export function buildPhoneSessionConfig(snapshot: BusinessContextSnapshot, options?: { transferReturned?: boolean }): SessionAcceptParams.Session {
  return {
    type: "live",
    model: LIVE_MODEL,
    instructions: options?.transferReturned ? buildLiveInstructions(snapshot, "voice", undefined, { transferReturned: true }) : buildLiveInstructions(snapshot, "voice"),
    audio: { output: { voice: sessionVoice(snapshot) } },
    delegation: { type: "client" },
    // Keep OpenAI's recording so the worker can copy it into our storage.
    store: true,
  };
}
