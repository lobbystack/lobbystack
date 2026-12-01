# Find businesses whose plan disagrees with Polar

Run `pnpm billing:reconcile-report` to compare every Polar subscription with every business's billing account. You get one row for each business or subscription where they disagree. The command changes nothing: it reads the database as `lobbystack_finance_export` in a read-only transaction, and reads Polar through `PolarSubscriptionReader`, which has no write methods.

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
- `webhooks can't resolve this customer`: a live subscription matched only by legacy id or Polar customer id, so its webhooks go unapplied
- `no app business for Polar customer`, `no billing account in app`, `live in app but no Polar subscription`: one side has no counterpart

The report skips support plans, the extra numbers add-on, and partner tiers. It leaves out a managed plan unless Polar holds a live subscription for it, because reconcile keeps managed plans as the operator set them.

To fix a row, redeliver the subscription's latest event from Polar, or correct the billing account by hand.
