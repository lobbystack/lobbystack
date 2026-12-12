# Understand the voice runtime

LobbyStack uses OpenAI's `gpt-live-1.1` for SIP phone calls and WebRTC browser calls. OpenAI hosts the audio. The admin app starts each call and the worker runs it.

## How a GPT-Live call works

GPT-Live talks with the caller and hands anything that needs business data to LobbyStack. OpenAI calls this client delegation. The worker holds a sideband WebSocket to each session, receives the delegated request, and answers it with the agent core.

The agent core (`packages/agent-core`) is an AI SDK `ToolLoopAgent`. Its tools cover:

- business hours, services, and answers from the business's knowledge
- finding openings and booking, or taking a booking request, depending on the business's booking mode
- looking up, cancelling, and rescheduling a caller's appointment after verifying the caller
- taking a message for the team
- transferring the call (phone only) and ending it

`packages/agent-core/src/capabilities.ts` decides which of these tools a call or chat gets. The agent's instructions and GPT-Live's list of backend tools both read that decision, so GPT-Live only offers what the agent can do.

The caller hears silence while the agent works, so calls keep it short:

- GPT-Live's instructions follow the structure in OpenAI's GPT-Live prompting guide: its role and speaking style, the backchannel and interruption policies, then a delegation policy that lists what the backend can do for this business on a phone or browser call.
- GPT-Live gets the business profile, opening hours, upcoming closures, services, staff and its rules when the call starts. It answers from those facts and doesn't delegate them. In the voice eval, it answered partner prices from the profile without a hand-over; without the profile, it delegated them and the answer took 1.3 seconds more. The business profile says what the business does, sells and charges, in about 1,500 tokens. The worker writes it with AI (`business.generateSummary`, `businessProfile.ts`) a few minutes after the knowledge changes, from the text entries and FAQs first, then the website's main pages, then uploads, and nobody edits it. Website chat, texts and Instagram get the same profile. The text entries aren't listed in the prompts on their own: the profile covers them, and `searchKnowledge` finds them. A sibling job (`business.extractHours`) fills the opening hours from the passages that state them, unless an operator set the hours. `businesses.hours_source` records who set them: `none`, `generated` or `operator`.
- Both models take business facts only from the business's information, explain general terms in the business's field from general knowledge, and decline unrelated tasks and trivia. A business rule such as "Only answer from our information" turns general knowledge off.
- When someone's safety is at risk, such as a gas smell at a heating company, GPT-Live gives the safety step and the business's offer of help itself, and hands the request to the backend once the caller accepts. Handed over at once, the backend's low-reasoning answer dropped the offer about half the time, and medium reasoning, which kept it, added 0.5 to 3.7 seconds to ordinary answers.
- Booking tools say why a time isn't bookable: no opening hours, closed that day, outside opening hours, a planned closure, no staff for the service, a calendar that hasn't synced, or taken. Only a taken time is reported as booked. With instant booking and no opening hours, the agent and GPT-Live take the caller's request as a message instead of offering times. On a browser call or a website chat, each open time names the city of the business's time zone, such as "9:00 AM Toronto time", since the visitor may be in another time zone.
- The agent runs on the `AI_CHAT_*` endpoint and model, with `low` reasoning and OpenAI's `priority` processing tier. Set `AI_DELEGATION_MODEL`, `AI_DELEGATION_REASONING_EFFORT` and `AI_DELEGATION_SERVICE_TIER` to change that.
- When a step only calls tools that save something or end the call, the agent returns their result without a second model call: taking a message, an appointment or cancellation request, starting a keypad PIN check, a transfer, and ending the call. Lookups go through the model, which answers from them, from the business facts or from general knowledge, in the caller's language. Answered without the model, an empty search told a caller asking a general question that the business had nothing, and a services list came back instead of a booking.
- On a call, a request to cancel or move an appointment takes an email only after the caller hears it read back and confirms it. The agent marks that with `callbackEmailConfirmed`, and the tool refuses the email without it, so the agent reads it back first.
- On a call, the agent's answer names the question the business's information doesn't answer, if any, and the worker saves it to the business's list of unanswered questions when the agent searched the business's knowledge in that request. The agent decides with its answer in view, so a question it answered, such as "do you use another provider?", stays off the list, even after a search that found nothing. A request that ends without that answer, on a saved message, a failure or the caller hanging up, saves the query of a search that found nothing instead. Each later request in the call gets the questions the call already saved, so a caller who asks again in other words doesn't add a second row. Website chat, texts and Instagram save it with the `saveUnansweredQuestion` tool, which refuses the save and asks the agent to search first when it hasn't searched since the person's last message. On those channels, a search that finds nothing also saves its own query. Each request saves one question at most, so a second search in other words or a later save adds nothing after an empty search.
- Each request tells the agent which language the caller speaks. `live/callerLanguage.ts` reads it from the caller's latest turns and falls back to the language the call started in.
- Every answer holds facts and the request's status, never instructions. GPT-Live's own instructions say what to do with each kind of result. The worker trims each answer to OpenAI's 500-token limit for an append.
- A request gets 30 seconds, then the caller hears that it couldn't be completed. The agent's model retries a failed OpenAI request once, and cuts a request with no response after 12 seconds so the retry still fits. The end-of-call checks in [What the worker does during a call](#what-the-worker-does-during-a-call) don't retry, and give up after 8 seconds. Website chat, texts and Instagram keep the AI SDK's two retries.
- An answer that takes over 4 seconds gets a spoken "still checking" update. A step that needs another one sends quiet progress with `session.thinking.append`, such as "looked up open times. Nothing has been booked yet."
- The session leaves `delegation.acknowledgement_delay_ms` unset, so GPT-Live acknowledges a hand-over at once. Its instructions keep that line to a few words and never the same ones twice in a call, after a caller heard "Let me check" before nearly every answer. In the voice eval, answers that end the call took 0.4 to 1.1 seconds and lookups 1.3 to 3.2 seconds. With an 800 ms delay, the agent's first progress update cancelled the pending acknowledgment, and a caller waited 1.9 seconds in silence.
- The worker answers requests one at a time, in order. When the caller makes a new request before an older one finishes, the older result goes to GPT-Live as background facts instead of being spoken, and the newer request's agent sees it. A transfer that started is the exception: nothing cancels it, so GPT-Live says it, with its safety step first. Each request's agent also sees the actions earlier requests took and the latest lookup, so a changed request reschedules instead of booking twice.
- If OpenAI rejects an answer, the worker sends a short failure in its place, so the caller doesn't wait in silence.
- A booking repeated for the same caller, service and time returns the existing appointment instead of reporting the slot as taken.

The sideband also receives copies of the call's audio, as OpenAI's [server-side controls guide](https://developers.openai.com/api/docs/guides/voice-server-controls?api=live) describes: the agent's as `session.output_audio.delta` and the caller's as `session.input_audio.append`. Both carry 16-bit PCM at 24 kHz. The agent's audio includes silence, because GPT-Live is full duplex, so the worker counts a chunk as speech only when it's loud, for the greeting, the goodbye and the silence timeout. Words in the output transcript count as speech too, so all three keep working if OpenAI stops sending the audio events. The worker only measures the caller's audio. `live.closed` logs both in `outputAudio` and `inputAudio`. Latency telemetry measures the agent's speech from the output transcript.

Keypad presses on phone calls reach the sideband as `transport.dtmf.received`, an event OpenAI sends only to sidebands. The worker adds each press to the caller's turn as `[pressed 1]`. The saved transcript and the next delegated request both show it, and a press resets the silence timeout.

The worker logs each answer as `live.delegation` with `agentMs`, `totalMs`, `queueMs` (time waiting for an earlier request), `tools`, `modelSteps`, `directAnswer`, `stepMs` (each model step with the tools it called), `toolMs` (time in tools), `failed` and `superseded`. It also records each answer's tokens and cost as an AI generation with the operation `voice.delegation`.

### Keypad PINs

A business can require a PIN before the agent cancels or reschedules (verification mode `passcode_required`). Operators set each caller's PIN on the contact's **Details** tab, and `contact_passcodes` keeps only a salted scrypt hash of it, with `OTP_HASH_SECRET` (or `ENCRYPTION_KEY`, then `BETTER_AUTH_SECRET`) in the hash input. Changing that secret makes every saved PIN stop matching.

GPT-Live never hears key presses, so the worker takes the PIN:

- On a phone call for such a business, every press goes into the transcript as `[pressed a key]`, without the key, so a PIN typed early stays out of it too.
- When `verifyAppointmentForChange` returns `requiresPasscode`, the agent calls `requestKeypadPasscode`, and the controller starts taking keys for that verification. GPT-Live is told to ask the caller to type the PIN and press the pound key.
- The PIN ends at the pound key, at 8 digits, or 6 seconds after the last key once it has 4 digits. The star key starts it over. With no key for 60 seconds, the controller stops taking a PIN.
- The digits go only to the domain check. The transcript gets `[typed a PIN]`, GPT-Live gets the outcome with `session.instructions.append`, and the next delegated request sees the check's result with the verification and appointment ids, never the PIN.
- Each change allows 3 tries. Five wrong PINs in a row, across calls, lock the contact's PIN until an operator sets a new one. A caller without a PIN, or with a locked one, can't change appointments on a call, and the agent passes a cancellation to the team.
- An accepted PIN counts for that appointment until the verification expires (10 minutes), but only on the call where the caller typed it. The agent doesn't ask for it again for the other change on that call. A later call from the same number has to type it again, because caller ID can be spoofed. Each verification records its call in `appointment_change_verifications.call_id`.

## Greet the caller before they speak

GPT-Live waits for the caller by default. To make it greet first, the worker sends the greeting command with `session.commentary.append` and `delegation_id: null` as soon as it sees `session.started`. A phone call's session starts before the worker attaches, and the sideband replays the last 3 seconds of events, so an attach within 3 seconds still sees it. A later phone attach sends the command 3.5 seconds after the connection opens.

A browser call's session starts during the request that creates it, before the browser has OpenAI's answer to connect its audio. A command sent on `session.started` could start the greeting before the caller can hear it. So on browser calls the worker sends the command once the caller's audio reaches the session, which OpenAI reflects to the sideband as `session.input_audio.append`, or 2.5 seconds after `session.started` when none arrives.

On November 2, GPT-Live spoke the greeting word for word on 5 browser calls out of 5, 0.9 to 1.6 seconds after the worker attached. The browser showed the call as live 1.3 to 2.4 seconds after the caller clicked. Phone calls haven't been tested this way.

On `gpt-live-1.1`, in the voice eval on December 5, the commentary command greeted word for word on its first send in 44 runs out of 44, with a median of 0.7 seconds. OpenAI's form for exact wording, `session.instructions.append` with the text inside `<say>` tags, greeted in 10 runs out of 10, but read the tags aloud in 2 and started at 1.3 seconds, so the worker keeps commentary.

The session config used to carry the command in its starting history (`input`), with a fallback after 4 seconds of silence. From October 3 to 8, GPT-Live greeted from the starting history on 24 of 40 calls that connected audio, 1.9 to 4.2 seconds after the worker attached, so callers often waited 5 seconds for the fallback. The fallback went out with `session.instructions.append`, and GPT-Live ignored those commands: 8 of 16 acknowledged ones from October 3 to 8 went unspoken until the caller spoke or for the rest of the call, and 9 of 9 on three browser calls on November 2. The starting history now leaves the greeting out, so GPT-Live can't say it twice.

After 4.5 seconds without voice from either side, the worker sends the command again, up to 3 commands in all.

The worker stops sending the command once the agent or the caller speaks, or the call starts ending. While the caller's audio is loud, it holds a command for up to 3 seconds, because their transcript arrives after their voice and stops the command. It doesn't resend a command that OpenAI rejected or never acknowledged. OpenAI's guide says an acknowledgment waits until the session timeline reaches the end of the command, so it stays pending on a call whose audio never connected.

The caller cut the greeting short when their first words start before its audio ends, or when the agent has said fewer words than the greeting has. GPT-Live stops as soon as it hears the caller, so its last word can end before their transcript starts. The worker counts only words with a letter or a digit, so punctuation set apart, such as French's " ?", doesn't count. GPT-Live stops to listen, and the worker sends `session.thinking.append` telling it to reply to the caller and not start the greeting over.

The worker logs each step as `live.greeting` with these fields:

- `step`: `sent`, `acknowledged`, `spoken` or `failed`. Once the caller speaks after the greeting started, `completed` or `interrupted` says whether it played out first.
- `attempt`: the number of commands sent so far. A `spoken` step with `attempt` 2 means the second command worked.
- `trigger`: `start` for the first command and `retry` for the others
- `sinceAttachMs`: milliseconds since the worker attached
- `inputAudioMs`: milliseconds of caller audio OpenAI has reflected to the sideband so far

### Why a call goes without a greeting

GPT-Live skips the command on phone and browser calls at similar rates. On the October calls, the session also kept running through the silence before the caller spoke:

- On every phone call that connected audio, the agent's reflected audio started 200 ms into the session and ran until 1.3 to 3.9 seconds before the call ended, whether or not anyone spoke. On a call where nobody spoke for 75 seconds, it covered 73.0 of 75.5 seconds.
- OpenAI acknowledged each greeting command on those calls within 0.7 seconds of the send, so the session timeline was moving.
- Twilio's Elastic SIP trunks offer G.711 (PCMU and PCMA) by default. Twilio's [codec page](https://www.twilio.com/docs/sip-trunking/codecs) lists voice activity detection and discontinuous transmission only for AMR-NB, a codec Twilio enables only on request. The trunk API has no silence settings.

The two calls whose greeting command was never acknowledged had no audio at all: the reflected output audio never arrived, and OpenAI closed the command with "The session closed before the estimated context injection completed." No greeting change fixes those calls.

To check whether audio reaches GPT-Live while a phone caller is silent, compare `inputAudioMs` on the call's `live.greeting` steps with `sinceAttachMs`, and `inputAudio.coveredMs` on `live.closed` with `durationMs`. Coverage close to the elapsed time means audio flowed through the silence. Coverage that grows only while the caller talks means the trunk or the carrier stops sending audio in silence. Zero on browser calls too means OpenAI isn't reflecting the caller's audio.

OpenAI's [Live conversations guide](https://developers.openai.com/api/docs/guides/live-conversations) recommends a recorded or rendered clip for exact wording and a known end. On phone calls, Twilio sends the audio straight to OpenAI, so LobbyStack has no way to play one. Twilio would have to play the clip before it connects the call to OpenAI, or LobbyStack would have to relay the call's audio itself. The browser controls its own playback, so a browser call could play a clip while it holds back GPT-Live's audio.

## Follow a phone call

The number's carrier sends its calls to your OpenAI project's SIP address: a Twilio Elastic SIP trunk, or a Telnyx FQDN connection (see [Use Telnyx](#use-telnyx)). The call then goes through these steps:

1. OpenAI sends a `live.transport.incoming` webhook to `/api/webhooks/openai/live` on the admin app.
2. The admin finds the business from the dialled number. It tries each number in the SIP `Diversion` headers in order, then `To`, `P-Called-Party-ID`, `History-Info` and `X-LobbyStack-Called`, and uses the first one that belongs to a business. A voice webhook that hands a call to OpenAI with `<Dial><Sip>` has to set `X-LobbyStack-Called` to `tel:<dialled number>`, because `To` holds the project there and Twilio refused `P-Called-Party-ID` on that leg in testing. On a forwarded call, the first `Diversion` can hold the business's old line.
3. The admin records the call and reserves minutes for it while it loads the business snapshot. The write that records the call also reads the dialled number's agent, so a moved number answers as its new agent on the next call, and the agent's id goes on the call and its conversation. A call reserves 5 minutes, or what the plan has left when that's less, and the worker adds more as the call runs. Calls share what's left, so the free plan's 30 minutes let six calls start at once. An unlimited plan reserves nothing. The admin rejects the call with SIP 503 when the plan is out of minutes, at its overage cap, or already on as many calls as it takes at once, so the trunk forwards it (see [Calls the agent can't take](#calls-the-agent-cant-take)). It rejects with 603 when the caller is blocked, and 486 (busy) when the number's trial ended.
4. The admin projects the snapshot for that agent and accepts the call with the agent's voice and instructions, then asks the worker to attach. It passes the agent and the reserved length as the call's limit, or no limit on an unlimited plan.
5. The worker opens the sideband, then loads the business, speaks the greeting, and handles the call until it ends.

OpenAI delivers the webhook again when the admin doesn't answer it, for example after a crash. A repeated delivery keeps the first one's call record and agent, and its limit is what the call has reserved by then. It accepts the session again, which fails harmlessly if the first delivery did it, and asks the worker to attach as a resume. If no worker holds the session yet, the one that takes it reads the call's saved transcript before it saves a turn. New turns follow the saved ones, and a call that already has a transcript gets no greeting fallback. A first delivery's attach skips that read.

The caller hears ringing until step 4. The admin logs `live.incoming` with the milliseconds from the webhook's arrival to each step (`lookupMs`, `recordMs`, `acceptMs`, `attachMs`) and `eventAgeMs`, a rough delivery delay with one-second precision. `routedBy` names the header whose number picked the business.

OpenAI's [SIP guide](https://developers.openai.com/api/docs/guides/voice-sip) treats `sip_headers` as untrusted caller metadata, not authorization, and anyone who reaches the project's SIP address can set them. To learn what Twilio and Telnyx really send before routing trusts one header over another, the admin records `voice.sip_routing_resolved` for each call it routes to a business. The event holds no header value, number or ID. It records:

- `carrier`: `twilio` or `telnyx` from their `X-Twilio-` or `X-Telnyx-` header names, otherwise `unknown`
- `routedBy`: the header that picked the business, in lowercase
- `headers`: which names from a fixed list the call carried, and `otherHeaderCount` for the rest
- `diversionNumbers`, `toNumbers`, `pCalledPartyIdNumbers`, `historyInfoNumbers` and `lobbystackCalledNumbers`: how many numbers each routing header held
- `twilioCallSid` and `telnyxConnection`: whether `X-Twilio-CallSid` and `X-Telnyx-Connection-id` were present
- `telnyxConnectionMatches`: whether that connection is the routed number's own, or null without the header
- `routedOutsideTo`: whether a header other than `To` picked the number

`product_events` rows need a business, so a call that reaches none logs the same fields as `live.sip_routing`, with `noNumber` true when no header held a number. When the Telnyx connection names another number than the one routed, the admin also logs a warning without values.

The admin also checks where each routed call came from, after the webhook responds, and logs the answer as `live.sip_auth`. On Twilio it fetches the call named by `X-Twilio-CallSid` over REST, starting beside the number lookup and giving up after 2 seconds. The `twilio` field records `result` (`fetched`, `error`, `timeout`, `malformed` or `unconfigured`), Twilio's `direction`, whether the account, `TWILIO_SIP_TRUNK_SID` and the routed number's Twilio SID match the call's own, its `ageMs` and `verifyMs`. The `telnyx` field records whether `X-Telnyx-Connection-id` was present and names the routed number's connection. The line holds no header value or phone number, and routing ignores it. A later change will refuse calls that fail the check.

A caller who withholds their number gets a new contact with no number, the same as a browser caller. The agent can't block that contact. The worker also skips the call's Twilio price lookup. The trunk carries every business's calls, so a match on start time alone could pick another business's call.

### Calls the agent can't take

A business out of minutes, on Free or at a Starter or Pro overage cap, still gets its calls. The admin rejects the GPT-Live session with SIP 503 before accepting it, and the trunk fails the call over to its disaster recovery URL, `/api/webhooks/twilio/voice`. That route asks `resolveRefusedCallForward` in `packages/domain` where the call goes, and answers with a `<Dial>` whose `timeLimit` ends the call after 30 minutes (`FORWARDED_CALL_LIMIT_SECONDS`), instead of Twilio's default of four hours:

1. The transfer number of the dialled number's agent.
2. Otherwise, the owner's verified mobile. During a number trial, that's the trial's verified phone.
3. With neither, `<Reject reason="busy"/>`, and the caller hears a busy signal.

The route skips a forward to the dialled number itself, and to the line in Twilio's `ForwardedFrom`, because a line that forwards its missed calls to LobbyStack would send the call straight back. Each candidate also has to pass `transferNumberRefusal`, the rule every number calls leave for follows: transfer numbers, staff phones and live transfers too. It refuses a country Twilio can't call, including one that shares an allowed calling code such as Jersey on +44, and a premium-rate, shared-cost or personal number, which libphonenumber reads from the number. During a trial without a verified mobile, it allows only US, Canadian and Puerto Rican numbers and mobiles verified in the business. Each forward the route makes records `voice.call_forwarded`, and a forward turned down at the forward limit records nothing. A trial number that runs out also moves off the trunk, so later calls reach the same route as its voice URL.

Free takes 5 calls at once and Starter 10, phone and browser calls together, and Pro, Enterprise, self-hosted servers and partners' businesses have no limit (`concurrentCalls` in `billingPlanCatalog`). The admin checks the limit in the transaction that records the call. That transaction first takes a per-business advisory lock, so two calls racing for the last slot queue on it, and the second counts the first once the first commits.

A call counts while it has no `ended_at`, except a blocked caller's. A call still open 35 minutes after it started counts no more: the worker ends every call by 30 minutes, so its end was lost to a crash or a webhook that never arrived. A refused call leaves no record. It fires `voice.concurrent_limit_reached` and posts a bell notification for the business's admins, at most one a day. Telnyx retries a refused call once with the same SIP `Call-ID`, so the event carries `sipCallKey`, a hash of that `Call-ID`, and a refusal whose key already has an event in the last 10 minutes records nothing. An operator's own dashboard test call shows its error on screen and posts no notification. The landing site's demo business takes no part in the limit.

Forwards on Twilio have a limit of their own with the same numbers: 5 in progress on Free and 10 on Starter, however many calls are open, and none on a plan without a limit. The next caller past it hears a busy signal. A business on all its calls at once still forwards the next call, and can't take any number of calls through its own phone. Before the voice webhook answers with the forward's `<Dial>`, `resolveRefusedCallForward` gets Twilio's `CallSid`, takes the same lock and counts the business's open forwards, and records `voice.call_forwarded` only for a forward it admits. An admitted forward gets a row in `refused_call_forwards`, keyed on Twilio's `CallSid`, with no caller details. The row stays out of the call log and billing. The `<Dial>`'s `action` is `/api/webhooks/twilio/voice?forwardEnded=<business ID>`, which Twilio requests when the forward ends, whoever hangs up. The route checks its signature like any Twilio request, ends the row, and hangs up. A retried webhook for the same `CallSid` gets the forward again without counting it twice. A forward still open 35 minutes after it started no longer counts, and the business's next forward deletes it. The staff-first webhook forwards a refused call the same way.

Twilio fails over to the next origination URI, and then to the disaster recovery URL, on any final error except 2xx, 400, 404, 405, 410, 416, 482, 484, 486, and 6xx ([Twilio](https://www.twilio.com/docs/sip-trunking)). That's why the limit uses 503 and not 486. The other 503 rejections, a missing snapshot or a failed setup, reach the same forward. The function takes only a business and a number, so a white-label partner's businesses can reuse it.

A Telnyx number has no disaster recovery URL, and a forward Telnyx stores has no time limit. Telnyx retries a 503 from its second signaling address, so OpenAI sends a second `live.transport.incoming` for the same call and the admin refuses it again. Telnyx then forwards the call to the number stored as the Telnyx number's forward on failure. Each time the worker routes the number, it sets that forward to what `resolveRefusedCallForward` in `packages/domain` answers, and saves it in `phone_numbers.refused_calls_forward_to`. The Telnyx voice webhook uses the same function. A new transfer number or a newly verified owner phone queues a routing job for the business's Telnyx numbers, and so does moving a number to another agent. The hourly number sweep reroutes any number whose saved forward no longer matches, such as after a change of owner. With nowhere to forward, the worker turns forwarding off and the call fails.

Forwarding never accepts the GPT-Live session, so it uses no OpenAI audio and no plan minutes or transfer attempts, and the call gets no call record. Twilio bills the call at Programmable Voice rates instead of trunking rates: the inbound minutes on the number plus the outbound `<Dial>` leg, for as long as the forwarded call lasts. On 2026-10-24, US rates were $0.0085 a minute to receive on a local number ($0.0220 toll-free) and $0.0140 a minute to call out ([Twilio US voice pricing](https://www.twilio.com/en-us/voice/pricing/us)), about $0.023 a minute in all. Twilio may still bill a few seconds of the refused trunk leg.

### Time limits and counts the carrier sets

These calls run outside a `<Dial>` from LobbyStack, so no `timeLimit` ends them:

- **Live transfers on the Twilio trunk**: a REFER makes Twilio dial the transfer number as a child call of the trunk call, and the trunk call ends as the child starts. Twilio's call logs show the child with direction `trunking-originating`, `ParentCallSid` set to the trunk call, and the trunk call's trunk and number; on 2026-11-14 one child ran 454 seconds after a 210-second parent. Only the carrier's maximum call duration ends the child: four hours, or 24 with the account's **24-Hour Maximum Call Duration** setting on ([Twilio](https://www.twilio.com/docs/sip-trunking/extended-call-duration)). LobbyStack ends it sooner, as [End transferred calls](#end-transferred-calls) describes. The call stops counting toward calls at once when GPT-Live's session closes. A transfer from a staff-first number goes through the `refer` step, whose `<Dial>` stops at 30 minutes.
- **Live transfers on Telnyx**: OpenAI's REFER on a Telnyx connection dials the transfer number with no time limit, and LobbyStack stores no Telnyx call id to end it with.
- **Refused calls on Telnyx**: Telnyx forwards a call the agent refused to the number stored on the Telnyx number, with no time limit and no callback when it ends. LobbyStack can't tell when such a forward is over, so it limits forwards on Twilio only.

Telnyx offers no setting that ends these calls. The number's call forwarding has no time field ([Telnyx call forwarding](https://apispec.telnyx.com/callforwarding-7389943d0)). The outbound voice profile limits calls at once, the price per minute, destinations and daily spend, and the daily spend limit refuses new calls without ending one under way ([Telnyx outbound voice profiles](https://developers.telnyx.com/api-reference/outbound-voice-profiles/create-an-outbound-voice-profile)). Call Control's `time_limit_secs` applies only to calls it dials itself.

### End transferred calls

The OpenAI webhook stores the trunk call's CallSid from the `X-Twilio-CallSid` SIP header in `calls.carrier_call_id`, when the header holds `CA` and 32 hex digits. When a transfer reaches `referred` or `completed`, the worker queues one `call.capTransfer` outbox job for the call, due `TRANSFERRED_CALL_MAX_MS` (30 minutes) later. Because the job sits in the outbox, a worker restart doesn't lose it.

The job lists the trunk call's children by `ParentCallSid` and ends each one that has run 30 minutes: `Status=completed` for a call in progress, `Status=canceled` for one still queued or ringing. It ends a leg only when the parent and the leg both ran on `TWILIO_SIP_TRUNK_SID` with direction `trunking-originating` and a number SID among the business's own Twilio numbers. Otherwise it logs `call.transfer_cap_not_ours` and touches nothing. A leg that hasn't run 30 minutes, such as one from a later transfer in the same call, sends the job back to wait until it has. A Twilio error fails the job, and the queue retries it for about three hours. Each ended leg appears in a `call.transfer_capped` log line with our call id and Twilio's CallSids.

LobbyStack doesn't end a transfer on a call without the header, on a Telnyx call, or on a deployment without `TWILIO_SIP_TRUNK_SID`.

### Ring a staff phone first

A business with staff answers first on has its Twilio numbers on `/api/webhooks/twilio/staff-first/incoming` instead of the trunk. `desiredNumberRouting` returns `staff_first` while the number's agent has the setting on, and a trial's `fallback` wins. Hours never move a number: the webhook applies them on each call. Telnyx numbers stay on the agent, and the dashboard shows the setting as unavailable. See [the spec](../specs/staff-answers-first.md) for the open Telnyx questions.

One route, `/api/webhooks/twilio/staff-first/[step]`, checks Twilio's signature and handles each step:

1. `incoming` rejects a blocked caller and a number whose trial ended. It sends the call to GPT-Live outside the mode's hours, on a plan without the feature, when the staff phone is the line in `ForwardedFrom` or the caller, when the same caller is already ringing it, or with no transfer attempts left. It does the same once the business's staff-answered calls reach `STAFF_BRIDGED_MINUTES_PER_DAY`, 600 in 24 hours, on every plan. The check on the same caller catches a forward from a carrier that leaves out `ForwardedFrom`: each ring's attempt carries a hash of the caller, and a second call within the ring time plus 15 seconds goes to the agent. A withheld number can't be matched, so the first `<Dial>`'s timeout limits that loop. Otherwise it reserves one `outbound_call_attempts` and dials the staff phone. Hours and the staff phone come from the business snapshot, projected for the dialled number's agent.
2. `staff-prompt` tells the staff leg who's calling and waits for a key. `staff-press` bridges the call on a 1 and hangs up on anything else, so a voicemail never keeps the call.
3. `staff-result` reads `DialBridged`, because Twilio reports `DialCallStatus=completed` when a voicemail answers and nobody presses 1. An accepted call gets a record, fires `call.completed`, and ends. `<Dial timeLimit>` stops it at 30 minutes. Anything else plays the handover message and dials GPT-Live.
4. `receptionist-result` ends a call that ran its course. A refusal goes through `resolveRefusedCallForward`, as on the disaster recovery URL. A `DialSipResponseCode` of 603 gets `<Reject>`. A 503, a 486, or a refusal with no code gets the forward, or a busy signal when `resolveNumberFallback` finds nowhere to send it. The spike looked for `SipResponseCode`, which isn't Twilio's name for this field, so check `DialSipResponseCode` on a real refusal.
5. `refer` dials the target in `ReferTransferTarget` for at most 30 minutes, after checking `isAllowedTransferPhone`. `<Dial>` needs `referUrl`, or Twilio refuses the REFER with error 13802.
6. `fallback` is the number's voice fallback URL. It dials GPT-Live without reading the database, so a failed `incoming` still reaches the agent.

The `<Sip>` address is `sip:<project>@sip.api.openai.com;transport=tls;secure=true?X-LobbyStack-Called=tel:<dialled number>`. Keep SRTP in the URI: the `secure="true"` attribute gets the call refused with `Live SIP calls require SRTP`. Staging and production share an OpenAI project, so a new header has to reach production before staging can use it.

A staff-answered call has a `calls` row with the provider `staff_answered`, keyed on Twilio's `CallSid`, and `billing_excluded` set. It has no session, minutes or conversation, and it stays out of analytics, the finance export and the trial's call count. `call.syncPrice` adds up the parent call and each connected child leg. For a call that went on to GPT-Live, it finds the inbound call by caller, the business's numbers and start time. Twilio bills these calls at Programmable Voice rates rather than trunking rates.

Twilio's `<Say>` uses Amazon Polly voices, and Polly has no Serbian, Vietnamese, Tagalog or Ukrainian voice. A business whose default language is one of those skips the caller messages, and its staff hear the prompt in English.

## Follow a browser call

Dashboard test calls, the website widget, prospect demos, and the landing site demo all start at `/api/voice/live/session`. The browser sends its WebRTC offer, and the admin:

1. checks who is calling: an operator from the dashboard, a widget session token from its allowed site, a prospect demo token, or the landing site's public demo business
2. applies rate limits, checks the plan's minutes and its calls at once, and loads the business snapshot, projected for the call's agent. A business at its limit gets 429 `concurrent_call_limit_reached` before the admin opens a GPT-Live session, since OpenAI bills a session that never starts
3. creates the GPT-Live session, records the call, and asks the worker to attach
4. returns OpenAI's answer so the browser connects its audio

On the cloud, the landing site's demo, LobbyStack's own chat on lobbystack.com, dashboard test calls and prospect demos start only from a country where LobbyStack sells numbers, the union of `numberCountries()` and `numberRegistrationCountries()`. `browserCallAllowed` in `packages/domain` decides from Cloudflare's `cf-ipcountry` (`trustedClientCountry`). It allows the call when no trusted country arrives, as on a self-hosted server, refuses `XX` and `T1`, and allows a dashboard test call from anywhere once the business has a number. Customers' own widgets and phone calls aren't covered. A refused call gets 403 `voice_unavailable` with the usual message and records `voice.browser_call_refused` with the call's kind and the country. The pages hide the call instead: the cached landing page and the dashboard ask `GET /api/voice/live/availability`, the widget's config sets `voiceEnabled`, the prospect demo's preview sets `browserCalls`, and the setup guide drops its call step.

A dashboard test call can name an `agentId`. The admin checks it under the operator's own access and answers 404 `agent_not_found` for an archived agent or one outside their business. Widget calls answer as the widget key's agent, and every other caller gets the default agent, whatever the browser sends.

The landing site demo can send a `language`, one of the `RuntimeLocale` values. It sends the page's language, except that the English page sends the visitor's browser language when the site has no pages in it, such as German (`callLanguage` in `LobbyStackAuraVoiceDemo.tsx`). The admin ignores it from every other caller and when it isn't one of them. A language that differs from the business's default replaces the snapshot's default locale and its greeting, which becomes the standard greeting in that language (`defaultGreeting`), so the agent speaks it from the first word. The admin passes the same `language` to the worker on attach, which applies it to the snapshot it loads, so the greeting command matches the session. A call the worker recovers after a restart loses the choice and falls back to the business's default language.

The browser shows the call as connecting until the agent starts speaking, so the animation ends on the greeting. GPT-Live's audio track runs through silence and its data channel has no speech event, so `useWebVoiceCall` takes the first of these:

- The remote audio gets loud, by the worker's voice threshold.
- A transcript delta with words arrives from either side. A delta covers audio that already started, so it trails the audio. A caller who speaks first also ends the wait, because the worker then stops sending the greeting.
- 9 seconds pass after the peer connects, which covers a greeting from the worker's first command or its first retry.

If the browser refuses to play the agent's audio, for example under an autoplay rule, the hook reports it once through the call's `error` event with the reason `audio_blocked`, and tries again on the caller's next tap or key press. The call goes on.

For an agent with no greeting, the session response has `agentGreets: false`, and the call goes live when the peer connects. The `connected` call event and its telemetry always fire when the peer connects. The caller can hang up from the orb during the wait.

The browser can only close the session. It can't change instructions or answer delegations. Before it sends its WebRTC offer, the browser waits for ICE candidate gathering to finish, for up to 10 seconds. When the caller hangs up, it sends `session.close` and mutes the microphone. It keeps the connection open until `session.closed` arrives, for up to 15 seconds. The host's own prospect demos don't count against minutes. A partner's demo is one of the partner's businesses, so its calls count like theirs. Every demo's agent can only answer questions and take messages.

## What the worker does during a call

Once attached, the worker owns the call until OpenAI closes the session. It:

- speaks the business greeting as soon as the session starts, or on a browser call once the caller's audio connects
- saves each caller and agent turn to the transcript
- transfers phone calls with a SIP REFER to the destination number, once GPT-Live has told the caller
- hangs up after the agent's goodbye has played, when the agent ends the call
- asks whether the caller is still there after 8 seconds without speech or keypad presses from either side, asks once more 8 seconds later, and ends the call with a goodbye after another 8 seconds. Its own questions don't start the count over; the caller speaking or pressing a key does. The count starts once the caller has heard the agent's first words, and runs from when the agent's audio finishes playing. If the caller speaks first, or the greeting commands go unspoken, it starts then. It doesn't ask while the caller waits on a transfer, types a PIN or is about to be hung up on, or once the call starts ending. On November 2, a silent browser call with 10-second gaps heard both questions and the goodbye, and ended 46 seconds in.
- ends the call at the duration limit. The limit is the minutes the call has reserved, and at most 30 minutes. When the admin sends no limit, as on an unlimited plan, the call stops at 30 minutes. A request still being answered pauses the silence timer.
- records the final call state, billed seconds, and estimated cost
- queues a copy of OpenAI's stored recording into LobbyStack storage, where the copy follows the plan's retention (see [Recordings](#recordings))
- reports the call to the dashboard's live-call count

When the caller is done, GPT-Live hands the call to the backend and says nothing while it waits. The caller is done when they say goodbye, "that's it" or "nothing else". Only the backend can hang up, so GPT-Live hands it every ending, even one it could answer itself. The agent then calls `endCall` with the reason `caller_finished` and writes no reply.

The worker sends the answer, "The call is ending.", with `session.commentary.append`, and sends no "still checking" update. GPT-Live says one short goodbye when it hears it. Instructions that let GPT-Live say its goodbye before the answer failed: it took the goodbye for its reply and kept the call in 5 of 12 API runs with phone audio, and in 5 of 6 staging calls. With the goodbye after the answer, GPT-Live handed the call over in 24 runs out of 24. In 3 of them, it also said "Bye" or "Take care" while it waited, so the caller heard two goodbyes.

For a caller who is done, the worker hangs up once the request has an answer, GPT-Live's goodbye after it has finished playing, and both sides have been quiet for 2 seconds. When GPT-Live says nothing within 4 seconds of the answer, the worker stops waiting for the goodbye. If GPT-Live keeps talking, the worker hangs up 20 seconds after the agent ended the call or the caller last spoke, whichever is later. If the caller says anything after GPT-Live handed the call over, the worker holds the hangup. Once the caller has paused for 0.8 seconds, it sends the conversation to the delegation model, which answers whether the caller's latest words only close the call, such as "Thanks, bye", or keep it going, such as "oh, one more thing". The worker also asks a similar question when GPT-Live skips the hand-over, as the next paragraph describes. On "done", the hangup goes ahead once both sides have been quiet for 2 seconds. On "continue", or when the check fails, the worker cancels the hangup and the call goes on. If the caller says more while the check runs, the worker checks their newest words again. GPT-Live handing over another request also cancels the hangup, and it hands the call over again when the caller is done. `live.caller_done_check` logs each answer and how long it took.

GPT-Live also answers some goodbyes itself and never hands the call over, even though its instructions say to. On 2026-10-30, 11 of 66 eval runs where the call should have ended stayed open this way, in English and French, and code from 2026-10-09 failed just as often. Without a hand-over, nothing ends the call until the silence timeout. So when GPT-Live gives a short reply that isn't a question, with no request running, and both sides stay quiet for 1.5 seconds, the worker sends the conversation to the delegation model (`callerIsLeaving` in `packages/agent-core/src/live/callerDone.ts`). The model answers `done` only when the caller clearly says goodbye, has to go or needs nothing else. Thanks alone doesn't count. On `done`, the worker hangs up once the reply has played and both sides have been quiet for 3.5 seconds. It waits longer than after a hand-over because a 2-second wait hung up on a caller saying "oh wait". `live.missed_goodbye_check` logs each answer and how long it took.

The check exists because GPT-Live answers a caller's "bye" after its own goodbye but rarely hands the call over again. Letting only a new hand-over cancel the hangup didn't work either: GPT-Live answered "Oh wait, one more thing" with "Go ahead" and no hand-over, and the call ended before the caller asked their question. With the check, API runs with phone audio ended the call after a trailing "Goodbye" 6 times out of 6, and never ended one in 14 runs where the caller said "Oh wait, one more thing".

When the caller speaks before the agent has answered, the worker sends the answer as a silent note that the caller spoke again, so GPT-Live replies to them instead of saying goodbye. The check still decides whether the call ends.

To test a change to this flow against GPT-Live, see [Test a voice change before you ship it](./testing.md).

A call that ends this way, or that the caller hangs up while the worker waits, gets the disposition `caller_finished`, and `live.closed` logs `end: "caller_finished"`. The worker ends a spam or abusive call the way it ends a timeout, described below: once GPT-Live has finished speaking, or after 4 seconds of silence, whatever the caller says. If GPT-Live answers a goodbye without handing it over and the check misses it too, the silence check-ins ask the departed caller whether they're still there, and the call ends about 25 seconds later with a goodbye.

The worker records the first reason the call started ending. If a caller says goodbye during a deploy's wrap-up and the agent calls `endCall`, the call keeps `service_restart`. A `caller_finished` end no longer counts once the caller keeps the call going, so a later timeout records its own reason. A REFER that went out outranks every other reason until the transfer fails. When nothing ended the call on purpose, OpenAI's close reason decides: `remote_hangup` becomes `caller_hung_up`, and a dropped connection becomes `connection_lost`.

Before a timeout ends the call, the worker tells GPT-Live why and asks it for a short goodbye with `session.commentary.append`, then hangs up once the goodbye has played. On November 2, GPT-Live said it on both silence timeouts tested. It listens for the goodbye from the moment OpenAI acknowledges the command, so a sentence GPT-Live was already saying doesn't pass for it. Without an acknowledgment within 2 seconds, it listens from the request. GPT-Live can ignore a command appended mid-call, so the worker hangs up anyway after 4 seconds of silence, or 15 seconds in all. The duration limit's goodbye starts 30 seconds early, so it fits inside the reserved minutes. A call that reserved less than a minute gets half its length to talk instead, so a 30-second reservation still gets 15 seconds of conversation.

A phone call on a plan with a minute limit asks for more minutes 60 seconds before the duration limit's goodbye would start. Each top-up adds 5 minutes, or what the plan has left when that's less, and no call goes past 30 minutes. The worker moves the goodbye back by what it got, then asks again a minute before the new goodbye.

When the plan has nothing left, the goodbye starts on time. When the request fails, the worker tries again every 10 seconds until the goodbye starts. A top-up queues no Polar usage sync: the call's finish replaces the reservation with the seconds the call used and syncs those.

When a transfer is already under way or the call is ending, the transfer tool reports that the transfer couldn't start, so GPT-Live doesn't announce one, and no transfer attempt is used. Otherwise the tool reserves one of the plan's transfer attempts, then answers at once so GPT-Live can announce the transfer. The worker sends the REFER after the announcement has played, unless the call started ending in the meantime. From the moment the REFER goes out, the worker counts the call as transferred, so a `session.closed` that arrives before OpenAI answers the REFER still records the transfer. The call record's transfer state shows how far the transfer got:

- `referred`: OpenAI accepted the REFER. Nobody has answered yet.
- `completed`: the sideband reported `transport.answered`, so the destination picked up.
- `failed`: OpenAI refused the REFER, the sideband reported `transport.failed`, or the session was still open 70 seconds after `referred`. The worker tells GPT-Live, which offers to take a message, and the operator gets a transfer alert. The agent can then try another transfer.

OpenAI documents `transport.answered` and `transport.failed` for outbound SIP legs. The worker treats the leg the carrier dials for a REFER as one. An accepted REFER ends OpenAI's leg, so `session.closed` follows. With Twilio it doesn't follow soon: OpenAI doesn't hang up when Twilio's NOTIFY reports the transfer, so Twilio hangs up OpenAI's leg itself 32 seconds after the destination answers, and the destination may ring first. On a Twilio test call on 2026-10-12, the session closed about 35 seconds after the REFER. Twilio sent no `transport.answered`. If the session closes without either event, the transfer stays at `referred`. If neither the close nor an event arrives within 70 seconds, the caller is still talking to GPT-Live, and the worker records the transfer as `failed`. A 30-second limit recorded every Twilio transfer as `failed`.

The worker ends phone calls with OpenAI's SIP hangup and browser calls with `session.close`. Either way it keeps the sideband open until `session.closed` brings the final usage, for up to 15 seconds. If the connection drops first, it records the latest `session.usage.updated` seconds, or its own measurement when that's larger, and logs `usageConfirmed: false` on `live.closed`.

If the sideband connection fails before the session has sent anything, for example when OpenAI answers it with a 504, the worker reconnects up to 3 times, after about 250 ms, 500 ms and 1 second. Once the session has sent an event, a dropped sideband ends the call, because a new connection replays the last 3 seconds of events and could answer a request twice.

Replayed events keep their original `event_id`, as OpenAI's [server-side controls guide](https://developers.openai.com/api/docs/guides/voice-server-controls?api=live) describes. The worker keeps the IDs of the events it handled for each of the last 128 sessions it attached to, up to 1,024 per session. When it attaches to a session again, for example for a retried webhook delivery after its first sideband closed, it skips a replayed event with a known ID, so a request, a keypad press or transcript words aren't handled twice. Reflected audio has no `event_id` and always goes through. A recovery after a crash attaches only once the dead worker's lock has expired, at least 20 seconds after the crash, so its 3-second replay holds only events the dead worker never received.

The replay window also limits how late the worker can attach. The admin gives a cold worker 10 seconds, but an attach more than 3 seconds after a phone call's session started misses `session.started` and the caller's first words. The delegation event carries no request text, so the worker can't recover them. It flags the attach as late when `session.started` never arrives, or when its first event sits more than 3.5 seconds into the session. Each delegated request then tells the agent that the conversation is missing its start, so the agent asks the caller for missing details instead of guessing. `live.closed` logs `lateAttach` and `firstEventMs`, the session time of the first event the worker received.

If the worker can't attach, the admin ends the session and records the call as `setup_failed`, so nothing talks or bills without the worker. A browser session that never started still costs OpenAI's 15-second setup charge, so the admin records those 15 seconds. The admin has no sideband, so it asks the worker to close browser sessions at `/internal/live/end`.

A worker that is shutting down answers the attach with HTTP 503 and closes the connection, so the admin's retry doesn't reach it again over a kept-alive connection. The admin waits 250 ms and retries, then waits 750 ms and retries once more, all within the same 10-second timeout. That gives the deploy's new instance a chance to take the call.

Only one worker answers each session. The worker takes a lock in Redis, `live-attach:<session id>`, when it attaches and renews it every 10 seconds while the call runs. The lock expires 30 seconds after the last renewal. If Redis loses the lock while its worker is alive, for example after a Redis restart, the worker takes it back at its next renewal.

Each renewal checks that the worker still holds the lock. A worker that couldn't reach Redis for longer than 30 seconds can find that a recovery job gave the call to another worker. It then detaches: it closes its sideband without hanging up, leaves the call record and the transcript to the new owner, and logs `live.detached`. When a call ends, the worker keeps the lock until it has finalized the call record, so a recovery job can't take the ending call and finish it with estimated seconds. It then deletes the lock only if it still holds it, so it never frees a lock another worker took over.

## Deploy the worker during calls

When the worker gets SIGTERM or SIGINT, it drains instead of hanging up:

1. `/health/ready` and new attaches return HTTP 503. The admin retries a refused attach, which gives the new deployment a chance to take the call.
2. The worker stops taking background jobs. Calls in progress go on until they end, up to the drain timeout.
3. At the drain timeout, GPT-Live tells each remaining caller that the service is restarting, apologizes and asks them to call back. The worker hangs up once that goodbye has played. The call record gets the disposition `service_restart`, and billing counts the call like any other. An attach that was still taking its lock at the timeout becomes active after it, and gets the same goodbye. The recovery job takes no calls while the worker drains.
4. The worker waits until every call record is finalized, then closes its database pools and exits.

LobbyStack's own worker runs on Dokploy, which runs it as a Docker Swarm service. Swarm starts the new worker before it sends SIGTERM to the old one, and sends SIGKILL when the service's stop grace period runs out. Production sets that period to 31 minutes and `LIVE_DRAIN_TIMEOUT_MS=1825000`, so a 30-minute call can finish on its own. Staging uses 2 minutes and `85000`. Change both together, and enter the grace period in nanoseconds. See [Deploy LobbyStack on Dokploy](../deployment/dokploy.md).

On Railway, such as a deployment from the self-hosting template, Railway sends SIGKILL `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` after SIGTERM. The default is 0, so every deploy cuts calls off. Add `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` to the worker as a service variable set to `1860` (31 minutes). Add it as a variable rather than only in the service settings: the worker reads it and drains for that long minus 35 seconds, which leaves time for the goodbyes and finalization. The new deployment takes new calls while the old one drains.

On other platforms, set `LIVE_DRAIN_TIMEOUT_MS` to the drain timeout. With neither variable set, the worker wraps up calls as soon as it gets the signal. The worker image starts Node directly, so Node receives the signal. A wrapper such as `npm start` would swallow it.

## Recover calls after a worker crash

If the worker process dies mid-call, nobody answers the call's delegations, and its call record stays open with its minutes reserved. One scheduled job, `live.recoverOrphans`, runs every minute on the critical queue and covers every business. Each run takes those calls over:

1. It lists the open GPT-Live calls, phone and browser, that started between 60 seconds and 2 hours ago. It first finds the businesses with such a call, then reads each one's calls under that business's own access rules, one business at a time. If it can't read a business's calls, it logs the error and moves on to the next business.
2. It leaves alone a call that saved a transcript turn in the last 45 seconds, because a worker is still running it.
3. For each other call, it tries to take the attach lock. A missing lock means the call has no worker. When another worker holds the lock, the job leaves the call alone, and two workers running the job at once can't both take it.
4. A dead worker stops topping up its calls, so a phone call that has run past its reservation asks for one more top-up first. The job hangs up a call still past its reserved length and finishes its record. It stops waiting for the hangup after 5 seconds, so a slow OpenAI can't hold up the job or a drain.
5. It attaches to any other call from this worker, with a request rebuilt from the call record: the channel, the agent, the conversation, the caller's number, intake-only mode for prospect demos, and what's left of the reserved length. New transcript turns follow the ones already saved, and the worker doesn't send the greeting again. It tops up a phone call's reservation as the first worker did.

Every attach, a recovery included, runs as the call's agent. If the operator archived that agent after the call started, the worker reads the agent's row once and finishes the call as it, because GPT-Live keeps the session's voice and instructions until the call ends. A call with no agent, from before calls recorded one, runs as the default agent.

No call runs longer than 30 minutes, so an open record older than 2 hours belongs to no running call. The job leaves those for an operator to close, which keeps old records out of the current period's usage and Polar sync. `scripts/operations/voice-recovery.ts` closes old browser calls. It doesn't cover phone calls.

A live session sends events as soon as a sideband connects: the sideband replays the last 3 seconds, and output audio flows even through silence. If 5 seconds pass after the connection opens with nothing but errors, the worker treats the session as gone. It hangs up, which does nothing to an ended session, and stops waiting for the hangup after 5 seconds. Once the hangup goes through, the worker finishes the call as `connection_lost`. The billed length runs from the call's start to its latest saved sign of activity, its last transcript turn or its media start, and stops at the reserved length.

The wait for the first event starts when the connection opens, so a slow connection doesn't count as silence. If the sideband can't connect at all, or the hangup fails, the worker leaves the session running. It releases the lock, logs `live.recovery_deferred`, and the next run tries again. Once the call passes its reserved length, step 4 hangs it up and finishes it, which ends the retries.

A session that answers carries on with the new worker. Delegations made between the crash and the re-attach went unanswered. The transcript also misses what the caller and GPT-Live said in that gap, apart from the 3 seconds the sideband replays, so the agent works from a conversation without its start, as after a late attach. When the call ends, OpenAI's usage in `session.closed` covers the whole session and decides the billed seconds. Without it, the worker measures from the call's original start.

The worker logs `live.recovered` when a session answers, with `gapMs`, the time since the call's last sign of activity. It logs `live.orphan_finished` when it finishes a call itself, with `reason` (`session_gone` or `past_reservation`) and `measuredSeconds`. The job does nothing when `LIVE_PROTOTYPE_ENABLED` isn't `true` or Redis is down, because without Redis it can't tell a dead worker from a live one.

## Recordings

Sessions run with `store: true` (see `packages/agent-core/src/live/session.ts`), so OpenAI keeps each call's recording and the worker can download it. The database write that finishes a call also queues a `call.saveRecording` outbox job. The job downloads the stereo WAV from OpenAI and saves it in LobbyStack storage, where it follows the plan's retention. As an outbox job, the copy survives a worker restart.

OpenAI finishes the recording after the session closes and answers 404 or 409 until it's ready. The job first runs 5 seconds after the call ends. After each 404 or 409 it queues another attempt with twice the delay: 10, 20, 40, 80 and 160 seconds, about 5 minutes over 6 attempts. Any other error from OpenAI ends the copy. A storage or database error fails the job, and the queue retries it.

The calls list shows "Recording pending" while a call runs and for 10 minutes after it ends. After that, a call without a copy shows "No recording", as it does after a failed setup or under Zero Data Retention.

OpenAI's copy follows OpenAI's rules, not the plan's retention. Its [GPT-Live data controls](https://developers.openai.com/api/docs/guides/your-data) say:

- OpenAI keeps a stored session's recording for 30 days: "Stored sessions and their index expire after 30 days."
- We can't delete it sooner: "The API does not provide a public stored-session deletion endpoint."
- Abuse monitoring logs for `/v1/live/sessions` have their own 30-day retention.
- With Zero Data Retention, OpenAI treats `store` as `false`, so no recording exists to copy.

The [Live conversations guide](https://developers.openai.com/api/docs/guides/live-conversations) adds that storage must be enabled for the OpenAI project and needs a data policy that permits persistence.

After a recording's retention runs out, OpenAI keeps its copy until its 30 days are up. Tell businesses that OpenAI keeps each call's recording for 30 days and that we can't delete it sooner. OpenAI doesn't say whether the 30 days start when the session starts or when it ends.

## Interruptions and background noise

OpenAI handles turn-taking. GPT-Live listens while it speaks, stops when the caller talks over it, and decides when the caller has finished. The session has no turn-detection or noise-reduction settings to tune. You can only shape this behavior through the live instructions in `packages/agent-core/src/instructions.ts`.

In the browser, the microphone runs with echo cancellation, noise suppression, and automatic gain control turned on. Phone audio arrives at OpenAI as the carrier sends it.

## Configure the runtime

The admin and worker read these variables:

| Variable | Service | Purpose |
| --- | --- | --- |
| `LIVE_PROTOTYPE_ENABLED` | admin, worker | Set to `true` to accept GPT-Live calls. Browser calls fail without it. |
| `OPENAI_API_KEY` | admin, worker | Creates, accepts, and ends sessions, and downloads recordings. |
| `OPENAI_WEBHOOK_SECRET` | admin | Verifies OpenAI's incoming-call webhook. Phone path only. |
| `INTERNAL_SERVICE_TOKEN` | admin, worker | Authenticates the admin's attach request to the worker. |
| `WORKER_INTERNAL_URL` | admin | Private URL of the worker's HTTP port, for example `http://worker:3002`. |
| `TELEPHONY_NUMBERS` | admin, worker | The carrier that sells numbers in each country, such as `US:telnyx,*:twilio`. Defaults to `*:twilio`. Zadarma sells only in Serbia, and only with `RS:zadarma`. See [Choose carriers](#choose-carriers). |
| `TELEPHONY_VERIFY`, `TELEPHONY_LOOKUP` | admin | The carrier for the onboarding phone code and the line type check. Each defaults to `twilio`. When both carriers are configured, the other one checks a line the first can't place, since a free trial takes only a line a carrier calls a mobile. Twilio is asked when Telnyx answers "fixed line or mobile", fails, or calls a +1 number a fixed line, which Telnyx reads from the number's original block. Telnyx is asked when Twilio has no line type. |
| `TELEPHONY_ALERT_SMS`, `TELEPHONY_ALERT_SMS_FROM` | admin, worker | The carrier and number of the shared sender. The number falls back to `TWILIO_ALERT_SMS_FROM`, and the carrier defaults to `twilio`. |
| `TWILIO_SIP_TRUNK_SID` | worker | Adds new phone numbers to the SIP trunk. The worker refuses to provision a number without it. |
| `TWILIO_GB_BUNDLE_SID` | worker | The approved Twilio regulatory bundle for UK mobile numbers. The worker won't buy a UK number without it. |
| `TWILIO_AU_BUNDLE_SID` | worker | The approved Twilio regulatory bundle for Australian mobile numbers. The worker won't buy an Australian number without it. |
| `TWILIO_AU_ADDRESS_SID` | worker | The address in the Australian bundle. Twilio needs an address on every Australian mobile number. |
| `TWILIO_NZ_BUNDLE_SID`, `TWILIO_NZ_ADDRESS_SID` | admin, worker | The approved Twilio regulatory bundle for New Zealand local numbers, and the address in it. |
| `TWILIO_VERIFY_SERVICE_SID` | admin | The Twilio Verify service that texts the onboarding phone code. Onboarding can't verify a phone without it. |
| `TELNYX_API_KEY` | admin, worker | The Telnyx API key. Without it, the deployment has no Telnyx carrier. |
| `TELNYX_PUBLIC_KEY` | admin | The account's Ed25519 public key, from **Account settings > Keys & Credentials > Public Key**, which checks every Telnyx webhook. |
| `OPENAI_PROJECT_ID` | admin, worker | The OpenAI project ID (`proj_…`). Each Telnyx number translates to it, and the worker won't buy a Telnyx number without it. On Twilio, the staff-first webhooks build the `<Sip>` address from it. Without it, the admin app refuses to turn the setting on and the worker won't route a number to the webhooks. |
| `TELNYX_OUTBOUND_VOICE_PROFILE_ID` | worker | The outbound voice profile each number's connection gets, which transfers dial through. |
| `TELNYX_SIP_CONNECTION_ID` | worker | Optional. A shared FQDN connection numbers used before each got their own. The worker moves a number off it the next time it routes the number, and still prices calls on it. |
| `TELNYX_TEXML_APPLICATION_ID` | worker | The TeXML application a Telnyx number moves to in fallback mode. |
| `TELNYX_TEXML_WEBHOOK_SECRET` | admin | A secret the TeXML application's voice URL carries as `?key=`, in case Telnyx sends that request unsigned. |
| `TELNYX_MESSAGING_PROFILE_ID` | worker | The messaging profile new Telnyx numbers join, so they can text. |
| `TELNYX_VERIFY_PROFILE_ID` | admin | The Telnyx Verify profile for the onboarding phone code, when `TELEPHONY_VERIFY` is `telnyx`. |
| `ZADARMA_API_KEY`, `ZADARMA_API_SECRET` | admin, worker | The Zadarma API keys, from **my.zadarma.com/api**. Without them, the deployment has no Zadarma carrier. See [Use Zadarma](#use-zadarma). |
| `ZADARMA_DOCUMENTS_GROUP_ID` | admin, worker | The id of the documents group in the Zadarma account that a number order goes under. Without it, a search skips Zadarma. |
| `ZADARMA_SIP_HOST` | admin, worker | The host, and port when it isn't 5060, of the SIP server in `docker/asterisk` that Zadarma sends each number's calls to. |
| `NUMBER_ORDERS_PER_DAY` | admin | How many new numbers the carrier can be asked for by city in a day, across every business. A held number given out again doesn't count. A claim that failed still does, because the carrier charged for the order. Defaults to 10. An order past it is refused. |
| `ZADARMA_NUMBER_PURPOSE` | worker | Optional. The purpose each Zadarma order states. Defaults to answering business calls with an AI voice receptionist. |
| `TELNYX_GB_REQUIREMENT_GROUP_ID`, `TELNYX_AU_REQUIREMENT_GROUP_ID`, `TELNYX_NZ_REQUIREMENT_GROUP_ID`, `TELNYX_RS_REQUIREMENT_GROUP_ID` | admin, worker | The approved Telnyx requirement group a number order in that country goes under, when `TELEPHONY_NUMBERS` sends the country to Telnyx. |

The admin also reads the bundle variables: it offers numbers only in the countries whose bundle is set. Set `TWILIO_GB_BUNDLE_SID`, `TWILIO_AU_BUNDLE_SID` and `TWILIO_AU_ADDRESS_SID` on the admin too.
| `WEB_CALL_MAX_DURATION_MS` | admin | Optional browser call length, in milliseconds. Defaults to 10 minutes, up to 30. |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | worker | Railway's time between SIGTERM and SIGKILL. Set it to `1860` so calls can finish during a deploy. See [Deploy the worker during calls](#deploy-the-worker-during-calls). |
| `LIVE_DRAIN_TIMEOUT_MS` | worker | How long a shutdown lets calls finish on their own before it ends them with a goodbye. Set it on Dokploy and any platform other than Railway. Overrides the timeout derived from `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`. |
| `WEB_CALL_PUBLIC_BUSINESS_SLUG`, `WEB_CALL_ALLOWED_ORIGINS` | admin | The business the landing demo calls, and the sites allowed to start it. |
| `AI_CHAT_MODEL`, `AI_CHAT_REASONING_EFFORT` | admin, worker | The agent's model and, on OpenAI, its reasoning effort. Leave both blank for `gpt-6-luna` on `high`. |
| `AI_DELEGATION_MODEL`, `AI_DELEGATION_REASONING_EFFORT`, `AI_DELEGATION_SERVICE_TIER` | worker | The model, reasoning effort and OpenAI processing tier for answering GPT-Live's delegated requests during a call. Leave them blank to use the agent's model on `low` reasoning and the `priority` tier. |
| `AI_SUMMARY_MODEL`, `AI_SUMMARY_REASONING_EFFORT` | worker | The model and reasoning effort for the one-line summary written after each call. Leave both blank to use the agent's model on `low`. |

The worker listens on its health port for `/internal/live/attach`. Keep that port on the private network.

## Set up the phone path

The phone path needs an OpenAI project with SIP enabled and a Twilio or Telnyx account. This section connects Twilio; for Telnyx, see [Use Telnyx](#use-telnyx). To connect Twilio:

1. In the OpenAI dashboard, add a webhook for `live.transport.incoming` that points to `https://your_app_domain/api/webhooks/openai/live`, and set its secret as `OPENAI_WEBHOOK_SECRET` on the admin.
2. In Twilio, create an Elastic SIP trunk with the origination URI `sip:your_openai_project_id@sip.api.openai.com;transport=tls`, and set its transfer mode to allow transfers to any number. Under **Origination**, set the disaster recovery URL to `https://your_app_domain/api/webhooks/twilio/voice` with `POST`. Without it, a business out of minutes leaves its callers with an error instead of forwarding them. `scripts/production-smoke.ts` checks this URL.
3. Set `TWILIO_SIP_TRUNK_SID` on the worker. New numbers join the trunk when you provision them, and provisioning fails without it.
4. Move each existing number onto the trunk with `scripts/operations/move-number-to-gpt-live.ts`.

The script only prints what it would change until you pass `--apply`:

```sh
pnpm exec tsx scripts/operations/move-number-to-gpt-live.ts \
  --business-id your_business_id --number +15815550123 --apply
```

Keep every number on the trunk, unless its business turned on [staff answers first](#ring-a-staff-phone-first). A number off the trunk has no other way to reach GPT-Live.

To take calls and texts on a local stack while a deployment keeps its numbers, see [Run and debug LobbyStack on your desktop](./local-debugging.md).

### Sell numbers in the UK, Australia and New Zealand

Puerto Rico needs no bundle, like the US and Canada. Its local numbers take calls and texts, and the shared toll-free sender can text Puerto Rican numbers. Twilio voice dialing permissions and Messaging geo permissions must both allow Puerto Rico.

Twilio sells numbers in these countries only under a regulatory bundle it has approved. Create one bundle per country with LobbyStack as the business, and the worker buys every number in that country under it. UK and Australian businesses get mobile numbers, because local numbers there need a local address. New Zealand businesses get local numbers, which take calls but not texts.

The shared sender is toll-free and can text only +1 numbers. A hosted business with its own SMS number outside +1, such as a UK or Australian mobile, texts from that number instead, so its callers and team get texts (`resolveSmsSender` in `packages/domain/src/server/smsSender.ts`). A New Zealand business has no SMS number, so its New Zealand callers and team get no texts. Messaging geo permissions in Twilio must allow the UK, Australia and New Zealand.

LobbyStack submitted these bundles on 2026-10-28:

| Country | Bundle | Address |
| --- | --- | --- |
| United Kingdom, mobile | `BU74328517f3a6170e1a0ac4a5cecb047d` | `AD9faf799d6caddd21d27040c33613a4a4` |
| New Zealand, local | `BU69eeaed691e5186b22e2f50ba78f2076` | `AD9faf799d6caddd21d27040c33613a4a4` |
| Australia, mobile | `BU7b949cb26f8e59f3737347cf2e5bc03a` | `AD9faf799d6caddd21d27040c33613a4a4` |

The UK bundle uses the registered office address only. The New Zealand bundle uses the Form 2 filing, which shows the company's name and address. The Australian bundle uses a printout of the Corporations Canada profile, because Australia also needs the corporation number, 1787776-5, and only the profile shows it. Once Twilio approves a bundle, set its SID on the admin and the worker. For Australia and New Zealand, also set the address SID.

To set up a country:

1. In the Twilio Console, open **Phone Numbers > Regulatory Compliance > Bundles**. Create a business bundle for mobile numbers in that country.
2. Fill in what that country asks for:
   - United Kingdom: set **Business Classification** to `INDEPENDENT_SOFTWARE_VENDOR`, and answer `YES` when Twilio asks whether you assign numbers to end customers. The address can be anywhere except a PO box. The representative's phone must be a mobile number they answer, and their email must use the company's domain.
   - Australia: upload a commercial registry extract that shows the company's name, address and registration number.
   - New Zealand: upload a registry extract with the company's name, and a document that proves its address, such as a recent utility bill or tax notice.
3. Submit the bundle and wait for Twilio to approve it.
4. On the admin and the worker, set the bundle's SID as `TWILIO_GB_BUNDLE_SID`, `TWILIO_AU_BUNDLE_SID` or `TWILIO_NZ_BUNDLE_SID`. For Australia and New Zealand, also set the SID of the bundle's address as `TWILIO_AU_ADDRESS_SID` or `TWILIO_NZ_ADDRESS_SID`.

Until you set a country's bundle, number claims there fail with an error that includes the missing variable's name.

### Let businesses register for their own numbers

In France, Germany, Mexico, Spain and Italy, the regulator wants the business that answers the number on the paperwork, so LobbyStack can't buy those numbers under a bundle of its own. The business sends what the carrier asks for from the dashboard instead, and the worker buys its number once the carrier approves. [International numbers](../specs/international-numbers.md) has the research and the flow.

1. Set `NUMBER_REGISTRATION_COUNTRIES` on the admin and the worker, such as `FR,DE,MX`. Open one country at a time.
2. Route Spain and Italy to Telnyx with `TELEPHONY_NUMBERS`, such as `ES:telnyx,IT:telnyx,*:twilio`, because Twilio sells no numbers there that take calls.
3. For Twilio, set `TWILIO_REGULATORY_EMAIL` on the admin to a mailbox someone reads. Twilio requires an email on every bundle and writes to it about the review.

The admin reads the carrier's requirements, cached for a day, and builds the form from them. On submission it creates the carrier's address, end user, documents and bundle, or Telnyx's address, documents and requirement group, and submits it in the same request. Files pass through memory to the carrier, and `number_registrations` keeps only the carrier's IDs and the outcome. Twilio reports status changes to `/api/webhooks/twilio/regulatory`, and the worker's `numberRegistration.sweep` reads every registration in review each half hour, because Telnyx sends no webhook for requirement groups. Once the carrier approves, `numberRegistration.purchase` picks a number in the area the business chose and buys it under the business's bundle and address, or its requirement group.

A paying business needs the extra numbers add-on before it sends its documents, and its number bills at the carrier's price through it, even as its first number. A business that doesn't pay can send its documents for the free trial when the number costs $7 a month or less, once it passes every free trial's checks: the phone step accepts a mobile from these countries, and the submission needs one verified in the number's country. `app.reserve_registered_number_claim` checks again when it reserves the number as the trial, which transfers calls only to that mobile, as every trial does. If the business used its trial before the carrier approves, the registration stays approved and buys the number once the business pays.

## Choose carriers

One deployment can buy numbers from Twilio, Telnyx and Zadarma at once and send each capability to one of them. Every setting defaults to Twilio, so a deployment that sets none works as it did before carriers were configurable.

Requests go to a carrier by these rules:

- **Operations on a number**: texts from it, its webhooks, routing it, releasing it, pricing its calls and its fallback all go to the carrier that owns it. `phone_numbers.carrier` records the owner, and `messages.carrier` and `calls.carrier` record the carrier each text and phone call used.
- **Number search and purchase**: `TELEPHONY_NUMBERS` picks the carrier by country, with `*` for the countries it doesn't list. The signed number offer names the carrier, so the worker buys from the carrier that showed the number. A carrier left blank stays Twilio, and Twilio sells no numbers in Serbia, so Serbia needs `RS:zadarma`.
- **Verify, Lookup and the shared sender**: `TELEPHONY_VERIFY`, `TELEPHONY_LOOKUP` and `TELEPHONY_ALERT_SMS` each name one carrier.

A malformed setting, such as an unknown carrier or a country listed twice, stops the worker at boot and fails the admin's first telephony request. Each carrier lives in `packages/providers/src/<carrier>/` behind the interfaces in `packages/providers/src/telephony/types.ts`, and `createTelephony` builds every carrier that has credentials. Adding a carrier means an adapter, its id in `CARRIER_IDS`, and its webhook routes under `/api/webhooks/<carrier>/`.

Countries outside the US, Canada and Puerto Rico appear in the number picker only when the carrier `TELEPHONY_NUMBERS` sends them to has their registration: a Twilio bundle, a Telnyx requirement group, or Zadarma's documents group.

A country neither carrier sells numbers in can use a number the business already has, from a local carrier or a reseller. The carrier sends its calls to a SIP server you run, and an operator attaches the number to the business by hand. [Answer calls on a number from another carrier](./external-numbers.md) explains it.

### Numbers released at the carrier

When someone releases a number in the Twilio Console or the Telnyx portal, its `phone_numbers` row stays `active` until the worker notices. The worker notices in two ways:

- **A job calls the carrier for the number**: a release or routing job that gets a 404 marks the number released with the reason `carrier_missing` (`markNumberMissingAtCarrier`).
- **The daily check**: `phoneNumber.reconcileCarrier` lists every number on each carrier account and compares the list with the active numbers in every business, by the carrier's ID only. It marks released the missing numbers that a free trial or an ended plan was giving up. A missing number that a plan pays for stays active, and the worker logs its row ID in `ops.carrier_reconciliation`.

The daily check buys, releases and changes nothing at the carrier, and it skips the shared sender. It marks a number for a carrier only after three checks pass:

- The same credentials reach a resource this deployment set up: the SIP trunk in `TWILIO_SIP_TRUNK_SID`, or the Telnyx TeXML application, outbound voice profile or messaging profile
- The list matches the total the carrier reports
- At least one of the deployment's numbers appears in the list

When a check fails, the daily check changes nothing for that carrier and records the reason in `ops.carrier_numbers_reconciled`.

The hourly `phoneNumber.reclaim` sweep also picks up a number a release left `reclaiming` for over an hour, such as when its worker stopped, and releases it again.

## Use Telnyx

A Telnyx number reaches GPT-Live through an FQDN connection of its own, texts through a messaging profile, and falls back to a TeXML application. Telnyx's [GPT-Live configuration guide](https://developers.telnyx.com/docs/voice/sip-trunking/gpt-live-configuration-guide) covers the connection. To set it up:

1. You don't create the SIP connection. The worker creates an FQDN connection for each Telnyx number when it buys or routes it, named `LobbyStack <number>` and tagged `lobbystack-number`: TLS, mandatory SRTP, Opus with PCMU and PCMA, and the FQDN `sip.api.openai.com` on port `5061`. With `TELNYX_OUTBOUND_VOICE_PROFILE_ID` set, the worker also switches the connection to IP authentication and attaches the profile, because Telnyx refuses a profile on a connection that expects credentials. Releasing the number deletes its connection.
2. Set your OpenAI project ID, with its `proj_` prefix, as `OPENAI_PROJECT_ID` on the worker. The worker sets it as each number's translated number, which puts the project in the SIP Request-URI.
3. Create an outbound voice profile and set its ID as `TELNYX_OUTBOUND_VOICE_PROFILE_ID` on the worker. Create a TeXML application whose voice URL is `https://your_app_domain/api/webhooks/telnyx/voice?key=your_texml_secret` with `POST`, and give it the same profile. Without one, its `<Dial>` fails and the caller is cut off after a second. Set its ID as `TELNYX_TEXML_APPLICATION_ID` on the worker and the secret as `TELNYX_TEXML_WEBHOOK_SECRET` on the admin.
4. Create a messaging profile whose webhook URL is `https://your_app_domain/api/webhooks/telnyx/sms`. Set its ID as `TELNYX_MESSAGING_PROFILE_ID` on the worker. Each text also carries its own status webhook, `/api/webhooks/telnyx/status`.
5. Set `TELNYX_API_KEY` on the admin and the worker, and the account's public key as `TELNYX_PUBLIC_KEY` on the admin.
6. Route countries to Telnyx with `TELEPHONY_NUMBERS`, such as `US:telnyx,*:twilio`, on the admin and the worker.

For Telnyx Verify, create a Verify profile, set it as `TELNYX_VERIFY_PROFILE_ID` on the admin, and set `TELEPHONY_VERIFY=telnyx`. To check line types with Telnyx Number Lookup, set `TELEPHONY_LOOKUP=telnyx`. To send the shared sender's texts through Telnyx, put that number on the messaging profile and set `TELEPHONY_ALERT_SMS=telnyx` and `TELEPHONY_ALERT_SMS_FROM`.

To sell UK, Australian, New Zealand or Serbian numbers through Telnyx, create a requirement group for the country and number type in the portal, wait for Telnyx to approve it, and set its ID as `TELNYX_GB_REQUIREMENT_GROUP_ID`, `TELNYX_AU_REQUIREMENT_GROUP_ID`, `TELNYX_NZ_REQUIREMENT_GROUP_ID` or `TELNYX_RS_REQUIREMENT_GROUP_ID` on the admin and the worker.

### What differs from Twilio

These parts of the Telnyx path haven't been tested against a live account, because Telnyx's docs leave them open:

- **Dialled number**: the translated number replaces the dialled number in the Request-URI, so the worker sets `translated_number_config` to `ignore_for_to_header`, which keeps it in `To`. On a call from another carrier on 2026-10-30, `routedBy` on `live.incoming` was `To`. If a call has no dialled number in its headers, the admin falls back to `X-Telnyx-Connection-id`, looked up in `phone_numbers.carrier_connection_id`. No real call has used that fallback. A call a Call Control application places to a Telnyx number doesn't test either path: it arrives with the project in `To`, and `X-Telnyx-Connection-id` names the application's connection, so run `pnpm voice:call` from another carrier.
- **Replies and shared sender**: a text in a conversation goes out from the business's own number through its carrier. Confirmations, reminders and alerts for a US or Canadian cloud business go out from the shared sender, so they stay on Twilio unless `TELEPHONY_ALERT_SMS` is `telnyx`.
- **Transfers**: on 2026-10-30, a REFER from OpenAI worked on a connection with an outbound voice profile, without asking Telnyx support to enable anything. A call from Twilio to a Canadian Telnyx number then transferred to a Canadian mobile, which answered. No time limit ends the transferred call, as [Time limits and counts the carrier sets](#time-limits-and-counts-the-carrier-sets) explains.
- **Calls between Telnyx numbers**: Telnyx puts the project in `To` and may send no `X-Telnyx-Connection-id`, so the admin refuses the call and Telnyx forwards it. Don't set a Telnyx number as a business's transfer number.
- **Refused calls**: Telnyx forwards a call the agent refuses to one fixed number per Telnyx number, as [Calls the agent can't take](#calls-the-agent-cant-take) describes, and its retry of the 503 means OpenAI sends the webhook twice.
- **Number orders**: Telnyx fills orders in the background, and a review of a requirement group can take days. The worker waits 30 seconds, then saves the order's ID on the claim (`onboarding_number_claim_events.provider_order_id`) and checks that order again every 10 minutes. After 5 days it fails the claim and releases the number if the order put it on the account.
- **Call cost**: the worker prices a call from Telnyx's SIP trunking detail records, matched by caller, connection and start time. It pages back through the account's newest records until they start before the call, up to 1,000 records. Telnyx's API spec doesn't define those records' fields, and doesn't say how long they take to appear.
- **Verify language**: a Telnyx Verify profile texts in its own language, whatever the user's interface language.
- **TeXML signatures**: Telnyx doesn't say whether it signs the TeXML voice URL request, so the route also takes `TELNYX_TEXML_WEBHOOK_SECRET` in the URL. The texting webhooks always check the signature.

Run `pnpm voice:call` against a staging Telnyx number before you send production countries to Telnyx.

## Use Zadarma

LobbyStack buys numbers from Zadarma in Serbia only. Twilio has none there, so a deployment opts in with `TELEPHONY_NUMBERS=RS:zadarma`. Serbia is in the number picker once Zadarma can sell there, and it is paid only, with no free trial. Zadarma can't send a call to OpenAI, so each Zadarma number points at the SIP server in `docker/asterisk`, which passes the call on. [Answer calls on a number from another carrier](./external-numbers.md) explains that server. To set it up:

1. Create API keys at **my.zadarma.com/api**. Set them as `ZADARMA_API_KEY` and `ZADARMA_API_SECRET` on the admin and the worker.
2. In the Zadarma account, create a documents group with the company's registration papers and address, which the country's regulator asks for.
3. Run `scripts/operations/zadarma-check.ts` (`pnpm exec tsx --tsconfig scripts/tsconfig.json scripts/operations/zadarma-check.ts`). It orders and changes nothing. It signs real requests, lists your documents groups with their ids, says whether each group is verified for the country's landline destinations, and prints what's left to set. Set the id of the group to use as `ZADARMA_DOCUMENTS_GROUP_ID` on the admin and the worker.
4. Run the SIP server. Set its address as `ZADARMA_SIP_HOST` on the admin and the worker, and put Zadarma's addresses in the server's `CARRIER_IPS`.
5. Set `TELEPHONY_NUMBERS=RS:zadarma` on the admin and the worker, keeping any other entries you have, such as `RS:zadarma,US:telnyx`.
6. Keep the account's balance above what a number costs, because an order charges it, and turn on automatic top-up in the account so a customer's order doesn't fail for an empty balance.

From then on nothing is set by hand for a number. A customer in Serbia picks one in the number step, the worker orders it under the documents group, and when Zadarma activates it the worker routes it to the SIP server and gives it to the business. A number the account already holds in that city, with no business on it, goes out first and nothing is ordered. The SIP server needs nothing per number, since it answers any number Zadarma sends it.

While Zadarma checks an order, the owner goes on with setup and is told the number is on order and that we'll email them. The agent's phone page says the same until it arrives. When the worker gives the number to the business, `announceNumberReadyInTransaction` in `packages/domain` posts a `number_ready` bell item and emails each owner and admin the `number_ready` template. A number given out at once, such as a held one, sends neither.

A Zadarma number differs from the other carriers' numbers in these ways:

- **Orders take days.** Zadarma activates a number only after it checks the documents, and its order page says that takes 1 to 20 business days. The worker checks the order every 10 minutes and waits up to 30 days, where other carriers get 5.
- **Voice only.** None of its numbers text, and Zadarma has no Verify, Lookup or shared sender.
- **An order costs real money up front.** Zadarma charges the connection fee and the first month when the number is ordered, about €17.50 on its order page in Serbia, and doesn't refund it. So Serbian numbers have no free trial: a business needs a paid plan before it can order one.
- **No cancel.** Releasing a number turns off its auto-renewal, so it keeps billing until the period it paid for ends.
- **No refused-call forwarding.** Zadarma can't forward a call the agent refuses and has no webhook to ask. The admin refuses such a call, and the SIP server answers Zadarma with busy or congestion. Nothing reaches the owner.
- **No staff answers first, and no call cost lookup.**
- **Two incoming channels** on a landline number, so two calls at once. A third caller gets nothing, and LobbyStack never sees the call. More channels cost extra, up to 15, in the Zadarma account.
- **A search looks through 8 destinations at most**, so it stays under Zadarma's limit of 100 API requests a minute.
- **Prices in US dollars.** The monthly price lookup, which partner numbers use, refuses an account in another currency.

These parts haven't been tested against a live Zadarma account: ordering and activation, the number format `set_sip_id` accepts (the digits with no plus), and whether it takes an address with a port. The request signature matches Zadarma's own clients. Run `pnpm voice:call` against a staging number before you route a country to Zadarma.

