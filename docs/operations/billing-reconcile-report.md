# Find businesses whose plan disagrees with Polar

Run `pnpm billing:reconcile-report` to compare every Polar subscription with every business's billing account. You get one row for each business or subscription where they disagree. The worker's daily billing sync builds the same report and can apply it; see [The daily billing sync](#the-daily-billing-sync). The command changes nothing: it reads the database as `lobbystack_finance_export` in a read-only transaction, and reads Polar through `PolarSubscriptionReader`, which has no write methods.

## Run the report

Set these variables in the shell, then run the command:

- `LOBBYSTACK_FINANCE_EXPORT_DATABASE_URL`, or `DATABASE_URL` with `LOBBYSTACK_FINANCE_EXPORT_PASSWORD`. The command refuses to start without one of the two finance export variables, so it can't fall back to another role
- `POLAR_ACCESS_TOKEN`, a token with the `subscriptions:read` scope, and `POLAR_ORGANIZATION_ID`
- `POLAR_{STARTER,PRO}_{MONTHLY,ANNUAL}_PRODUCT_ID`, so the report can compare plans. `POLAR_EXTRA_NUMBERS_PRODUCT_ID` and the `POLAR_PARTNER_*_PRODUCT_ID` variables let it skip those subscriptions
- `POLAR_API_BASE_URL`, only to read the sandbox

```bash
pnpm billing:reconcile-report
pnpm billing:reconcile-report --json
```

The first prints a table. The second prints the same rows and a summary as JSON.

## Read a row

Each row shows the app's plan, status, and period end, then Polar's subscription, product, status, period end, and `ended_at`. The `matched by` column says how the report tied the subscription to a business: `uuid` (the customer's external id), `metadata`, `legacy id`, `polar customer id` (the id the billing account stores), or `none`. The webhook route reads the first three, and skips `legacy id` when `POLAR_ACCEPT_LEGACY_BUSINESS_IDS=false`.

The reasons are:

- `ended in Polar but live in app`: Polar ended the subscription and the app still grants the paid plan
- `live in Polar but not in app`: the customer pays and the app shows no paid plan
- `past_due in Polar`: a charge failed. The app keeps the paid plan while Polar retries
- `plan differs`, `status differs`, `period end differs`, `subscription differs`: both sides are live and a field disagrees. Period ends within a minute of each other count as equal
- `several live Polar subscriptions`: one business pays for two plans
- `webhooks can't resolve this customer`: a live subscription matched only by Polar customer id, so its webhooks go unapplied
- `no app business for Polar customer`, `no billing account in app`, `live in app but no Polar subscription`: one side has no counterpart

The report skips support plans, the extra numbers add-on, and partner tiers. It leaves out a managed plan unless Polar holds a live subscription for it, because reconcile keeps managed plans as the operator set them.

The `sync` column shows what the daily billing sync writes to the account: the plan and status it sets, `keep plan, canceled` when it ends the plan, or `skipped:` with the reason it leaves the account alone.

To fix a row, redeliver the subscription's latest event from Polar, or correct the billing account by hand.

## The daily billing sync

The worker's `billing.syncPolar` job runs once a day. It reads every Polar subscription with the worker's `POLAR_ACCESS_TOKEN`, builds the report above, and prints it as one `ops.billing.sync` log line. Without `POLAR_ACCESS_TOKEN` and `POLAR_ORGANIZATION_ID`, it does nothing.

`BILLING_SYNC_MODE` in `packages/domain/src/server/billingSync.ts` sets what it does with the report:

- `report`, the current mode: it logs the changes it would make and writes nothing
- `apply`: it writes each change as a webhook would. It stores Polar's subscription as a provider event and runs the webhook's reconcile on it, so the plan, the business's numbers, and the bell change the same way, and a newer webhook still wins. It skips a snapshot it stored before, so a change applies once

Read a few days of `ops.billing.sync` lines before you switch the mode to `apply`.

The sync changes a business's plan as follows:

- A live Polar subscription (`active`, `trialing`, or `past_due`) sets the plan, status, and period end when they differ
- `past_due` keeps the paid plan while Polar retries the charge. The owner sees the "Your payment failed" notice in the bell once, until the subscription leaves `past_due`
- The plan ends only once Polar cancels or revokes the subscription the account stores: status `canceled`, or an `ended_at`. Other states that aren't live, such as `unpaid` or `paused`, show in the report and change nothing

It leaves two kinds of account alone, and lists them as `skipped`:

- A managed plan, which the operator set
- A plan kept by hand: an account whose `plan_kept_by_hand` is true. Polar's webhooks leave it alone too. Only the system actor can set the flag. Migration 0234 set it for LobbyStack's own business on its cloud, the one the production marketing site's demo call reaches. On any other deployment, it set nothing
