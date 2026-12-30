import { maskString, redactOtelAttributes, redactSignedStorageUrls, shouldRedactKey } from "./redaction";

export type DeploymentMode =
  | "cloud"
  | "self_hosted_standard"
  | "development";

export const WEB_EVENT_NAMES = [
  "web.auth.login_succeeded",
  "web.auth.signup_succeeded",
  "web.workspace.business_switched",
  "web.partner.signup_succeeded",
  "web.partner.business_created",
  "web.partner.business_opened",
  "web.partner.business_released",
  "web.partner.business_deleted",
  "web.partner.stripe_onboarding_started",
  "web.partner.package_created",
  "web.partner.tier_started",
  "web.partner.template_saved",
  "web.partner.template_deleted",
  "web.partner.demo_created",
  "web.partner.demo_published",
  "web.partner.demo_revoked",
  "web.partner.setup_step_opened",
  "web.partner.setup_step_skipped",
  "web.partner.setup_guide_hidden",
  "web.page.home_viewed",
  "web.page.inbox_viewed",
  "web.page.contacts_viewed",
  "web.page.analytics_viewed",
  "web.page.agents_viewed",
  "web.page.agent_viewed",
  "web.page.workspace_viewed",
  "web.page.account_viewed",
  "web.page.intro_shown",
  "web.page.intro_dismissed",
  "web.notifications.bell_opened",
  "web.notifications.item_clicked",
  "web.contacts.contact_opened",
  "web.messages.thread_opened",
  "web.messages.reply_sent",
  "web.agent.settings_saved",
  "web.onboarding.business_name_submitted",
  "web.onboarding.website_submitted",
  "web.onboarding.website_skipped",
  "web.onboarding.language_submitted",
  "web.onboarding.phone_verified",
  "web.onboarding.number_waitlist_joined",
  "web.onboarding.number_skipped",
  "web.onboarding.number_claim_started",
  "web.onboarding.number_claim_completed",
  "web.onboarding.number_unavailable",
  "web.onboarding.plan_selected",
  "web.onboarding.trial_started",
  "web.onboarding.plan_checkout_started",
  "web.onboarding.attribution_submitted",
  "web.onboarding.meet_viewed",
  "web.onboarding.meet_completed",
  "web.chat.test_message_sent",
  "web.knowledge.upload_started",
  "web.knowledge.upload_completed",
  "web.integration.calendar_connect_started",
  "web.integration.calendar_connect_completed",
  "web.integration.calendar_connect_failed",
  "web.integration.calendar_disconnect_completed",
  "web.voice.follow_up_completed",
  "web.voice.test_call_started",
  "web.voice.test_call_connected",
  "web.voice.test_call_ended",
  "web.voice.test_call_error",
  "web.activation.first_call_completed",
  "web.activation.forwarding_confirmed",
  "web.activation.upgrade_prompt_shown",
  "web.activation.upgrade_prompt_clicked",
  "web.activation.abandon_intent",
  "web.onboarding.plan_checkout_completed",
] as const;

export const VOICE_EVENT_NAMES = [
  "voice.call_started",
  "voice.call_completed",
  "voice.short_call_waived",
  "voice.provider_cost_recorded",
  "voice.transfer_state_changed",
  "voice.transfer_requested",
  "voice.transfer_completed",
  "voice.snapshot_loaded",
  "voice.delegation_completed",
  "voice.call_latency_recorded",
  "voice.call_insights_recorded",
  "voice.forwarding_detected",
  "voice.call_forwarded",
  "voice.concurrent_limit_reached",
  "voice.sip_routing_resolved",
  "voice.browser_call_refused",
] as const;

export const SMS_EVENT_NAMES = [
  "sms.inbound_received",
  "sms.delivery_accepted",
  "sms.delivery_failed",
  "sms.provider_cost_recorded",
  "conversation.first_real_recorded",
  "onboarding.check_in_answered",
  "onboarding.request_refused",
  "onboarding.number_waitlist_emailed",
  "conversation.automation_paused",
  "conversation.team_requested",
  "conversation.team_joined",
  "conversation.team_request_expired",
  "conversation.agent_reply_finished",
] as const;

export const APPOINTMENT_EVENT_NAMES = [
  "appointment.booked",
  "appointment.booking_failed",
  "appointment.rescheduled",
  "appointment.cancelled",
  "notification.delivery_failed",
] as const;

export const PROSPECT_DEMO_EVENT_NAMES = [
  "prospect_demo.viewed",
  "prospect_demo.call_started",
  "prospect_demo.call_completed",
  "prospect_demo.call_error",
  "prospect_demo.signup_clicked",
  "prospect_demo.claim_succeeded",
  "prospect_demo.claim_failed",
] as const;

export const KNOWLEDGE_EVENT_NAMES = [
  "knowledge.document_indexed",
  "knowledge.search_executed",
  "knowledge.profile_generated",
  "knowledge.website_refreshed",
] as const;

export const AI_EVENT_NAMES = ["$ai_generation"] as const;

export const INTEGRATION_EVENT_NAMES = [
  "integration.calendar_connected",
  "integration.calendar_sync_failed",
  "integration.instagram_connected",
  "integration.widget_created",
] as const;

export const WORKFLOW_EVENT_NAMES = [
  "business.snapshot_refreshed",
  "workflow.started",
  "workflow.failed",
] as const;

export const BILLING_EVENT_NAMES = [
  "billing.subscription_started",
  "billing.subscription_canceled",
  "billing.package_subscription_started",
  "billing.extra_number_bought",
  "billing.number_country_mismatch",
  "billing.number_registration_submitted",
  "billing.number_registration_decided",
  "billing.number_registration_number_bought",
  "billing.website_chat_refused",
  "billing.conversations_allowance_reached",
] as const;

export const OPERATIONS_EVENT_NAMES = [
  "ops.billing.usage_sync_failed",
  "ops.billing.usage_sync_recovered",
  "ops.billing.unit_economics_rollup_recorded",
  "ops.outbox.backlog_sample",
  "ops.outbox.flush_failed",
  "ops.trial_number_early_text",
  "ops.carrier_number_missing",
  "ops.carrier_numbers_reconciled",
] as const;

export const TELEMETRY_EVENT_NAMES = [
  ...WEB_EVENT_NAMES,
  ...VOICE_EVENT_NAMES,
  ...SMS_EVENT_NAMES,
  ...APPOINTMENT_EVENT_NAMES,
  ...PROSPECT_DEMO_EVENT_NAMES,
  ...KNOWLEDGE_EVENT_NAMES,
  ...AI_EVENT_NAMES,
  ...INTEGRATION_EVENT_NAMES,
  ...WORKFLOW_EVENT_NAMES,
  ...BILLING_EVENT_NAMES,
  ...OPERATIONS_EVENT_NAMES,
] as const;

export type TelemetryEventName = (typeof TELEMETRY_EVENT_NAMES)[number];

export type TelemetryTransport = "durable" | "browser";

function transportsFor<const Names extends ReadonlyArray<TelemetryEventName>>(
  names: Names,
  transports: ReadonlyArray<TelemetryTransport>,
): { [Name in Names[number]]: ReadonlyArray<TelemetryTransport> } {
  return Object.fromEntries(names.map((name) => [name, transports])) as {
    [Name in Names[number]]: ReadonlyArray<TelemetryTransport>;
  };
}

/** The only supported delivery path(s) for each registered product event. */
export const TELEMETRY_EVENT_TRANSPORT = {
  ...transportsFor(WEB_EVENT_NAMES, ["browser"]),
  ...transportsFor(VOICE_EVENT_NAMES, ["durable"]),
  ...transportsFor(SMS_EVENT_NAMES, ["durable"]),
  ...transportsFor(APPOINTMENT_EVENT_NAMES, ["durable"]),
  ...transportsFor(PROSPECT_DEMO_EVENT_NAMES, ["durable"]),
  ...transportsFor(KNOWLEDGE_EVENT_NAMES, ["durable"]),
  "$ai_generation": ["durable"],
  ...transportsFor(INTEGRATION_EVENT_NAMES, ["durable"]),
  ...transportsFor(WORKFLOW_EVENT_NAMES, ["durable"]),
  ...transportsFor(BILLING_EVENT_NAMES, ["durable"]),
  ...transportsFor(OPERATIONS_EVENT_NAMES, ["durable"]),
} satisfies Record<TelemetryEventName, ReadonlyArray<TelemetryTransport>>;

export type TelemetryScalar = string | number | boolean | null;
export type TelemetryValue =
  | TelemetryScalar
  | Array<TelemetryValue>
  | { [key: string]: TelemetryValue | undefined };

export type TelemetryProperties = Record<string, TelemetryValue | undefined>;

export type PostHogAiTracePropertiesInput = {
  traceId: string;
  model: string;
  provider: string;
  callId?: string;
  conversationId?: string;
  messageId?: string;
  sessionId?: string;
};

export type PostHogAiUsagePropertiesInput = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  textInputTokens?: number;
  audioInputTokens?: number;
  cachedInputTokens?: number;
  cachedTextInputTokens?: number;
  cachedAudioInputTokens?: number;
  textOutputTokens?: number;
  audioOutputTokens?: number;
  reasoningTokens?: number;
  totalCostUsd?: number;
};

export type PostHogAiGenerationPropertiesInput =
  PostHogAiTracePropertiesInput &
    PostHogAiUsagePropertiesInput & {
      latencyMs?: number;
      ttftMs?: number;
      isStreaming?: boolean;
      isError?: boolean;
      error?: string;
      toolNames?: string[];
      properties?: TelemetryProperties;
    };

export type TelemetryContext = {
  businessId?: string;
  conversationId?: string;
  callId?: string;
  messageId?: string;
  appointmentId?: string;
  channel?: string;
  provider?: string;
  model?: string;
};

export const TELEMETRY_REQUIRED_PROPERTIES_BY_EVENT = {
  "web.auth.login_succeeded": ["deploymentMode", "pathname"],
  // method: "email", "google" or "passkey".
  "web.auth.signup_succeeded": ["deploymentMode", "method", "pathname"],
  "web.workspace.business_switched": [
    "businessId",
    "deploymentMode",
    "previousBusinessId",
  ],
  // invited: signed up with the host's invitation. subdomain: signup reserved one.
  "web.partner.signup_succeeded": ["deploymentMode", "partnerId", "pathname", "invited", "subdomain"],
  // accessLevel: what the new business's own operators get, full or activity.
  "web.partner.business_created": ["deploymentMode", "partnerId", "businessId", "accessLevel", "pathname"],
  "web.partner.business_opened": ["deploymentMode", "partnerId", "businessId", "pathname"],
  "web.partner.business_released": ["deploymentMode", "partnerId", "businessId", "pathname"],
  "web.partner.business_deleted": ["deploymentMode", "partnerId", "businessId", "pathname"],
  // resumed: the partner already had an account and continued its onboarding, instead of connecting a new one.
  "web.partner.stripe_onboarding_started": ["deploymentMode", "partnerId", "resumed", "pathname"],
  // currency: the connected account's, which the package is priced in. setupFee: whether it charges one.
  "web.partner.package_created": ["deploymentMode", "partnerId", "packageId", "currency", "setupFee", "pathname"],
  // tier: starter, growth or scale. billingInterval: monthly or annual.
  "web.partner.tier_started": ["deploymentMode", "partnerId", "tier", "billingInterval", "pathname"],
  // businessId: the business whose setup the template was saved from.
  "web.partner.template_saved": ["deploymentMode", "partnerId", "templateId", "businessId", "pathname"],
  "web.partner.template_deleted": ["deploymentMode", "partnerId", "templateId", "pathname"],
  // businessId: the demo's business, which is one of the partner's.
  "web.partner.demo_created": ["deploymentMode", "partnerId", "prospectDemoId", "businessId", "accessLevel", "pathname"],
  "web.partner.demo_published": ["deploymentMode", "partnerId", "prospectDemoId", "businessId", "pathname"],
  "web.partner.demo_revoked": ["deploymentMode", "partnerId", "prospectDemoId", "businessId", "pathname"],
  // stepId: the setup guide step, such as brand, demo, payments, package, business or tier.
  "web.partner.setup_step_opened": ["deploymentMode", "partnerId", "stepId", "pathname"],
  // stepId: the step whose skip was clicked. Skipping payments skips the package step with it.
  "web.partner.setup_step_skipped": ["deploymentMode", "partnerId", "stepId", "pathname"],
  // remaining: how many steps were still open when the guide was hidden.
  "web.partner.setup_guide_hidden": ["deploymentMode", "partnerId", "remaining", "pathname"],
  "web.page.home_viewed": ["businessId", "deploymentMode", "pathname"],
  "web.page.inbox_viewed": ["businessId", "deploymentMode", "pathname"],
  "web.page.contacts_viewed": ["businessId", "deploymentMode", "pathname"],
  "web.page.analytics_viewed": ["businessId", "deploymentMode", "pathname"],
  "web.page.agents_viewed": ["businessId", "deploymentMode", "pathname"],
  "web.page.agent_viewed": ["businessId", "deploymentMode", "pathname"],
  "web.page.workspace_viewed": ["businessId", "deploymentMode", "pathname"],
  "web.page.account_viewed": ["businessId", "deploymentMode", "pathname"],
  // pageId: the page whose first-visit intro card opened, such as inbox or knowledge.
  // The dashboard's cards carry businessId, and the partner console's carry partnerId.
  "web.page.intro_shown": ["deploymentMode", "pageId"],
  // method: how the card closed: get_started, guide, close (the X), escape or outside.
  "web.page.intro_dismissed": ["deploymentMode", "pageId", "method"],
  // unreadCount: how many items were unread when the panel opened. actionCount: how many need action.
  "web.notifications.bell_opened": ["businessId", "deploymentMode", "unreadCount", "actionCount"],
  // kind: the notification kind, such as website_import_failed. category: action or update. unread: whether it was unread.
  "web.notifications.item_clicked": ["businessId", "deploymentMode", "kind", "category", "unread"],
  "web.contacts.contact_opened": ["businessId", "deploymentMode", "contactId"],
  "web.messages.thread_opened": [
    "businessId",
    "deploymentMode",
    "conversationId",
    "channel",
  ],
  "web.messages.reply_sent": [
    "businessId",
    "deploymentMode",
    "conversationId",
    "channel",
  ],
  "web.agent.settings_saved": ["businessId", "deploymentMode", "setting"],
  "web.onboarding.business_name_submitted": ["deploymentMode"],
  "web.onboarding.website_submitted": ["businessId", "deploymentMode"],
  "web.onboarding.website_skipped": ["businessId", "deploymentMode"],
  "web.onboarding.language_submitted": ["businessId", "deploymentMode", "locale"],
  // heard: whether a test call ended on that screen before the owner moved on.
  "web.onboarding.phone_verified": ["businessId", "deploymentMode", "countryCode"],
  "web.onboarding.number_waitlist_joined": ["businessId", "deploymentMode", "countryCode"],
  // countryCode: the country without numbers the owner picked before going on without one.
  "web.onboarding.number_skipped": ["businessId", "deploymentMode", "countryCode"],
  "web.onboarding.number_claim_started": [
    "businessId",
    "deploymentMode",
    "countryCode",
    "selectionMode",
    "numberKind",
  ],
  "web.onboarding.number_claim_completed": [
    "businessId",
    "deploymentMode",
    "countryCode",
    "selectionMode",
    "numberKind",
  ],
  // code: why the number step offers the plans, such as trial_already_used.
  "web.onboarding.number_unavailable": ["businessId", "deploymentMode", "code"],
  "web.onboarding.plan_selected": ["businessId", "deploymentMode", "plan"],
  // The owner went on with the 14-day trial from the plans after Meet your agent.
  "web.onboarding.trial_started": ["businessId", "deploymentMode"],
  "web.onboarding.plan_checkout_started": ["businessId", "deploymentMode", "plan"],
  "web.onboarding.plan_checkout_completed": ["businessId", "deploymentMode", "plan"],
  "web.onboarding.attribution_submitted": ["businessId", "deploymentMode", "source"],
  // browserCallsAvailable: whether this browser can start a voice test call. hasWebsite: whether a website document exists.
  "web.onboarding.meet_viewed": ["businessId", "deploymentMode", "browserCallsAvailable", "hasWebsite"],
  "web.onboarding.meet_completed": ["businessId", "deploymentMode"],
  // surface: "onboarding_meet" or "dashboard". Never carries the message text.
  "web.chat.test_message_sent": ["businessId", "deploymentMode", "surface"],
  "web.knowledge.upload_started": [
    "businessId",
    "deploymentMode",
    "section",
    "contentType",
  ],
  "web.knowledge.upload_completed": [
    "businessId",
    "deploymentMode",
    "section",
    "contentType",
  ],
  "web.integration.calendar_connect_started": [
    "businessId",
    "deploymentMode",
    "provider",
  ],
  "web.integration.calendar_connect_completed": [
    "businessId",
    "deploymentMode",
    "provider",
  ],
  "web.integration.calendar_connect_failed": [
    "businessId",
    "deploymentMode",
    "provider",
  ],
  "web.integration.calendar_disconnect_completed": [
    "businessId",
    "deploymentMode",
    "provider",
    "scope",
  ],
  "web.voice.follow_up_completed": [
    "businessId",
    "deploymentMode",
    "callId",
    "inboxItemId",
  ],
  "web.voice.test_call_started": ["businessId", "deploymentMode"],
  "web.voice.test_call_connected": ["businessId", "deploymentMode"],
  // endedBy: "caller" when the caller hung up, "agent" when the agent's
  // side closed the session (its endCall tool or a time limit).
  "web.voice.test_call_ended": ["businessId", "deploymentMode", "endedBy"],
  "web.voice.test_call_error": ["businessId", "deploymentMode"],
  "web.activation.first_call_completed": ["businessId", "deploymentMode", "transport"],
  // The owner pressed It works after the forwarding test call, for a carrier that strips the forwarding header.
  "web.activation.forwarding_confirmed": ["businessId", "deploymentMode"],
  "web.activation.upgrade_prompt_shown": ["businessId", "deploymentMode", "trigger"],
  "web.activation.upgrade_prompt_clicked": ["businessId", "deploymentMode", "trigger"],
  "web.activation.abandon_intent": ["businessId", "deploymentMode", "trigger"],
  "billing.subscription_started": ["businessId", "plan", "billingInterval", "previousPlan"],
  // reason: the operator's answer in the cancel dialog, or "none" when they skipped it.
  "billing.subscription_canceled": ["businessId", "plan", "reason"],
  // A partner's business started paying for its package on the partner's Stripe. currency: the package's. Never the price.
  "billing.package_subscription_started": ["businessId", "partnerId", "packageId", "currency"],
  // The worker bought an extra number. charged: whether it costs the business each month, false on a plan with no number limit.
  "billing.extra_number_bought": ["businessId", "countryCode", "charged"],
  // The dashboard refused a number search or claim whose browser time zone is in another country than the account's first sighting.
  "billing.number_country_mismatch": ["businessId", "operation", "firstCountry", "requestCountry"],
  // A business submitted its own registration with a carrier for a country that needs one. Never a submitted value, file name or carrier ID.
  "billing.number_registration_submitted": ["businessId", "countryCode", "kind", "carrier"],
  // The carrier approved or rejected it, or the review ran past 60 days (outcome "failed").
  "billing.number_registration_decided": ["businessId", "countryCode", "kind", "carrier", "outcome", "hoursInReview"],
  // The worker bought the number an approved registration was for. monthlyPriceCents: what the carrier charges each month.
  "billing.number_registration_number_bought": ["businessId", "countryCode", "kind", "carrier", "monthlyPriceCents"],
  // A website chat message the plan's limits refused. reason: message_cap, ai_spend_cap or chat_allowance. Never the message or the visitor.
  "billing.website_chat_refused": ["businessId", "plan", "reason"],
  // A direct business's month reached its plan's included conversations. Once a month.
  "billing.conversations_allowance_reached": ["businessId", "plan", "included"],
  "voice.call_started": [
    "businessId",
    "deploymentMode",
    "callId",
    "channel",
    "provider",
  ],
  "voice.call_completed": [
    "businessId",
    "deploymentMode",
    "callId",
    "channel",
    "provider",
  ],
  "voice.short_call_waived": [
    "businessId",
    "deploymentMode",
    "callId",
    "channel",
    "provider",
  ],
  "voice.provider_cost_recorded": [
    "businessId",
    "deploymentMode",
    "callId",
    "channel",
    "provider",
  ],
  "voice.transfer_state_changed": [
    "businessId",
    "deploymentMode",
    "callId",
    "channel",
    "provider",
  ],
  "voice.transfer_requested": [
    "businessId",
    "deploymentMode",
    "callId",
    "channel",
    "provider",
  ],
  "voice.transfer_completed": [
    "businessId",
    "deploymentMode",
    "callId",
    "channel",
    "provider",
  ],
  "voice.snapshot_loaded": ["businessId", "deploymentMode", "provider"],
  // The first call forwarded to a number. source: sip (Diversion or History-Info) or twilio (ForwardedFrom).
  "voice.forwarding_detected": ["businessId", "deploymentMode", "phoneNumberId", "source"],
  // A carrier forwarded a call the agent didn't take, such as one past the plan's minutes. destination: transfer_number or owner_phone. trial: during a free number trial. Never the number.
  "voice.call_forwarded": ["businessId", "deploymentMode", "provider", "destination", "trial"],
  // The plan's limit on calls at once turned a call away. limit: the plan's number of calls at once. Never the caller.
  "voice.concurrent_limit_reached": ["businessId", "deploymentMode", "channel", "provider", "plan", "limit"],
  // Which SIP header picked a GPT-Live call's business, with the header names and number counts it saw. Never a header value, number or connection ID.
  "voice.sip_routing_resolved": ["businessId", "deploymentMode", "carrier", "routedBy"],
  // A browser call the country rule turned away. widgetKind: landing_demo, host_site_widget, dashboard_test_call or prospect_demo. countryCode: Cloudflare's code for the caller's country. Never the caller, their address or their page.
  "voice.browser_call_refused": ["businessId", "deploymentMode", "widgetKind", "countryCode"],
  "voice.delegation_completed": [
    "businessId",
    "deploymentMode",
    "callId",
    "channel",
    "provider",
    "agentMs",
    "totalMs",
    "failed",
  ],
  "voice.call_latency_recorded": [
    "businessId",
    "deploymentMode",
    "callId",
    "channel",
    "provider",
    "answerCount",
    "delegationCount",
  ],
  // Structured post-call insights saved on a voice session. Labels and counts only, never caller text.
  "voice.call_insights_recorded": [
    "businessId",
    "deploymentMode",
    "callId",
    "intent",
    "sentimentStart",
    "sentimentEnd",
    "keyFactCount",
    "nextStepCount",
  ],
  "sms.inbound_received": [
    "businessId",
    "deploymentMode",
    "conversationId",
    "messageId",
    "channel",
    "provider",
  ],
  "sms.delivery_accepted": [
    "businessId",
    "deploymentMode",
    "messageId",
    "channel",
    "provider",
    "providerStatus",
    "deliveryContext",
  ],
  "sms.delivery_failed": [
    "businessId",
    "deploymentMode",
    "messageId",
    "channel",
    "provider",
    "providerStatus",
    "deliveryContext",
  ],
  "sms.provider_cost_recorded": [
    "businessId",
    "deploymentMode",
    "conversationId",
    "messageId",
    "channel",
    "provider",
  ],
  // channel: voice, web_voice, web_chat, instagram or sms. Once per business.
  "conversation.first_real_recorded": ["businessId", "deploymentMode", "channel", "conversationId"],
  "onboarding.check_in_answered": ["businessId", "deploymentMode", "answer"],
  // The dashboard refused a number or phone request with a neutral code: number_trial_unavailable, number_country_unavailable, phone_not_accepted, or number_registration_unavailable for a carrier registration.
  // reason: the check that refused it, such as trial_device_limited or phone_voip_refused, which the response never shows. path: the route.
  "onboarding.request_refused": ["businessId", "path", "code", "reason"],
  // The worker emailed an owner on the number waitlist that numbers opened in their country. Never the address.
  "onboarding.number_waitlist_emailed": ["businessId", "deploymentMode", "countryCode"],
  "conversation.automation_paused": [
    "businessId",
    "deploymentMode",
    "conversationId",
    "channel",
  ],
  "conversation.team_requested": [
    "businessId",
    "deploymentMode",
    "conversationId",
    "channel",
  ],
  "conversation.team_joined": [
    "businessId",
    "deploymentMode",
    "conversationId",
    "channel",
  ],
  "conversation.team_request_expired": [
    "businessId",
    "deploymentMode",
    "conversationId",
    "channel",
  ],
  // One written reply from the agent. finishReason: the model's last step's (length: the output cap cut it), error, or aborted. visitorLeft: the visitor left before it finished. Never the text.
  "conversation.agent_reply_finished": [
    "businessId",
    "deploymentMode",
    "conversationId",
    "channel",
    "finishReason",
    "visitorLeft",
  ],
  "appointment.booked": [
    "businessId",
    "deploymentMode",
    "appointmentId",
    "channel",
    "serviceId",
    "sourceChannel",
  ],
  "appointment.booking_failed": [
    "businessId",
    "deploymentMode",
    "reason",
  ],
  "appointment.rescheduled": ["businessId", "deploymentMode", "appointmentId", "source"],
  "appointment.cancelled": ["businessId", "deploymentMode", "appointmentId", "source"],
  "notification.delivery_failed": [
    "businessId",
    "deploymentMode",
    "kind",
  ],
  "prospect_demo.viewed": ["deploymentMode", "prospectDemoId"],
  "prospect_demo.call_started": ["deploymentMode", "prospectDemoId"],
  "prospect_demo.call_completed": ["deploymentMode", "prospectDemoId"],
  "prospect_demo.call_error": ["deploymentMode", "prospectDemoId"],
  "prospect_demo.signup_clicked": ["deploymentMode", "prospectDemoId"],
  "prospect_demo.claim_succeeded": ["deploymentMode", "prospectDemoId"],
  "prospect_demo.claim_failed": ["deploymentMode", "prospectDemoId"],
  "knowledge.document_indexed": ["businessId", "deploymentMode"],
  // mode: hybrid, or keyword when the embedding side failed (fallbackUsed). outcome: found, empty or unavailable. keywordFailure and
  // semanticFailure, when a side failed, name the reason, such as statement_timeout or embedding_timeout. Never the question's text.
  "knowledge.search_executed": ["businessId", "deploymentMode", "mode", "outcome", "resultCount", "durationMs", "fallbackUsed"],
  // The business profile AI wrote: its length in characters and tokens, and how many sources it read.
  "knowledge.profile_generated": ["businessId", "deploymentMode", "characters", "tokens", "sourceCount"],
  // A weekly read of a website: pages it checked, left as they were by which signal, sent to the crawling provider, removed, and left for another day.
  "knowledge.website_refreshed": ["businessId", "deploymentMode", "pagesChecked", "skippedLastmod", "skippedNotModified", "skippedFingerprint", "skippedScriptRendered", "skippedBaseline", "skippedUnreadable", "pagesScraped", "pagesRemoved", "pagesDeferred", "outOfCredits"],
  "$ai_generation": [],
  "integration.calendar_connected": [
    "businessId",
    "deploymentMode",
    "provider",
    "scope",
  ],
  "integration.instagram_connected": ["businessId", "deploymentMode"],
  // A website widget key made from the dashboard or the API. It never carries the key, its label or its origins.
  "integration.widget_created": ["businessId", "deploymentMode", "source", "primaryAgent", "allowedOriginCount"],
  "integration.calendar_sync_failed": [
    "businessId",
    "deploymentMode",
    "appointmentId",
    "provider",
  ],
  "business.snapshot_refreshed": ["businessId", "deploymentMode"],
  "workflow.started": ["deploymentMode", "workflowName", "scope"],
  "workflow.failed": ["deploymentMode", "workflowName", "scope"],
  "ops.billing.usage_sync_failed": [
    "businessId",
    "deploymentMode",
    "provider",
  ],
  "ops.billing.usage_sync_recovered": [
    "businessId",
    "deploymentMode",
    "provider",
  ],
  "ops.billing.unit_economics_rollup_recorded": [
    "businessId",
    "deploymentMode",
    "monthKey",
  ],
  "ops.outbox.backlog_sample": ["deploymentMode", "backlogBucket"],
  "ops.outbox.flush_failed": ["deploymentMode"],
  // A free trial number got a text within 30 minutes of its claim. minutesSinceClaim: to one decimal. senderKind: short_code, alphanumeric or phone_number. Never the text or a phone number.
  "ops.trial_number_early_text": ["businessId", "deploymentMode", "minutesSinceClaim", "senderKind"],
  // The carrier no longer had a number we held, so the worker marked it released. carrier: twilio or telnyx. job: route, release or reconcile, the job that found it. Never the number.
  "ops.carrier_number_missing": ["businessId", "deploymentMode", "carrier", "job"],
  // One daily reconciliation run on one carrier, with counts only: numbers the carrier listed, ours it holds, ours marked released,
  // ours it didn't list that a plan pays for and stayed. skippedReason: none, account_unconfirmed, list_failed, count_mismatch, nothing_held or no_overlap.
  "ops.carrier_numbers_reconciled": ["deploymentMode", "carrier", "skippedReason", "listed", "held", "markedMissing", "reportedNotChanged"],
} satisfies Record<TelemetryEventName, ReadonlyArray<string>>;

export type TelemetryValidationInput = Partial<TelemetryContext> & {
  name: TelemetryEventName;
  deploymentMode?: DeploymentMode | string;
  properties?: TelemetryProperties;
};

export type TelemetryValidationResult = {
  ok: boolean;
  missing: Array<string>;
};

const SENSITIVE_URL_PARAMS = new Set([
  "customer_session_token",
  "email",
  "token",
]);
const SENSITIVE_URL_FRAGMENT_PARAMS = new Set(["prospect_demo_token"]);
const NESTED_URL_PARAMS = new Set(["returnTo"]);
const DEMO_PATH_TOKEN_PATTERN = /^(\/demo\/)[^/]+/i;
const REDACTED_VALUE = "[redacted]";

function hasUrlParam(value: string, params: Set<string>): boolean {
  return [...params].some((param) => new RegExp(`[?&]${param}=`).test(value));
}

export function redactSensitiveUrlValue(value: string): string {
  const storageRedacted = redactSignedStorageUrls(value);
  if (storageRedacted !== value) return storageRedacted;
  let embeddedRedacted = value.replace(
    /(\/demo\/)[a-z0-9-]+/gi,
    `$1${REDACTED_VALUE}`,
  );
  for (const param of SENSITIVE_URL_PARAMS) {
    embeddedRedacted = embeddedRedacted.replace(
      new RegExp(`([?&])${param}=[^&#\\s]*`, "g"),
      `$1${param}=${REDACTED_VALUE}`,
    );
  }
  for (const param of SENSITIVE_URL_FRAGMENT_PARAMS) {
    embeddedRedacted = embeddedRedacted.replace(
      new RegExp(`([#&])${param}=[^&\\s]*`, "g"),
      `$1${param}=${REDACTED_VALUE}`,
    );
  }
  const hasSensitiveParam = hasUrlParam(value, SENSITIVE_URL_PARAMS);
  const hasSensitiveFragmentParam = hasUrlParam(
    value.replace("#", "?"),
    SENSITIVE_URL_FRAGMENT_PARAMS,
  );
  const hasDemoPathToken = /\/demo\/[^/?#]+/i.test(value);
  const hasNestedUrlParam = hasUrlParam(value, NESTED_URL_PARAMS);
  if (
    !hasSensitiveParam &&
    !hasSensitiveFragmentParam &&
    !hasDemoPathToken &&
    !hasNestedUrlParam
  ) {
    return value;
  }

  const absolute = /^[a-z][a-z\d+\-.]*:/i.test(embeddedRedacted);
  if (!absolute && !embeddedRedacted.startsWith("/")) {
    return embeddedRedacted;
  }

  try {
    const url = new URL(
      embeddedRedacted,
      absolute ? undefined : "https://lobbystack.local",
    );
    if (DEMO_PATH_TOKEN_PATTERN.test(url.pathname)) {
      url.pathname = url.pathname.replace(
        DEMO_PATH_TOKEN_PATTERN,
        `$1${REDACTED_VALUE}`,
      );
    }
    for (const param of SENSITIVE_URL_PARAMS) {
      url.searchParams.delete(param);
    }
    for (const param of NESTED_URL_PARAMS) {
      const nested = url.searchParams.get(param);
      if (nested) {
        url.searchParams.set(param, redactSensitiveUrlValue(nested));
      }
    }
    const hashParams = new URLSearchParams(url.hash.slice(1));
    for (const param of SENSITIVE_URL_FRAGMENT_PARAMS) {
      hashParams.delete(param);
    }
    const hash = hashParams.toString();
    url.hash = hash ? `#${hash}` : "";
    return absolute ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return embeddedRedacted;
  }
}

function redactValue(value: TelemetryValue | undefined): TelemetryValue | undefined {
  if (value === undefined || value === null) {
    return value;
  }

  if (typeof value === "string") {
    return redactSensitiveUrlValue(value);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (Array.isArray(value)) {
    return value
      .map((entry) => redactValue(entry))
      .filter((entry): entry is TelemetryValue => entry !== undefined);
  }

  const redactedEntries = Object.entries(value).map(([key, nestedValue]) => [
    key,
    shouldRedactKey(key) ? "[redacted]" : redactValue(nestedValue),
  ]);

  return Object.fromEntries(redactedEntries);
}

function sanitizeProperties(
  properties: TelemetryProperties,
  options?: { redactPhoneLikeStrings?: boolean },
): TelemetryProperties {
  const redacted: TelemetryProperties = {};

  for (const [key, value] of Object.entries(properties)) {
    if (value === undefined) {
      continue;
    }

    if (shouldRedactKey(key)) {
      if (typeof value === "string" && key.toLowerCase().includes("phone")) {
        redacted[key] = maskString(value);
      } else {
        redacted[key] = "[redacted]";
      }
      continue;
    }

    if (
      options?.redactPhoneLikeStrings &&
      typeof value === "string" &&
      key.toLowerCase().includes("phone")
    ) {
      redacted[key] = maskString(value);
      continue;
    }

    redacted[key] = redactValue(value);
  }

  return redacted;
}

function hasPresentValue(
  value: TelemetryValue | DeploymentMode | string | undefined,
): boolean {
  if (value === undefined || value === null) {
    return false;
  }

  if (typeof value === "string") {
    return value.trim().length > 0;
  }

  if (Array.isArray(value)) {
    return value.length > 0;
  }

  return true;
}

export function redactTelemetryProperties(
  properties: TelemetryProperties,
): TelemetryProperties {
  return sanitizeProperties(properties, { redactPhoneLikeStrings: true });
}

export function buildPostHogAiTraceProperties(
  input: PostHogAiTracePropertiesInput,
): TelemetryProperties {
  return redactTelemetryProperties({
    traceId: input.traceId,
    model: input.model,
    provider: input.provider,
    $ai_trace_id: input.traceId,
    $ai_model: input.model,
    $ai_provider: input.provider,
    ...(input.sessionId
      ? {
          sessionId: input.sessionId,
          $ai_session_id: input.sessionId,
        }
      : {}),
    ...(input.callId ? { callId: input.callId } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    ...(input.messageId
      ? {
          messageId: input.messageId,
          messageLinkKey: input.messageId,
        }
      : {}),
  });
}

export function buildPostHogAiGenerationProperties(
  input: PostHogAiGenerationPropertiesInput,
): TelemetryProperties {
  const latencySeconds =
    input.latencyMs !== undefined ? input.latencyMs / 1000 : undefined;
  const ttftSeconds = input.ttftMs !== undefined ? input.ttftMs / 1000 : undefined;

  return redactTelemetryProperties({
    ...buildPostHogAiTraceProperties(input),
    ...(input.inputTokens !== undefined ? { inputTokens: input.inputTokens } : {}),
    ...(input.inputTokens !== undefined
      ? { $ai_input_tokens: input.inputTokens }
      : {}),
    ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
    ...(input.outputTokens !== undefined
      ? { $ai_output_tokens: input.outputTokens }
      : {}),
    ...(input.totalTokens !== undefined ? { totalTokens: input.totalTokens } : {}),
    ...(input.totalTokens !== undefined
      ? { $ai_total_tokens: input.totalTokens }
      : {}),
    ...(input.totalCostUsd !== undefined ? { totalCostUsd: input.totalCostUsd } : {}),
    ...(input.totalCostUsd !== undefined
      ? { $ai_total_cost_usd: input.totalCostUsd }
      : {}),
    ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
    ...(latencySeconds !== undefined ? { $ai_latency: latencySeconds } : {}),
    ...(input.ttftMs !== undefined ? { ttftMs: input.ttftMs } : {}),
    ...(ttftSeconds !== undefined
      ? { $ai_time_to_first_token: ttftSeconds }
      : {}),
    ...(input.isStreaming !== undefined ? { isStreaming: input.isStreaming } : {}),
    ...(input.isStreaming !== undefined ? { $ai_stream: input.isStreaming } : {}),
    ...(input.isError !== undefined ? { isError: input.isError } : {}),
    ...(input.isError !== undefined ? { $ai_is_error: input.isError } : {}),
    ...(input.error ? { error: input.error } : {}),
    ...(input.error ? { $ai_error: input.error } : {}),
    ...(input.toolNames?.length ? { toolNames: input.toolNames } : {}),
    ...(input.toolNames?.length ? { $ai_tools_called: input.toolNames } : {}),
    ...(input.cachedInputTokens !== undefined
      ? { cachedInputTokens: input.cachedInputTokens }
      : {}),
    ...(input.textInputTokens !== undefined
      ? { textInputTokens: input.textInputTokens }
      : {}),
    ...(input.audioInputTokens !== undefined
      ? { audioInputTokens: input.audioInputTokens }
      : {}),
    ...(input.cachedTextInputTokens !== undefined
      ? { cachedTextInputTokens: input.cachedTextInputTokens }
      : {}),
    ...(input.cachedAudioInputTokens !== undefined
      ? { cachedAudioInputTokens: input.cachedAudioInputTokens }
      : {}),
    ...(input.textOutputTokens !== undefined
      ? { textOutputTokens: input.textOutputTokens }
      : {}),
    ...(input.audioOutputTokens !== undefined
      ? { audioOutputTokens: input.audioOutputTokens }
      : {}),
    ...(input.reasoningTokens !== undefined
      ? { reasoningTokens: input.reasoningTokens }
      : {}),
    ...input.properties,
  });
}

export { redactOtelAttributes };

/**
 * The nearest-rank percentile of a set of latencies, rounded to whole
 * milliseconds. Returns undefined for an empty set.
 */
export function percentileMs(values: ReadonlyArray<number>, percentile: number): number | undefined {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return undefined;
  }
  const rank = Math.ceil((Math.min(100, Math.max(0, percentile)) / 100) * sorted.length);
  return Math.round(sorted[Math.max(0, rank - 1)]!);
}

/**
 * Buckets a tenant's publishable outbox backlog into stable ranges so the
 * durable `ops.outbox.backlog_sample` event stays an aggregate fact. A zero or
 * negative count collapses to `0`.
 */
export function bucketOutboxBacklog(backlog: number): string {
  if (!Number.isFinite(backlog) || backlog <= 0) {
    return "0";
  }
  if (backlog < 10) {
    return "1_9";
  }
  if (backlog < 100) {
    return "10_99";
  }
  if (backlog < 500) {
    return "100_499";
  }
  return "500_plus";
}

export function getPostHogDistinctIdForBusinessSystem(businessId: string): string {
  return `system:business:${businessId}`;
}

/** The id the worker sends an event about the whole deployment with, such as a job that reads every business. */
export function getPostHogDistinctIdForDeploymentSystem(): string {
  return "system:deployment";
}

/** The id `ProductAnalytics` identifies an operator with, so server events can join their person. */
export function getPostHogDistinctIdForUser(userId: string): string {
  return `user:${userId}`;
}

export function getPostHogBusinessGroupKey(businessId: string): string {
  return `business:${businessId}`;
}

export function getTelemetryRequiredProperties(
  eventName: TelemetryEventName,
): ReadonlyArray<string> {
  return TELEMETRY_REQUIRED_PROPERTIES_BY_EVENT[eventName];
}

export function validateTelemetryEvent(
  input: TelemetryValidationInput,
): TelemetryValidationResult {
  const requiredKeys = getTelemetryRequiredProperties(input.name);
  const properties = input.properties ?? {};
  const missing = requiredKeys.filter((key) => {
    if (key === "deploymentMode") {
      return !hasPresentValue(input.deploymentMode);
    }

    if (key in input && hasPresentValue(input[key as keyof TelemetryValidationInput])) {
      return false;
    }

    return !hasPresentValue(properties[key]);
  });

  return {
    ok: missing.length === 0,
    missing,
  };
}
