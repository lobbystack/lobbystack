# Spec: post-call insights

Status: needs-approval

Part 1 adds no cost and no new surface, so it doesn't wait on approval and is ready for an agent. Part 2 adds a model call per call and new UI, so it waits on the LobbyStack owner.

## Problem Statement

An operator who opens a call sees the caller, the number, the duration, an event timeline, open follow-ups, the transcript and the recording. They don't see what the call was about without reading the transcript.

A GitHub issue asks for more on the call page: the caller's sentiment over the call, key facts the caller gave, what the agent did, a satisfaction score, the caller's intent and recommended next steps.

## What exists today

- **Call page:** `LiveCallDetailSurface` in `apps/admin/src/components/live-call-detail-surface.tsx:117` renders the header, metadata, `CallEventTimeline` (:86, :183), the Details tab with follow-ups (:281), the transcript (:207) and the recording (:230).
- **Unused payload fields:** the `Detail` type declares `outcome` and `appointments` (:59, :63), and the page renders neither.
- **The wrong summary:** `getCallDetail` in `packages/domain/src/server/voice.ts:563` fills `outcome` from `conversations.summary` (:586, :642). A conversation spans several calls (`privacy.ts:44`), so that text can belong to another call. The call list resolves the call's own outcome from `conversation_sessions` with `resolveCallOutcome` (`voice.ts:518`, `:548`).
- **Appointments:** `getCallDetail` returns every appointment of the contact (`voice.ts:612`), not the ones this call booked. `appointments` has no `call_id`. The call's booking lives in its outcome as `{ kind: "booked", serviceName, startsAt }` (`callOutcome.ts:10`).
- **Intent:** LobbyStack stores no caller intent. `conversations.current_intent` (`packages/db/src/schema/index.ts:1029`) has readers and no writer on `main`. The inbox row shows the call's outcome through `formatCallOutcomeSummary` (`apps/admin/src/components/inbox/inbox-page.tsx:65`), and the summary sentence already says why the caller called.
- **The summary model call:** the worker's `conversation.finalizeSession` job (`apps/worker/src/handlers.ts:1353`) calls `generateCallSummary` (:1790). That runs `summarizeCall` in `packages/agent-core/src/callSummary.ts:95`, one structured-output call returning `summary` and `callerName`. It runs only when the call needs a summary or a caller name (`conversations.ts:61-63`) and the caller said enough (`hasSummarizableTranscript`). It sends at most the first 8,000 and last 4,000 transcript characters (`callSummary.ts:24-25`). The worker records its cost as `$ai_generation` with operation `call.summary` (:1804).
- **The summary model:** `AI_SUMMARY_MODEL` on the `AI_CHAT_*` endpoint, which falls back to `AI_CHAT_MODEL`, `gpt-6-luna` by default, on `low` reasoning (`packages/agent-core/src/model.ts:10`, `:117-150`).

## Part 1: show what exists

The Details tab gets a **Summary** section above follow-ups:

- **Summary:** `getCallDetail` returns the call's resolved `CallOutcome`, joined from `conversation_sessions` on `call_id` as `listCalls` does, in place of `conversations.summary`. The page renders it with `formatCallOutcomeSummary`, so the call page and the inbox row say the same thing.
- **What the agent did:** one line per action, built from data the call already stores. A booking comes from a `booked` outcome, a message from the call's follow-ups, and a transfer from `calls.transfer_state`. A blocked caller comes from `disposition`. The model writes none of these lines.
- **Upcoming appointments:** the contact's appointments that start after now, titled as the contact's, because another call may have booked them. Each row links to the appointment.

Wrap caller text in `ph-mask`, as the transcript is. Add the section to `DetailPageSkeleton` and its loading test, with keys in `en`, `fr`, `es` and `sr`. Update `mintlify/dashboard/inbox.mdx` and its `fr/` and `es/` copies.

Part 1 adds no migration, model call or telemetry event.

## Part 2: one structured extraction per call

### What the model returns

Extend `callSummarySchema` with these fields, so a single call writes the summary and the insights:

| Field | Shape | Shown as |
|---|---|---|
| `intent` | One of `book`, `change_booking`, `price_question`, `hours_or_location`, `problem_or_complaint`, `sales`, `other` | A label the dashboard translates |
| `keyFacts` | Up to 5 short strings, each something the caller stated | A list under **From the call** |
| `nextSteps` | Up to 3 short strings, each an action for the team | A list under **Next steps** |
| `sentimentStart`, `sentimentEnd` | `positive`, `neutral` or `negative` | "Started upset, ended calm" style labels |

A fixed intent list lets the dashboard translate labels and lets a later filter or chart group calls. Free-text intent would duplicate the summary.

The prompt keeps today's rules: the transcript is untrusted data, and the model copies only what the caller said. Key facts and next steps come back in the business's default language, because the team reads them. The summary keeps its current language rule.

### What it leaves out

- **A sentiment timeline:** the worker has the transcript text and no per-turn audio signal from GPT-Live. A line drawn from the text of a 3-minute call would show noise. Start and end answer the question an operator acts on: did an upset caller leave upset?
- **A CSAT score:** customer satisfaction (CSAT) is a rating the customer gives. A number the model guesses from the transcript would look like a measurement, and owners would compare agents and months by it with nothing behind it. A real score needs the caller to answer a question after the call, which is a separate spec with its own consent and texting rules.

### Where it runs

In `generateCallSummary`, in the same worker job, before `finalizeConversationSession` writes the session. With insights on, the job calls the model for every call with a summarizable transcript, including booked calls that skip the summary today. `finalizeConversationSession` saves the result in the same transaction as the summary, so `call.completed` fires after the insights exist.

A model failure or timeout leaves the insights empty and finalizes the call as today. The Summary section then shows Part 1 only.

### Storage and privacy

Add a nullable `insights` jsonb column to `conversation_sessions`, beside `summary`. The table already has its policy (`packages/db/migrations/0002_rls.sql:87`) and one row per call (`conversation_sessions_call_unique`), so RLS needs nothing new.

Insights quote the caller, so they follow the transcript:

- The retention sweep in `packages/domain/src/server/privacy.ts:33-48` clears `insights` for every call whose transcript it deletes, in the same loop that clears the summary.
- Deleting a conversation or business deletes the session row by cascade.
- The dashboard masks key facts and next steps with `ph-mask`.
- Telemetry carries labels and counts, never the text.

### Cost per call

Estimates for a 3-minute call on `gpt-6-luna` at OpenAI's standard rates, $0.10 per million input tokens and $0.50 per million output tokens ([OpenAI pricing](https://platform.openai.com/docs/pricing), read 2026-12-09):

| Part | Tokens |
|---|---|
| Transcript, about 400 spoken words as JSON turns | 800 to 900 input |
| Instructions with the new fields | 500 to 600 input |
| Answer, JSON fields | 200 to 300 output |
| Reasoning on `low` | 0 to 1,000 output |

That's 1,300 to 1,500 input and 200 to 1,300 output tokens, or $0.0002 to $0.0008 per call. A call at the 12,000-character transcript bound costs about $0.0015. For scale, the same page lists GPT-Live at $0.05 per active minute, $0.15 for this call.

When the summary would run anyway, insights add only the extra instructions and fields, about $0.0002. A deployment that sets `AI_SUMMARY_MODEL` to a pricier model pays that model's rate: `gpt-6-sol` costs 20 times as much.

Measure the real figure before rollout from `$ai_generation` events with operation `call.summary`.

### Telemetry

- `$ai_generation` records the combined call under a new operation, `call.insights`, so its cost stays separate from `call.summary`.
- A new server event, `voice.call_insights_recorded`, fires from `finalizeConversationSession` with `businessId`, `callId`, `intent`, `sentimentStart`, `sentimentEnd`, `keyFactCount` and `nextStepCount`. Add it to the registry in `packages/telemetry/src/index.ts`, with a test on its production path.

### Rollout

1. Ship Part 1.
2. Build Part 2 behind a worker setting, off by default, plus a per-business flag the host sets.
3. Run it on staging calls and read 50 results against their transcripts for invented facts and wrong intents.
4. Turn it on for the host's own businesses and compare `call.insights` cost with the estimate.
5. Turn it on for everyone the owner chooses.

The owner decides whether insights come with every plan.

## Open questions, answered

1. **Website chats, Instagram and texts too?** Not in v1. The request is about the call page, and a chat shows its whole thread on one screen already.
2. **In the public API and webhooks?** Not in v1. An API field is a contract, so wait until the shape holds up on real calls.
3. **Backfill old calls?** No. It would bill the model for calls nobody is looking at, and expired transcripts can't be read.
4. **Mark next steps done?** No. Follow-ups already have **Mark done**, and a second checklist would compete with them.

## Verification

- Unit tests cover the schema, the per-call outcome in `getCallDetail`, the agent-actions lines and the retention sweep clearing `insights`.
- An integration test covers the migration and RLS against PostgreSQL. Run `pnpm db:check` and `pnpm db:verify-rls`.
- `pnpm telemetry:coverage` passes.
- An e2e test opens a finished call and sees the Summary section.
