# Configure error tracking alerts

The admin app reports unexpected server errors to PostHog Error Tracking as `$exception` events. Each event carries `service = lobbystack-admin`, `alertable = true`, the failing `operation`, `environment`, and `release`, plus `route` and `method` when a request failed. Failures from OpenAI, Google, Twilio, Polar, or Firecrawl reach Error Tracking the same way when they surface as server errors. The app doesn't tag them by provider, except for Polar webhooks: `operation = polar_webhook.unresolved` marks a delivery the app dropped, and `operation = polar_webhook.failed` marks one that failed. See [Alertable exceptions](./event-taxonomy.md#alertable-exceptions).

## Configure the PostHog notification

Create an Error Tracking notification for alertable admin errors:

- Filter: `service = lobbystack-admin` and `alertable = true`
- Notify on new issues, and add the issue spiking notification for repeated failures
- Include `operation`, `route`, `environment`, and `release` in the notification
- Recommended destination: Discord

## Polar webhooks in staging

Staging has its own webhook endpoint on the live Polar organization, so it gets every production subscription event and can't find the business for any of them. To keep that traffic out of the production issues, the admin doesn't send `polar_webhook.unresolved` when its `environment` is `staging`. There, the route prints the `ops.billing.webhook_unresolved` log line and sends no report. Every other environment reports, so a production deployment with an unexpected label still does.

`polar_webhook.failed` goes out from every environment. A 500 means the admin's own code or database failed, and Polar disables an endpoint after ten failed events in a row, staging's included. Add `environment = production` to the notification filter if you don't want staging's failures to notify you.

The admin takes `environment` from `RAILWAY_ENVIRONMENT_NAME` when Railway sets it. Otherwise it's `staging` when `APP_BASE_URL` points at `staging.lobbystack.com`, as it does on Dokploy staging, and `NODE_ENV` for any other deployment, which a production build sets to `production`.

## Local development

The admin and the worker send exceptions only from a deployed build: `NODE_ENV` is `production` and `RAILWAY_GIT_COMMIT_SHA`, `RAILWAY_DEPLOYMENT_ID` or `SERVICE_VERSION` names the release. Release images set `SERVICE_VERSION` to the commit SHA. On a machine running `pnpm dev`, or in an image built without `SERVICE_VERSION`, the release is `development`, so errors go to the console and PostHog gets nothing, even when `.env.local` holds the production project key.

To try error tracking locally, set `POSTHOG_CAPTURE_DEV_EXCEPTIONS=true` on the admin or the worker. Product analytics events don't read this setting.

## Notes

Keep Product Analytics alert slots for absence checks, such as missing worker heartbeats. Error Tracking can't notify on an event that never arrived, so those checks need Product Analytics.

Skip paid or destructive synthetic provider probes. Real application traffic shows whether providers respond.
