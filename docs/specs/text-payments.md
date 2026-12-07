# Spec: payment requests by text

Status: needs-approval. This spec adds a dashboard surface and a payment flow, so the owner approves it before anyone builds it.

## Problem Statement

A business that wants a deposit or a payment from a customer leaves the Inbox, writes an invoice or a link in another tool, and pastes it into the thread. Nobody in the thread can see whether the customer paid. Holding a booking with a deposit takes the same detour.

## Solution

An operator requests a payment from a text conversation in the Inbox. LobbyStack texts the customer a link from the business's own number, and the customer pays on a Stripe Checkout page in the business's name. The money goes to the business's own Stripe account as a direct charge, so the host never holds it. The thread shows the request and its state: requested, paid, refunded, expired or canceled.

The deployment already runs Stripe Connect for partners ([ADR 0009](../adr/0009-partners-bill-through-their-own-stripe.md)): `packages/providers/src/stripe/stripeConnect.ts` creates accounts, Checkout Sessions with the `Stripe-Account` header, and the Connect webhook at `/api/webhooks/stripe`. This feature reuses that client and endpoint for a second kind of connected account, the business's.

## What operators see

- **Settings → Payments**: the business owner connects Stripe through Stripe's hosted onboarding, with the same controller settings as partners: full Stripe Dashboard, Stripe fees paid by the account, losses on Stripe. The page shows the account's state (needs details, restricted, ready). An owner disconnects from their Stripe Dashboard, and the webhook records it. Without `STRIPE_CONNECT_SECRET_KEY` and its webhook secret the page doesn't appear.
- **Inbox**: a text thread gets a **Request payment** action next to the composer when the account can take charges. The dialog asks for an amount, what it's for (80 characters, shown to the customer) and, optionally, one of the contact's upcoming appointments.
- **Thread card**: the request shows as a card with the amount, the description and its state. A requested card offers **Cancel**. A paid card offers **Refund** (full or partial) and **Open in Stripe**. A refunded card shows the amount returned. A dispute adds a **Disputed** label, and the business answers it in its Stripe Dashboard.
- **Appointment**: an appointment linked to a request shows its deposit state.

Business owners and admins request, cancel and refund. Schedulers and viewers see the cards. Copy follows the Localization rules in all four interface languages, and each new section gets its skeleton.

## What customers receive

One text from the business's own number, in the conversation's language, such as: `Javor: deposit for Haircut, $40.00. Pay here: https://<host>/pay/<token>`. The link opens on the host's domain, or on the partner's verified domain for a partner's business, because carriers filter link shorteners and a Stripe Checkout URL would take several segments.

`/pay/<token>` shows the business name, amount, description and expiry, then sends the customer to a Checkout Session created at that moment. After payment Stripe sends them back to the same page, which shows the state the webhook recorded. Stripe emails the receipt in the business's name when the business has receipts on.

## What the agent may do

In the first version the agent reads payment requests and never creates them. A request's text and later state enter the agent's history as a line such as `Payment request: $40.00, paid`, so with [AI text replies](ai-sms-replies.md) on, it can answer "did my deposit go through?". It can't send, cancel or refund, and it never states an amount that isn't on a request.

A model that chooses an amount, or one that a customer can talk into sending a link, puts the business's money and the host's sender reputation at risk. A later spec can add deposits set per service by an operator: after the agent books that service in a text conversation, it sends the service's fixed deposit, with the amount read from the service and never from the model. See open question 1.

## Data model and migrations

Two migrations, each added to `SCHEMA_MIGRATIONS`, with the Drizzle schema updated:

- `business_stripe_accounts`: the same columns as `partner_stripe_accounts`, keyed by `business_id`. RLS enabled and forced, with a tenant policy on `business_id`. A trigger refuses an `acct_` ID that the partner table already holds, and the partner table gets the mirror check, so the webhook resolves each account to one owner.
- `payment_requests`: `business_id`, `conversation_id`, `contact_id`, `appointment_id` (nullable), `message_id` (the text), `stripe_account_id`, `currency` (the account's default), `amount_minor` (1 to 99,999,999), `refunded_minor`, `description`, `status` (`requested`, `processing`, `paid`, `refunded`, `expired`, `canceled`), `token_hash` (SHA-256 of the link token, unique), `checkout_session_id`, `payment_intent_id`, `source` (`dashboard` or `api`), `expires_at`, `paid_at`, `disputed_at`, `canceled_at`, `created_by_user_id`, `revision` and timestamps. RLS enabled and forced, with the tenant policy. Composite foreign keys keep the conversation, contact and appointment in the same business.
- `messages.payment_request_id` links the text to its card.

The public pay page reads a request through one `SECURITY DEFINER` function that takes a token hash and returns only the business's display name, amount, currency, description, status and expiry. A partial refund keeps `paid` with `refunded_minor` set; a full refund sets `refunded`.

Run `pnpm db:check` and `pnpm db:verify-rls` against the test database.

## Webhooks

The Connect endpoint adds these Connected-accounts events. It stores each in `provider_events` once with `business_id`, then reads the object back from Stripe, so events can arrive in any order:

| Event | Effect |
|---|---|
| `account.updated`, `account.application.deauthorized` | Syncs `business_stripe_accounts`. A deauthorized account cancels its open requests. |
| `checkout.session.completed` | `paid`, or `processing` when `payment_status` is `unpaid` for a delayed method. |
| `checkout.session.async_payment_succeeded` / `_failed` | `paid`, or back to `requested` with a note on the card. |
| `checkout.session.expired` | Clears `checkout_session_id`. The request stays open until its own expiry. |
| `charge.refunded`, `refund.updated`, `refund.failed` | Updates `refunded_minor` and the card, including refunds made in the Stripe Dashboard. |
| `charge.dispute.created` | Sets `disputed_at`. |

Each Checkout Session and PaymentIntent carries `payment_request_id` and `business_id` in its metadata. An event that names no known request goes to the existing `ops.billing.webhook_unresolved` log line. The public API adds business webhook events `payment_request.paid`, `payment_request.refunded` and `payment_request.expired`.

## Refunds

**Refund** calls `refunds.create` on the connected account with the PaymentIntent and an idempotency key of `payment-refund:<requestId>:<n>`. The card shows the refund as pending until `refund.updated` or `charge.refunded` arrives. `refund.failed` alerts the operator who refunded and shows the failure on the card; the business settles it from its Stripe Dashboard. No application fee exists, so nothing else needs reversing.

## Failures and limits

| Case | Behavior |
|---|---|
| No connected account, or charges disabled | **Request payment** stays hidden; the API answers `payments_unavailable` |
| The contact can't be texted | The existing `smsReplyBlockedReason` checks apply: consent, block, no sender |
| A cloud business texting a US-bound number | Refused until [business SMS registration](business-sms-registration.md) approves a campaign, like AI replies |
| The shared toll-free number is the only sender | Refused; the request text goes only from the business's own number |
| The text fails delivery | The card shows the failure; the operator cancels or sends again |
| Request lifetime | 72 hours; a sweep in the worker expires the open Checkout Session at Stripe, then marks the request `expired` |
| Checkout Session lifetime | Created on each visit, expiring at the earlier of the request's expiry and 24 hours, never under 30 minutes, which is Stripe's range |
| Amount | At least Stripe's minimum for the currency, at most 10,000 in major units |
| Open requests | 3 per conversation, 100 new per business per UTC day |

Refusals use neutral codes from `publicRefusals.ts`, with the reason in server logs and telemetry only. The registration spec's campaign description must mention payment links before its first submission, or the campaign won't match the traffic.

## Telemetry

Each event gets a test from its production path, and `pnpm telemetry:coverage` checks the producers. None carries an amount, description or customer detail:

- `web.payments.stripe_onboarding_started`: an owner opened Stripe onboarding, with `resumed`
- `payment.account_ready`: the account first reached `charges_enabled`, with `country` and `currency`
- `payment.request_sent`: the text was saved, with `conversationId`, `paymentRequestId`, `currency`, `source` and `withAppointment`
- `payment.request_paid`: with `hoursToPay`
- `payment.request_expired` and `payment.request_canceled`
- `payment.refund_issued`: with `full`; `payment.refund_failed`
- `payment.request_refused`: with `code` and `reason`, recorded after the refusal

## API and CLI

New scopes `payments:read` and `payments:write` in the operation registry:

- `GET /payment-requests` and `GET /payment-requests/{payment_request_id}`
- `POST /payment-requests` with `conversation_id`, `amount_minor`, `description` and an optional `appointment_id`; idempotent
- `POST /payment-requests/{payment_request_id}/cancel` and `/refund` with an optional `amount_minor`

The CLI adds `lobbystack payments list|request|cancel|refund`. Stripe onboarding stays in the dashboard, because it runs in a browser.

## Rollout

1. Build behind `businesses.text_payments_enabled`, set only by a host script that writes an audit log row, as `pnpm text-replies:set` does.
2. Test on staging with Stripe test-mode connected accounts; certification mode already refuses live keys.
3. Turn it on for one Canadian pilot business with a Canadian number.
4. Publish the terms, privacy policy, Help Center page and a changelog entry in all four languages, then open it to all businesses.

## Costs

Stripe charges its processing, refund and dispute fees to the business's account, because `fees.payer` is `account`; the host pays no per-payment fee. Confirm on the platform's Stripe pricing page that this controller setting carries no Connect account fee. The request text and any reply go out like an inbox reply and use the existing allowance, with `sms_provider` cost recorded as today. The pay page adds no AI cost.

## Open questions

1. **May the agent send payment links?** Not in this version, because an amount the model picks can be wrong or talked into. Recommendation: a follow-up spec for fixed deposits set per service by an operator.
2. **Is the feature plan-gated?** The owner decides, since plans and packages are the owner's to define. This spec assumes texting's current availability and adds one feature flag if the owner wants a gate.
3. **Can a business attach an existing Stripe account?** Stripe doesn't recommend OAuth for new platforms. Recommendation: hosted onboarding only, where the owner can sign in with their existing Stripe login.
4. **Does the host take an application fee?** That's a price, so it's the owner's call. Recommendation: none in this version.
5. **Website chat and Instagram?** Recommendation: website chat next, as an inline card with no text cost.
6. **Does a booking wait for its deposit?** Recommendation: no automatic cancellation in this version; the appointment shows the deposit state and the team decides.
7. **Is 72 hours the right expiry?** Recommendation: yes for the pilot, since a deposit holds a near-term slot; revisit with `hoursToPay`.
8. **Can a partner turn payments off for its businesses?** Recommendation: add a partner setting before partner businesses get it, because the partner owns that relationship.
9. **Do the terms change?** Yes: they must say the business is the merchant and LobbyStack only sends the link. Recommendation: update terms and privacy before step 4 of the rollout.

## Sources

- [Direct charges with Checkout](https://docs.stripe.com/connect/direct-charges?platform=web&ui=stripe-hosted)
- [Checkout Session `expires_at`](https://docs.stripe.com/api/checkout/sessions/create)
- [Fulfillment and delayed payment methods](https://docs.stripe.com/checkout/fulfillment?ui=full-page)
- [Connect webhooks](https://docs.stripe.com/connect/webhooks?accounts-namespace=v1)
- [Refunds and refund events](https://docs.stripe.com/refunds)
- [OAuth with Standard accounts](https://docs.stripe.com/connect/oauth-standard-accounts)
