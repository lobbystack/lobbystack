# Website chat limits

This page lists the limits that keep a business's website chat from running up AI costs, where the code enforces each one, and the deployment settings they depend on. Read it before you change a plan's chat allowance or deploy the admin behind a new proxy.

## Limits by plan

The plan catalog in `packages/shared/src/billing.ts` sets every limit below, and `widgetChatLimitsFor` turns a business's plan into them. A partner's business gets a paid plan's limits, since its partner pays for its chats. A self-hosted server sets none of its own.

| Plan | Conversations included a month | Visitor messages per conversation | AI spend cap a month | Bot check on new sessions |
| --- | --- | --- | --- | --- |
| Free | 50 | 20 | $1 | Yes |
| Starter | 500 | 50 | None | No |
| Pro | 2,000 | 50 | None | No |
| Enterprise | Custom | 50 | None | No |
| Partner's business | Its package or pool | 50 | None | No |
| Self-hosted | No limit | No limit | None | No |

A conversation counts once against the month's allowance, on the first message the agent answers. Website chat, AI text replies and Instagram share the allowance. What happens past it on each plan is set in the plan catalog and enforced in `reserveUsageInTransaction` in `packages/domain/src/server/usage.ts`. A partner's package keeps its own terms.

Paid plans get 50 messages per conversation, room for a long booking conversation with follow-up questions. Without a cap, a conversation stays open until it goes 24 hours without a message, so one counted conversation could take any number of AI replies.

## How the chat route refuses a message

`apps/admin/app/api/widget/chat/route.ts` runs its checks in this order, and saves the visitor's message and queues the team's alert only after all of them pass:

1. **Message length**: the request schema refuses a message over 1,000 characters, and the widget's message box stops at 1,000.
2. **Rate limits**: `enforceWidgetRateLimits` applies the plan's tier from `apps/admin/src/lib/widget-policy.ts`.
3. **Start of a conversation**: a visitor with no open chat starts one only when `canStartWidgetChat` finds the month's AI spend under the cap and room for another conversation this month.
4. **Admission**: `admitWidgetChatMessageInTransaction` in `packages/domain/src/server/widgetChatLimits.ts` counts the conversation's visitor messages, checks the AI spend, and reserves the conversation in the month's usage. A conversation the team has taken over costs no AI, so only the message cap applies to it.

Every refusal answers `403` with code `chat_unavailable` and the text "The chat isn't available right now." The visitor sees the same line in their language whatever refused the message, and the response never names the limit. Refusals on the message cap, the AI spend or the allowance record `billing.website_chat_refused` with the reason; rate limit refusals record nothing.

## AI spend cap

The chat route records each reply's AI cost with `recordAiGenerationEvent`, which writes a `unit_economics_events` row with operation `widget.chat` and the reply's `totalCostUsd`. The cap sums those rows for the business's current UTC month. Replies record their cost after they finish, so a burst of replies in flight can pass the cap by a few cents.

## Rate limits by plan

Each tier sets the limits on chat messages and on new widget sessions. The counters are the same in every tier, so a plan change takes effect on the next request without resetting them.

| Tier | Plans | Per visitor or address, an hour | Per visitor or address, a day | Per widget key, a minute | Per widget key, an hour | New sessions per business, a minute |
| --- | --- | --- | --- | --- | --- | --- |
| `free` | Free | 30 | 100 | 20 | 200 | 20 |
| `paid` | Starter, Pro, partners' businesses | 60 | 300 | 60 | 600 | 60 |
| `unlimited` | Enterprise, self-hosted | 60 | 300 | 120 | 2,400 | 120 |

## Bot check on Free

The widget's visitor ID is a random ID the visitor's browser picks, so a script could pose as a new visitor on every request. On Free, `POST /api/widget/session` asks for a solved Cloudflare Turnstile challenge before it signs a session for a new visitor:

1. The loader on the business's site asks for a session and gets `403` with code `widget_challenge_required`.
2. The loader asks the chat page in its iframe to solve the challenge. The chat page renders the challenge on the admin's own hostname, with `appearance: "interaction-only"`, so the visitor sees a box only when Cloudflare wants them to act.
3. The loader asks again with the token, and the admin verifies it with `verifyTurnstile`.

A session lasts an hour. The loader renews it with the current session token, which needs no new challenge while the session is live and belongs to the same visitor, key and website.

The check uses the sign-up widget's settings: `NEXT_PUBLIC_TURNSTILE_SITE_KEY` in the admin's build and `TURNSTILE_SECRET_KEY` at runtime. The challenge renders on the admin's hostname, which the `lobbystack-signup` widget already lists, so Cloudflare needs no change. Without `TURNSTILE_SECRET_KEY`, `verifyTurnstile` refuses every token outside a `localhost` `APP_BASE_URL`, so Free businesses get no new sessions until you set it.

## Client IP setting

The per-address rate limits need the visitor's real IP address. `requestIpHash` in `apps/admin/src/lib/widget-keys.ts` reads it only from the header that `TRUSTED_CLIENT_IP_HEADER` names, `x-real-ip` or `cf-connecting-ip`, and hashes it. With the setting unset, `requestIpHash` returns nothing: the per-address limits drop out, the per-visitor and per-key limits still apply, and the admin logs one warning.

Production runs on Dokploy behind Cloudflare with `TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip`, as [Deploy on Dokploy](../deployment/dokploy.md) sets it. The header is safe to trust only while the firewall admits Cloudflare's addresses alone, since a client that reaches the server directly can put any address in it. Before you move the admin behind another proxy, confirm that the proxy overwrites the header you name, then set the variable.
