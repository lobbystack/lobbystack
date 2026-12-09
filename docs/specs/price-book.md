# Spec: price book

Status: needs-approval

This adds a new kind of item to the Services page, a change to what the agent offers, and new API fields, so it waits on the LobbyStack owner.

## Problem Statement

A GitHub issue asks for a price book: a list of priced items, kept apart from services, that the agent quotes from on calls and chats.

Services carry prices today, but every service is something a customer books. A repair shop, clinic or salon also sells things nobody books:

- **Parts and products:** brake pads, a bottle of shampoo, a replacement filter
- **Add-ons:** a deep-conditioning treatment added to a haircut, rush service
- **Fees:** a diagnostic fee, an after-hours call-out fee, a cancellation fee
- **Packages:** five sessions bought together

The business can type these into Knowledge, and the agent quotes them through `searchKnowledge`. That works for a long price list in a document. A short list of fixed prices belongs in a structured form the operator can edit line by line, with the same price formats services have.

## What exists today

- **Price columns on services:** `price_minor`, `price_max_minor`, `price_type` (`fixed`, `from`, `range`, `in_person`) and `discount_percent` (`packages/db/src/schema/index.ts:603-620`). `duration_minutes` is required (:612).
- **The Services page:** `apps/admin/app/(dashboard)/business/(level)/services/page.tsx`, rendered by `live-services-surface.tsx`, with the price column at :161 and the editor at :168.
- **The agent's list:** the snapshot carries every active service with its price (`packages/domain/src/server/knowledge.ts:1140`, `:1194`). Chats and delegated call turns list them all (`packages/agent-core/src/instructions.ts:167`). GPT-Live reads the first `LIVE_MAX_SERVICES` within `LIVE_SERVICES_MAX_CHARS` and says when the list is partial (:185-187, :224). Instructions tell the agent to quote amounts exactly from the business's own facts (:134).
- **Booking lookups:** these read active services and would offer anything in the table for booking: `agentActions.ts:29`, `booking.ts:97`, `operatorBookings.ts:26`, the API's availability check at `publicApi/operations.ts:2055` and the employee assignments at `employees.ts:301`.
- **API and CLI:** `listServices`, `createService`, `updateService` and `deleteService` in `packages/shared/src/publicApi/operations.ts:221-224`, the `services` group in `packages/cli/src/commands.ts:210`, and `services` in the onboarding manifest (`packages/shared/src/businessSetup.ts:122`).

## Recommendation: one list, with a "can be booked" switch

Extend services instead of adding a price book. A service gets a `bookable` flag, on by default. An item with it off is a price-only item: it has a name, a description and a price, and nobody books it.

A separate price book would duplicate the price columns, the price formats, the editor, the snapshot section and the API. The operator would have to decide which list each item goes in, and the agent would read two lists that can disagree. The only things it adds are options per item and categories, and services can gain both later if businesses ask.

### What changes

**Database:** one migration on `services`:

- Add `bookable boolean not null default true`.
- Let `duration_minutes` be null, with a check that a bookable service has one.
- Add a check that a calendar-synced service (`sync_source = 'calendar'`) is bookable.

`services` keeps its existing RLS policy (`packages/db/migrations/0002_rls.sql:84`). Update the Drizzle schema.

**Booking:** every lookup listed above adds `bookable = true`, and the dashboard's new-appointment dialog lists only bookable services. A price-only item takes no employee assignments.

**Agent:** the snapshot's `ServiceSummary` gains `bookable`. `describeServices` writes a price-only item without a duration and marks it as not bookable, so the agent quotes it and never offers a time for it. In GPT-Live's list, bookable services come first and price-only items fill the space left, so a long parts list can't push a bookable service out of the call. The delegated agent still sees the whole list.

**API:** `Service`, `ServiceCreate` and `ServiceUpdate` gain `bookable`. `duration_minutes` becomes optional when `bookable` is false. `listServices` returns both kinds, and its description changes to say so. Regenerate `openapi.json`.

**CLI:** `lobbystack services list` adds a `bookable` column, and `services add` and `services update` take `--bookable`. The onboarding manifest takes `bookable` per service. Update `mintlify/api/cli.mdx` and its `fr/` and `es/` copies with `packages/cli/src/onboard.ts` and `manifest.ts`.

### Dashboard

The items stay on **Business > Services**, in the same table:

- The editor gets a **Can be booked** switch, on by default. Turning it off hides duration and employees.
- A price-only row shows a **Price only** badge beside its name, where a synced service shows its calendar (`live-services-surface.tsx:161`).
- The add button and the empty state stay as they are, because the page still lists the same kind of thing.
- Calendar-synced services show the switch on and locked.

Copy goes in `en`, `fr`, `es` and `sr`. Update the page's skeleton if the row's shape changes, and `mintlify/settings/services.mdx` with its `fr/` and `es/` copies.

### How the agent finds a price

The agent reads price-only items from the snapshot, like services:

- AGENTS.md keeps voice personalization snapshot-based, with no per-turn backend reads for common replies. "How much is X?" is a common reply.
- A business with hundreds of items has a price list, not a menu, and a Knowledge document already serves that case through `searchKnowledge`.
- If businesses put long lists here anyway, the next step is a `lookUpPrice` tool over services. Decide that from how many price-only items businesses create in the first months.

## v1 scope

In v1:

- The `bookable` flag, its checks and every booking lookup
- The agent's list and GPT-Live's ordering
- The editor switch and the **Price only** status
- API, CLI, manifest and Help Center

Left for later:

- Options per item, such as sizes or front and rear pads. Two rows cover them today, or a `from` or `range` price.
- Categories or groups.
- CSV import.
- A `lookUpPrice` tool.

## Open questions, answered

1. **Should options per item come in v1?** No. Options need a child table, a nested editor and agent rules for choosing among them. Separate rows quote the same prices today.
2. **CSV import?** Not in v1. The API, the CLI and the onboarding manifest already add items in bulk. Build it if operators ask after launch.
3. **Should the page get a new name, such as "Services and prices"?** No. Renaming the nav moves an entry operators know, and the price column already says what the page holds.
4. **Can the agent sell or take payment for an item?** No. It quotes the price. Taking orders or payment is a separate feature.
5. **Do price-only items show on a booking widget?** No. They're not bookable, so every booking surface leaves them out.

## Verification

- Unit tests cover `describeServices` with price-only items, GPT-Live's ordering and each booking lookup refusing a price-only item.
- An integration test covers the migration, both checks and RLS against PostgreSQL. Run `pnpm db:check` and `pnpm db:verify-rls`.
- An API test creates a price-only item without a duration, and its availability and booking requests fail as an inactive service's do.
- An e2e test adds a price-only item on the Services page and sees it in the list.
- `pnpm voice:eval` runs no worse than `main`, with a case that asks the price of a price-only item.
