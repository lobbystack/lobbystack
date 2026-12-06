# Spec: agent answers, knowledge and booking

Status: built on `receptionist-quality`. `pnpm voice:eval` passed after one fix (ticket 08). The owner decided not to run `pnpm voice:call` on staging.

This spec fixes the gaps that kept an agent from quoting prices, saving messages and booking meetings. It covers the agent's instructions, how calls answer from knowledge, a generated business profile that replaces the business summary, website crawls, the API surface, and calendar event types. Every change runs on its own: owners don't configure anything new.

## Why

LobbyStack's own agent answers calls on lobbystack.com and on its phone number. A review of its calls from September 17 to November 28, 2026 found:

- about 240 calls since October 1, with 0 messages saved and 0 consultations booked
- about 10 callers asked about pricing, and none heard a price until someone re-read the website on November 28. The agent said there was no public price list, pitched the partner program, or made up minute counts and billing rules
- 10 engaged callers lost their website call at the 5-minute limit

The review traced these outcomes to these causes:

- **Stale knowledge**: a website read stops at 50 pages (`FULL_CRAWL_PAGE_LIMIT`, `packages/shared/src/publicApi/constants.ts:198`), and Firecrawl gets only the URL and the limit (`packages/providers/src/crawling/firecrawl.ts:63`), so it reads pages in discovery order. A re-read in November took 50 pages, most of them blog posts, and skipped `/pricing`, so the June copy stayed. Re-reads add and update pages but never remove one, so the source grew from 104 to 127 pages. Of the site's 360 sitemap pages, 270 are French, Spanish or Serbian copies, and all of them compete in search.
- **Retrieval**: search fuses lexical and embedding results and keeps the top 6 (`searchKnowledgeEvidence`, `packages/domain/src/server/knowledge.ts:589`). More than 20 blog posts about competitors' prices outrank `/pricing` for a price question.
- **Raw passages on calls**: on a call, a knowledge result skips the model and reaches GPT-Live as raw text capped at 380 tokens (`KNOWLEDGE_ANSWER_TOKENS`, `packages/agent-core/src/live/directAnswer.ts:25`), about one passage. One answer about self-hosting stopped at the free tier. French and Spanish page text read out verbatim pulled a caller who asked for Arabic into French.
- **The business summary drops prices**: the summary reads the first 2 chunks of the 30 oldest documents within 6,000 tokens, writes at most 700 characters, and leaves out prices on purpose (`packages/agent-core/src/businessSummary.ts:24,38`). Prices reach the prompt only when an owner sets them on services, so a business that sells plans has nowhere to put them except search.
- **A narrow topic rule**: the agent helps only with "services, hours, appointments, policies, and messages" and lists role play as off-topic (`packages/agent-core/src/instructions.ts:80-83`). It refused to point a caller to the pricing page, to answer integration questions, and to act out a sample call for a prospect.
- **Repeated message offers**: when its tools lack an answer, the agent offers a message "so the team can follow up" (`instructions.ts:117,287`), and it kept offering after callers said no.
- **Claimed actions**: the agent said it was getting something ready, said it found no account under an email, and asked for an email "for your account setup". No tool did any of this.
- **Messages need a phone**: `takeMessage` asks for "a callback number first" (`packages/agent-core/src/tools.ts:282`), and `takeMessageForStaff` has no email field (`packages/domain/src/server/agentActions.ts:254`). A website caller has no phone on record, so none of their messages saved. Other leads hung up or ran out of time before the agent saved anything.

The team fixed missed goodbyes, wrong-language goodbyes and the greeting delay earlier, so this spec leaves them out.

## Decisions

The product owner approved these decisions:

| # | Area | Decision |
|---|---|---|
| 1 | Principle | Every change runs automatically. Owners don't configure, pin or review anything new, and the dashboard adds no explanatory copy. |
| 2 | Topic rule | The agent helps with what the business offers and costs, how to get started, and which page on its website covers a topic. |
| 3 | Role play | Role play stays off-topic unless a business rule asks for it, such as "act out a sample call for the caller's business". |
| 4 | Claimed actions | GPT-Live and the backend agent never say they did, set up, created or looked something up unless a tool did it. |
| 5 | Message offers | The agent offers a message at most once per call and drops it after the caller declines. |
| 6 | Message contact | A message needs an email or a phone number. On website calls the agent asks for "an email or a phone number", and it saves the message once the caller agrees and gives a contact. |
| 7 | Email capture | The agent asks the caller to spell an email, reads it back letter by letter, and uses it only after the caller confirms. |
| 8 | Knowledge on calls | The backend model writes the answer from all 6 passages, in the caller's current language. A question the profile doesn't cover can take about 1s longer. |
| 9 | Website call limit | Website voice calls default to 10 minutes, on every widget. |
| 10 | Business profile | A generated business profile replaces the summary: what the business does, sells and charges, and the facts callers ask about, in about 1,500 tokens, in the business's default language. Owners correct it through knowledge entries. |
| 11 | Crawls | A website read starts from the sitemap, ranks pages by type, reads only the business's default language, and replaces the website's pages. Its page limit follows the plan's knowledge storage. |
| 12 | Weekly refresh | The worker re-reads every website source each week and skips unchanged pages. |
| 13 | Search ranking | A business's pricing page ranks above its other product pages, and those above its blog posts. Search returns each page in one language, gives one page at most two of its six places, and keeps two chunks of a section many pages repeat. |
| 14 | MCP tools | MCP business tools come from the v1 operation registry, as CLI commands do. |
| 15 | Event types | Cal.com and Calendly event types become linked services. The calendar decides their slots and hosts, and the caller's confirmed email becomes the attendee. |

## What changes

### Instructions and messages

Owner: `packages/agent-core`, `packages/domain`.

- `instructions.ts:80-83`: widen the topic sentence (decision 2). Drop "role play" from `OFF_TOPIC_EXAMPLES` only when a business rule asks for it (decision 3). Keep the rule against dropping instructions.
- Add the claimed-actions rule to the backend instructions and the GPT-Live session instructions (decision 4).
- `instructions.ts:117` and `:287`: say "offer once to take a message", and add "if the caller declines, don't offer again on this call" (decision 5).
- `takeMessage` (`tools.ts:281`) takes `callbackEmail` and `callbackPhone`, and refuses with a reason when both are missing. The description tells the agent to save once the caller agrees and gives a contact, not at the end of the call.
- `takeMessageForStaff` (`agentActions.ts:254`) stores `callbackEmail` on the follow-up task. A conversation without a phone keys on the call or widget visitor, never on the literal `"unknown"` phone it uses today (`agentActions.ts:263`).
- The inbox shows the callback email next to the callback phone, with a `mailto:` link.
- On website calls (`callerTextable` false), the instructions ask for "an email or a phone number".
- Add the spelling and read-back rule to the instructions where they collect an email (decision 7).

### Knowledge answers on calls

Owner: `packages/agent-core/src/live`, `packages/shared`.

- `directAnswer.ts`: `knowledgeAnswer` stops passing raw passages. The delegation turn that ran `searchKnowledge` writes a spoken answer from all 6 passages and returns it as the direct answer. Direct answers for the services list, a saved message and the other tools stay as they are.
- The delegation request carries the caller's current language. The call controller already sends the transcript, so derive the language from the caller's last turns and fall back to the call's locale. The answer prompt says to answer in that language whatever language the passages use.
- `DEFAULT_WEB_CALL_MAX_DURATION_MS` (`packages/shared/src/index.ts:51`) becomes `10 * 60 * 1000`. `MAX_WEB_CALL_MAX_DURATION_MS` stays 30 minutes. Update the tests and any Help Center page that states 5 minutes.

### Business profile

Owner: `packages/agent-core/src/businessSummary.ts` (renamed `businessProfile.ts`), `packages/domain/src/server/businessSummary.ts` (renamed `businessProfile.ts`), `packages/db`, `apps/worker`, `apps/admin`.

- **Content**: what the business does, what it sells with prices, and the facts callers ask about, such as plans, policies, integrations and languages. About 1,500 tokens, written in the business's default language. The prompt keeps prices and drops the "gets elsewhere" exclusion. Opening hours stay with the separate hours job.
- **Sources**: chosen by type, not age, within a fixed input budget:
  1. FAQ and text entries
  2. website pages that read as home, pricing, services, products, about or FAQ, ranked by URL path and title
  3. uploaded documents

  The loader reads whole pages until the budget runs out. Only shared sources that are on count, as today.
- **Regeneration**: keep the fingerprint and the debounced `business.generateSummary` outbox job (`businessSummary.ts:32,82`; `apps/worker/src/handlers.ts:412`). Any knowledge change queues it.
- **Prompts**: the profile replaces the summary in `liveBusinessFacts` for calls and in `businessFacts` for chat, texts and Instagram. Raise the prompt budget to fit 1,500 tokens and update the snapshot `schemaVersion` so readers rebuild.
- **Data**: a migration renames or repurposes the `businesses.summary*` columns for the profile. Before it drops operator-written content, it copies each business's `summarySource = 'operator'` summary into a shared text entry titled with the localized "Business summary". The migration then queues a profile generation for every business.
- **Dashboard**: the summary editor and its regenerate button go. The profile shows read-only where the summary was, with no explanatory text. Update its skeleton.
- **API**: `GET /v1/receptionist` keeps `summary` and returns the profile in it. `PATCH /v1/receptionist` with `summary` returns `422` with a message saying to add a knowledge entry. `regenerate_summary: true` stays accepted and queues a regeneration.
- **Telemetry**: rename or extend the summary generation event so it reports the profile's length and source count, with a test from the worker path.

### Website crawls and weekly refresh

Owner: `packages/providers/src/crawling`, `packages/domain/src/server/knowledge.ts`, `apps/worker`.

- **Page discovery**: read `robots.txt` for `Sitemap:` lines, then `/sitemap.xml`, following sitemap indexes. Without a sitemap, fall back to Firecrawl's link crawl.
- **Language**: keep pages in the business's default language, using `hreflang` alternates from the sitemap, `<html lang>`, and locale path prefixes such as `/fr/`.
- **Ranking**: order URLs by type and read them in that order until the limit:
  1. pricing, plans, product, features, services, solutions
  2. home, about, contact, FAQ
  3. docs and help
  4. blog, news, articles
- **Fetch**: scrape the chosen URLs through Firecrawl's batch scrape instead of a crawl with only a limit.
- **Replacement**: a re-read updates the pages it read and deletes the website's pages it didn't select or that left the site. Text entries, files, and pages an operator turned off stay off.
- **Page limit**: derive the limit from the plan's knowledge storage limit (`getKnowledgeStorageLimitBytes`) and an average page size. Cap it at 500 pages. Keep the onboarding sample at 10 pages.
- **Weekly refresh**: a scheduler entry in `apps/worker/src/scheduler.ts` queues one re-read per website source per week, spread across the week. The re-read compares each page's content hash (`hashContent`) and skips indexing and embedding for unchanged pages.
- **Search**: `searchKnowledgeEvidence` boosts pages of the first two types above blog pages, and keeps one result per page across language copies.
- **Announcement**: a changelog entry in en, fr, es and sr; the marketing site's knowledge feature page and the homepage knowledge section; and `mintlify/settings/knowledge.mdx` in en, fr and es. None of this copy goes in the dashboard.

### API, CLI and MCP

Owner: `packages/shared/src/publicApi`, `apps/admin/src/lib/mcp`, `packages/cli`, `mintlify`.

- **Generated tools**: build MCP business tools from `packages/shared/src/publicApi/operations.ts`. Per-operation overrides set the tool name, description and annotations. An opt-out list names the operations with no tool, such as billing checkout and platform-only `createBusiness` or user creation. The 18 hand-written tools in `apps/admin/src/lib/mcp/tools.ts` keep their names through overrides. `partner-tools.ts` stays as it is.
- **Coverage test**: a test fails when an operation has neither a tool nor an opt-out, like `packages/cli/src/operations.test.ts`.
- **Scopes**: add `knowledge:read` to `mcpToolScopes` (`packages/shared/src/publicApi/constants.ts:112`) so MCP OAuth connections can be granted it. Add a `messages:write` scope that business keys and MCP connections can hold.
- **New operations**: each one gets a CLI command and an MCP tool from the registry:

  | Operation | Scope |
  |---|---|
  | `POST /knowledge/search` with `query` and optional `agent_id`: the passages the agent would get, with source URLs | `knowledge:read` |
  | `GET /knowledge/sources/{id}` includes the source's stored text | `knowledge:read` |
  | `parent_id` on website page sources, and a `parent_id` filter on the list | `knowledge:read` |
  | List unanswered questions, answer one (creates an FAQ), dismiss one, matching `apps/admin/app/api/knowledge/questions` | `knowledge:read`, `knowledge:write` |
  | Mark a message done | `messages:write` |
  | Get a call recording download link | `calls:read` |

- **Docs**: `mintlify/api-reference`, `mintlify/api/cli.mdx` and its `fr/` and `es/` copies, and a changelog entry in four languages.

The profile and the event-type link add their own v1 fields in their own sections.

### Calendar event types and booking

Owner: `packages/providers/src/calendar.ts`, `packages/providers/src/calcom`, `packages/providers/src/calendly`, `packages/domain`, `packages/agent-core`, `apps/worker`.

Today a connection books into one event type (`calendar_connections.selected_calendar_id`), sends no service name, and computes availability from LobbyStack's hours, employees and busy blocks. Cal.com bookings use a stand-in attendee email (`CALCOM_PLACEHOLDER_EMAIL_DOMAIN`) with the real email in notes. Website voice callers get no confirmation, because `bookAppointment` needs a phone.

- **Provider interface**: add optional `listEventTypes`, `listSlots(eventTypeId, range)` and a booking write that takes an event type. Cal.com and Calendly implement them. Google Calendar has no event types and stays unchanged.
- **Import and sync**: the 15-minute `calendar.reconcileBusiness` job imports the connection's event types as services and keeps name, length, description and price in sync. A service with the same name links instead of duplicating. A removed event type unlinks its service and turns it off.
- **Linked services**: the calendar is the source of truth. Availability comes from the event type's slots, which already apply its schedule, buffers, minimum notice and limits. The event type's hosts decide who takes the meeting, so the agent skips the "which employee?" question. Unlinked services keep today's behavior.
- **Attendee email**: the caller's confirmed email (decision 7) becomes the attendee, so Cal.com or Calendly sends its own confirmation, invite and meeting link. The agent asks for an email when it books a service with a meeting link, and on every website call.
- **Website callers**: they confirm by email. The agent asks for a phone number only when they want a text, and then asks the texting-consent question. Phone callers with text consent still get LobbyStack's text with the link.
- **API**: v1 services expose read-only `calendar_event_type_id` and `sync_source`, `calendar` or `manual`.
- **Docs**: `mintlify/integrations/calcom.mdx` and `calendly.mdx` in en, fr and es, and a changelog entry in four languages.

## Tests

- **Agent-core**: instruction snapshots for the topic rule, role play with and without a rule, claimed actions, one message offer, and email spelling. `takeMessage` with email only, phone only, and neither. The knowledge answer uses all 6 passages and the caller's language.
- **Domain integration**: a message with only an email saves and shows the email. Profile source order and budget. A re-read deletes unselected pages and keeps pages turned off. Search returns one copy per page and ranks pricing above blog posts. Event type import, name matching, unlinking, and slot-based availability.
- **Providers**: sitemap parsing with indexes and `hreflang`, the fallback without a sitemap, Cal.com and Calendly event types, slots and bookings with a real attendee email.
- **Worker**: weekly scheduling and unchanged-page skipping, profile regeneration after a knowledge change, and the profile telemetry event.
- **API and MCP**: the tool coverage test, the CLI registry test, and an API-level end-to-end test for knowledge search and question answering.
- **E2E**: a website call or chat that leaves a message with only an email (an API-level test is acceptable), the read-only profile, and a booking on a linked service against the Cal.com fake.
- **Migration**: `pnpm db:check` and `pnpm db:verify-rls`, plus a test that an operator-written summary becomes a text entry.

## Rollout and verification

Merge in this order, because the first three all edit `packages/agent-core/src/instructions.ts`:

1. Instructions and messages
2. Knowledge answers on calls and the call limit
3. Business profile
4. Website crawls and weekly refresh
5. API, CLI and MCP
6. Calendar event types and booking

After the instructions, knowledge, profile and calendar changes merge, run `pnpm voice:eval` once with new scenarios:

- a pricing question, in English and in Spanish
- a request for a sample call
- a declined message offer
- email spelling
- a website message with only an email
- a call that reaches its time limit

Fix what it finds. The owner decided to skip `pnpm voice:call` against staging for this release.

During the release, the previous worker keeps building summaries until it drains. The new snapshot `schemaVersion` makes new code rebuild those snapshots before reading them.

## Out of scope

- Call endings, goodbyes in the wrong language, the greeting delay, and the web greeting's locale, which the team fixed earlier or which work as designed (`docs/voice/runtime.md`)
- Asking a caller to repeat when the model didn't understand
- Include, exclude or pin settings for website pages
- Editing the profile by hand
- The rest of the API gap list: agent writes, employee and time-off writes, contact delete, appointment notes, website chat threads, test chat, analytics, usage, notifications, webhook deliveries, API keys, billing portal and cancellation, and widget live chat
