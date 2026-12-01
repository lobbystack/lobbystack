import type { DatabaseTransaction } from "@lobbystack/db";
import { normalizeTwilioMessageStatus } from "@lobbystack/shared";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import { recordProductEventInTransaction } from "./productEvents";

/**
 * The carrier reported that a text it took failed, as sms.delivery_failed.
 * deliveryContext names the kind of text, as deliverOutbound does when the
 * carrier refuses one outright.
 */
export async function recordSmsDeliveryFailedInTransaction(tx: DatabaseTransaction, input: { businessId: string; messageId: string; provider: string; providerStatus: string; deliveryContext: "message" | "notification" | "operatorNotification" }): Promise<void> {
  await recordProductEventInTransaction(tx, { name: "sms.delivery_failed", distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId), businessId: input.businessId, actorType: "worker", properties: { messageId: input.messageId, channel: "sms", provider: input.provider, providerStatus: normalizeTwilioMessageStatus(input.providerStatus), deliveryContext: input.deliveryContext } });
}
