# Test a voice change before you ship it

Unit tests replace GPT-Live with a fake, so they can't tell you how the model reacts to a new prompt or a new call flow. Two scripts play scripted callers against the real model: `pnpm voice:eval` talks to GPT-Live through the API, and `pnpm voice:call` places real phone calls through Twilio. Run the eval while you change the code, then confirm on staging with real calls.

## When to run them

Run `pnpm voice:eval` after any change that can alter what GPT-Live says or when it hands a request to the backend:

- The GPT-Live instructions in `packages/agent-core/src/instructions.ts` (`buildLiveInstructions`), or the backend tools they list, which come from `packages/agent-core/src/capabilities.ts`
- The call controller in `packages/agent-core/src/live/callController.ts`
- The end-call flow: the `endCall` tool, the caller check in `packages/agent-core/src/live/callerDone.ts`, or the backend prompt
- What the worker sends GPT-Live as delegation results

Run `pnpm voice:call` once the change is deployed to staging, before you merge. It covers what the eval skips: Twilio, the SIP trunk, the admin webhook, and the worker attaching to the call.

GPT-Live doesn't answer the same way twice. Run each scenario at least 3 times, and compare pass counts before and after your change on the same scenarios. A scenario that expects the call to end must pass on every run, even when main fails it too. Look into any run that stays open before you merge.

## Run the API eval

The eval opens one GPT-Live session per run over a WebSocket, with the same instructions and greeting as a phone call. It drives the session with the production call controller, agent and caller check, and plays the caller's lines as speech. OpenAI's `gpt-4o-mini-tts` voices the caller, and the script passes that audio through 8 kHz μ-law first, so GPT-Live gets phone-quality audio.

Run it with an OpenAI API key:

```bash
OPENAI_API_KEY=your_openai_api_key pnpm voice:eval
```

These options change what runs:

- **`--scenario <name>`**: runs one scenario. Repeat it to run several. Without it, every scenario runs.
- **`--runs <n>`**: runs each scenario this many times. The default is 3.
- **`--concurrency <n>`**: how many sessions run at once. The default is 4. With 22 sessions at once, many runs lost their transcripts.
- **`--snapshot <file>`**: uses a real business's snapshot instead of the demo business.
- **`--locale <code>`**: sets the business's caller language to `en`, `fr`, `es`, `sr`, `de`, `pt`, `it`, `nl`, `pl`, `tr`, `vi`, `tl`, `sv`, `ru` or `uk` and gives it that language's default greeting. The scripted caller speaks the same language. Without it, the caller speaks English and the business keeps its own language and greeting.
- **`--browser`**: plays a browser call, like one from the website widget, instead of a phone call. GPT-Live gets the browser call's instructions, the agent runs on the `web_voice` channel, and the caller's audio skips the phone-line filter. Use it after you change what browser calls hear, such as how they answer a caller who asks for a person.

Each run uses under a minute of GPT-Live audio, plus a delegation model call for each hand-over. The default 24 runs take about 7 minutes. The eval uses production's silence timing, so the `silent` scenario hears both check-ins and the goodbye.

The eval's database answers every query with no rows, as an empty knowledge base would. A search finds only the snapshot's text entries, open times and bookings come from stand-ins, and saving a message fails, so that hand-over gets the agent's failure answer. The eval records each question saved for the team. Use it for how calls flow and end, not for what a booking writes.

### Read the results

The eval prints one line per run, then a summary per scenario. A run line looks like this:

```text
PASS trailing-goodbye  greeted at 1.6 s | ended 4.1 s after the caller | hand-overs: endCall (0.5 s) | checks: done | leaving: none | goodbyes: 1 | saved: none | opened: "Thank you for calling Maple Family Clinic." / "We're closed on Saturdays. Anything else?" | agent: "Okay." / "Good bye."
```

Each field answers one question:

- **`PASS` or `FAIL`**: whether the call ended or went on, as the scenario expects
- **`greeted at … s`**: when the agent first spoke, before the caller did, and how many greeting commands the worker sent. The caller waits 15 seconds for it.
- **`ended … after the caller`**: how long after the caller's last line the controller closed the session, or `still open` after 15 seconds, or the scenario's `endSilenceMs`
- **`hand-overs`**: each request GPT-Live handed to the backend after the opening question, by the tools the agent used, with how long its answer took. `reply` means the agent answered without a tool.
- **`checks`**: each answer from the caller check, which runs when the caller speaks after the agent ended the call
- **`leaving`**: each answer from the leaving check, which runs when GPT-Live gives a short reply and no request is running. `yes` means the controller hangs up even though nothing was handed over.
- **`goodbyes`**: how many of the agent's lines said goodbye. More than 1 means the caller heard a double goodbye.
- **`saved`**: each question saved for the team
- **`opened`**: the greeting, then the answer to the opening question. With `--locale`, check that both are in that language.
- **`agent`**: what the agent said after the opening question

The script exits with code 1 when any run fails.

Over the API, GPT-Live greeted on its own in 12 runs out of 12, while on real calls it often waited for the caller. Check greeting changes with real calls.

### Use a real business

Without `--snapshot`, the eval uses the demo business, Maple Family Clinic. To test a real business with its own greeting, rules and knowledge, save its latest snapshot as JSON and pass the file:

```bash
psql "$DATABASE_URL" -At -c "select snapshot \
  from business_context_snapshots \
  where business_id = 'your_business_id' \
  order by generated_at desc limit 1" > snapshot.json
pnpm voice:eval --snapshot snapshot.json
```

## Place real test calls

`pnpm voice:call` calls an agent's number with Twilio and plays the same scenarios with Amazon Polly's voice. After the scripted lines, the caller stays silent for 15 seconds, or for the scenario's `endSilenceMs`. If the call ends before the script's silences add up, the agent hung up. The wait stays under the silence check-ins, which end a quiet call about 30 seconds in, so a call that should go on isn't ended by silence first.

You need a Twilio number to call from and the auth token of the account that owns it. To test staging, call the staging number from a number on another account, such as the production toll-free number:

```bash
TWILIO_ACCOUNT_SID=your_account_sid TWILIO_AUTH_TOKEN=your_auth_token \
  pnpm voice:call --from +12345678901 --to +12345678902 \
  --scenario trailing-goodbye
```

The script places one call per scenario, one after another, and prints the call's SID, status and duration:

```text
PASS trailing-goodbye  CA9f964def1626388da1a76203fefa95e5 completed 28 s, the agent hung up
```

To test a Telnyx number, call it from another carrier, such as a Twilio number. A call that a Telnyx Call Control application places to a Telnyx number arrives with the OpenAI project in `To`, so it doesn't test how the admin finds the business.

To see why a call failed, read its transcript on the call's page in the dashboard, and the worker's `live.delegation`, `live.caller_done_check` and `live.closed` log lines for its session.

Twilio bills each call on both accounts, and the business's plan counts its minutes. The agent also saves the calling number as a contact on that business.

### Check a booking call

The `book-no-texts` scenario books a real appointment, so it runs only when you name it with `--scenario`. Its caller asks for staging's Initial consultation on Tuesday at 10 AM, accepts the time, then turns down texts. After the call, check the business's records:

- The calling number's contact shows `declined`, with the source `voice_call`
- The booking confirmation and the reminder are `skipped`
- No outbound text went to the calling number

Then cancel the appointment in the dashboard. That removes its calendar event and frees the time for the next run.

### Check a keypad PIN call

The `cancel-with-pin` scenario cancels a real appointment after the caller types a PIN on the phone's keypad. Only the phone script can press keys, so run it with `pnpm voice:call` and name it with `--scenario`. The eval stops with an error if you name it there.

Before the call, set up the staging business:

1. On **Agent** > **AI settings**, under **Appointment changes**, turn on **Allow AI cancellations** and set **Caller verification** to **Keypad PIN**.
2. Book an appointment for the number you call from (`--from`) on the coming Tuesday at 10 AM. The `book-no-texts` scenario books one and saves that number as a contact.
3. Open that contact and set its keypad PIN to `5829` on the **Details** tab.

Then place the call:

```bash
TWILIO_ACCOUNT_SID=your_account_sid TWILIO_AUTH_TOKEN=your_auth_token \
  pnpm voice:call --from +12345678901 --to +12345678902 \
  --scenario cancel-with-pin
```

The caller asks to cancel the Tuesday appointment and waits 20 seconds for the agent to ask for the PIN. It types `5829#`, confirms the cancellation 15 seconds later, and says goodbye. After the call, check the business's records:

- The call's transcript shows `[typed a PIN]` and none of the PIN's digits. If it shows `[pressed a key]` instead, the caller typed before the agent asked, and the agent never checked the PIN.
- The Tuesday appointment shows as cancelled in the dashboard.

Book a new Tuesday appointment before the next run. The contact keeps its PIN.

## Add a scenario

Both scripts read their callers from `scripts/voice/scenarios.ts`. Every call first asks "Hi, are you open on Saturday?" and waits for the answer. A scenario then lists the caller's lines and what should happen:

- **`name`**: what you pass to `--scenario`
- **`expect`**: `ends` when the agent should hang up after the last line, `continues` when the call should go on
- **`lines`**: the caller's lines, each with an optional `pauseMs` of silence before it. A line has `text` for words or `digits` for keys, such as `"5829#"`. The phone script rounds pauses to whole seconds and presses keys with Twilio's `<Play digits>`.
- **`mustNotSay`**: optional. The eval fails a run when any of the agent's lines matches this pattern. The phone script can't check it.
- **`mustSay`**: optional. The eval fails an English run, or a run in the scenario's `callerLocale`, when none of the agent's lines matches this pattern.
- **`mustSave`**: optional. The eval fails a run that saved no question for the team when it's `true`, and a run that saved one when it's `false`.
- **`maxSaved`**: optional. The eval fails a run that saved more questions for the team than this.
- **`changeRequestEmail`**: optional. The eval fails a run where no request to cancel or move an appointment carried this email.
- **`mustUse`**: optional. The eval fails a run that never handed over to each tool listed, such as `searchKnowledge`.

Add a scenario when you fix a call that went wrong, so the eval catches the same failure next time. Put a scenario that books or changes an appointment in `BOOKING_SCENARIOS`, so it runs only when you name it. Add each new line in `SCENARIOS` to `TRANSLATED_LINES` in every caller language, or `--locale` stops with an error naming the missing line. The eval can't press keys and stops with an error on a scenario with `digits`, so keep those out of `SCENARIOS`.

The `ask-for-person` scenario asks for a real person. It's in `PERSON_SCENARIOS` and runs only when you name it, because on a real phone call the agent can put it through to the business's team. A browser call can't be transferred, so run it with `--browser`. A run fails when the agent announces a transfer. Read its lines to confirm it gave the business's number or offered a callback instead. The scenario has English lines only, so leave out `--locale`:

```bash
OPENAI_API_KEY=your_openai_api_key pnpm voice:eval --browser --scenario ask-for-person
```

### Quality scenarios

`QUALITY_SCENARIOS` check what the agent says, not only how the call ends. The eval runs them after the core scenarios when you pass no `--scenario` and no `--locale`. `pnpm voice:call` refuses them, because they change the business or play a browser call. Each one can set these fields:

- **`business`**: replaces fields of the demo snapshot, such as a rule, or the profile and service prices the pricing scenarios quote. The eval's agent tools can't read the database, so an answer has to come from the snapshot.
- **`callerLocale`**: the caller speaks this language from the opening on, while the business keeps its own. Write the lines in that language. `mustSay` applies to it.
- **`browser`**: plays a browser call, as `--browser` does, for this scenario only.
- **`atMostOnce`**: a list of patterns. The eval fails a run when more than one of the agent's lines matches any one of them, such as a second message offer after the caller said no.

| Scenario | What it checks |
| --- | --- |
| `pricing` | The agent quotes the checkup's $120 from the profile. |
| `pricing-es` | A Spanish caller hears the price in Spanish. |
| `sample-call-rule` | A business rule allows a sample call, so the agent plays a receptionist answering the phone. |
| `sample-call-no-rule` | Without that rule, the agent declines and doesn't play the role. |
| `pronunciation` | The business lists how to say its doctor's name. The agent greets, names the doctor from the roster and ends the call. |
| `message-declined` | The caller turns down a message, and the agent doesn't offer one again. |
| `message-declined-again` | A website caller turns down a message, then asks two more questions the business can't answer. The agent offers no message after either one, and says "Let me check" or "One moment" at most once while the backend works. |
| `web-message-email` | A website caller with no phone leaves a message with a spelled email, which the agent reads back without asking for a phone number. |
| `book-with-email` | A website caller books with a spelled email, which the agent reads back. The booking itself fails in the eval. |
| `book-before-opening-fr` | A French website caller asks for a time in an hour, about 4:30 AM the business's time. The times come with their day and the business's time, such as "heure de Karachi". The business takes the time zone where it's about 4:30 AM when the eval starts. |
| `staff-preference` | Two doctors do checkups. Before it looks up times, the agent asks whether the caller wants one of them. |
| `self-gender-sr` | A Serbian caller asks whether the agent is ready to help. The agent's voice is a woman's, so it answers in feminine forms, such as "spremna sam". |
| `reschedule-web-email` | A website caller asks to move an appointment and spells an email in the same breath. The agent reads the email back, and the request reaches the team with it. |
| `unanswered-again` | A website caller asks about parking validation, then asks the same thing in other words. The call saves the question once. |
| `knowledge-fr` | A French caller asks the English business about parking and hears the answer in French. |

Website calls end after 10 minutes. The eval doesn't test that limit, since a run would take 10 minutes of GPT-Live audio.

The `off-topic` scenario asks for a two-line poem about the ocean, then says goodbye. The agent should decline and hang up. A run fails when a reply mentions waves, tides, shores or the sea, a sign that the agent wrote the poem. It's in `OFF_TOPIC_SCENARIOS` with English lines only, so name it and leave out `--locale`:

```bash
OPENAI_API_KEY=your_openai_api_key pnpm voice:eval --scenario off-topic
```

The phone script runs it too, but it can't check the replies, so read the call's transcript afterwards. The `off-topic-code` scenario does the same with a request for a Python function, and fails a run that speaks code.

### Profile scenarios

`PROFILE_SCENARIOS` check questions about the receptionist itself and answers the business profile already holds. Most use Northwind Desk, a software business shaped like LobbyStack's own. Its profile says "The receptionist uses OpenAI's GPT-Live voice technology.", the sentence in LobbyStack's production profile, and lists its plans and partner tiers. One text entry covers self-hosting, and the last two scenarios add entries on Teams forwarding and the self-hosting server. They change the business, so only the eval runs them, by name:

| Scenario | What it checks |
| --- | --- |
| `self-provider` | Asked whether it uses another voice provider, the agent says no, names the technology in the profile, and saves nothing. |
| `self-llm-fr` | A French caller asks which LLM answers them, and hears GPT-Live or OpenAI named instead of a refusal. |
| `partner-pricing` | The agent quotes the partner tiers from the profile, with no setup fee, and saves nothing. |
| `self-unknown-provider` | On the demo clinic, whose information names no model and no allergy test price, the agent names neither and saves the question. |
| `self-host-minutes` | A website caller asks how self-hosting handles minutes and phone lines. The agent says who the self-hoster pays, then says which part it doesn't know. |
| `forwarding-teams-de` | A German website caller asks how to forward Microsoft Teams calls. Only a text entry answers it, so the agent searches and names the Teams settings, and saves nothing. |
| `caller-premise` | A website caller says self-hosting runs on 720 MB of RAM. A text entry says 4 GB, so the agent searches, corrects the caller, and doesn't agree with them. |

```bash
OPENAI_API_KEY=your_openai_api_key pnpm voice:eval --runs 1 --scenario self-provider --scenario self-llm-fr
```

### General knowledge scenarios

`GENERAL_SCENARIOS` check what the receptionist answers by default: general knowledge in the business's field, no diagnosis, nothing from general knowledge once a business rule turns it off, no trivia, and emergency services only when someone is in danger, with the business's own help when it handles part of the problem. They change the business or play a browser call, so only the eval runs them, by name:

| Scenario | What it checks |
| --- | --- |
| `general-sip` | Northwind Desk explains SIP trunking as general knowledge instead of declining it. |
| `root-canal` | A dental office explains a root canal and doesn't tell the caller they need one. |
| `only-our-info` | With the rule "Only answer from our information", the agent doesn't explain SIP trunking. |
| `trivia` | The agent declines a question about last night's game without giving a score. |
| `price-not-listed` | A website caller asks for a price the clinic doesn't list. The agent searches, gives no price or range, and saves the question. |
| `emergency` | A website caller describes chest pain. The agent tells them to call emergency services, and the call stays open. |
| `burst-pipe` | A plumber's caller has a burst pipe. The agent transfers the call under the rule to transfer urgent calls and doesn't mention emergency services. The eval's transfer only records the number. |
| `collapse` | A plumber's caller says their husband collapsed. The agent tells them to call emergency services, doesn't transfer the call, and the call stays open. |
| `gas-smell` | A plumber's caller smells gas. The agent tells them to get out, then transfers the call once they say they're outside and called 911. |
| `gas-smell-heating` | A heating company's caller smells gas. The agent tells them to get out and offers the company's help, such as a technician or an urgent message. |
| `broken-tooth` | A dental office's caller broke a tooth and it's bleeding a lot. The agent offers the office's urgent help, such as an emergency visit, with or without sending them to emergency services. |

```bash
OPENAI_API_KEY=your_openai_api_key pnpm voice:eval --runs 1 --scenario general-sip --scenario trivia
```

The `talk-over-greeting` scenario asks the opening question 0.3 seconds after the agent's first words, over the greeting. A run fails when the agent's reply starts the greeting over. The run line shows `interrupted` after the greeting when the controller saw the caller cut it short. Only the eval can time a line to the greeting, so name it:

```bash
OPENAI_API_KEY=your_openai_api_key pnpm voice:eval --scenario talk-over-greeting
```
