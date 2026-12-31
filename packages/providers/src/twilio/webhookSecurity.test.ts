import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { resolveTwilioWebhookUrl, validateTwilioSignature } from "./webhookSecurity";

function sign(url: string, params: Record<string, string>, authToken = "auth-token"): string {
  const payload = `${url}${Object.keys(params).sort().map((key) => `${key}${params[key]}`).join("")}`;
  return createHmac("sha1", authToken).update(payload, "utf8").digest("base64");
}

describe("twilio webhook security", () => {
  it("validates signed requests and rejects tampered or missing signatures", () => {
    const url = "https://example.com/twilio/sms/inbound";
    const params = { Body: "Hello", From: "+14165550123", To: "+14165550000" };
    const signature = sign(url, params);

    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: signature, url, params })).toBe(true);
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: `${signature}tampered`, url, params })).toBe(false);
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: "short", url, params })).toBe(false);
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: signature, url, params: { ...params, Body: "Changed" } })).toBe(false);
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: null, url, params })).toBe(false);
    expect(validateTwilioSignature({ authToken: undefined, signatureHeader: signature, url, params })).toBe(false);
  });

  it("matches Twilio's official signature test vector", () => {
    // From Twilio's webhook security reference.
    const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
    const params = {
      CallSid: "CA1234567890ABCDE",
      Caller: "+14158675309",
      Digits: "1234",
      From: "+14158675309",
      To: "+18005551212",
    };
    expect(validateTwilioSignature({
      authToken: "12345",
      signatureHeader: "RSOYDt4T1cUTdK1PDd93/VVr8B8=",
      url,
      params,
    })).toBe(true);
  });

  it("handles empty params, unicode values, standard ports, and invalid URLs", () => {
    const url = "https://example.com/twilio/voice";
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: sign(url, {}), url, params: {} })).toBe(true);

    const unicodeParams = { Body: "Café — rendez-vous à 15h 🦷", From: "+33123456789" };
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: sign(url, unicodeParams), url, params: unicodeParams })).toBe(true);

    const signedWithPort = sign("https://example.com:443/twilio/voice", unicodeParams);
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: signedWithPort, url, params: unicodeParams })).toBe(true);

    const httpUrl = "http://example.com/twilio/voice?foo=1";
    const signedHttpWithPort = sign("http://example.com:80/twilio/voice?foo=1", unicodeParams);
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: signedHttpWithPort, url: httpUrl, params: unicodeParams })).toBe(true);

    const userInfoUrl = "https://alice:demo@example.com/twilio/voice?foo=1";
    const signedUserInfoWithPort = sign("https://alice:demo@example.com:443/twilio/voice?foo=1", unicodeParams);
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: signedUserInfoWithPort, url: userInfoUrl, params: unicodeParams })).toBe(true);

    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: sign(url, {}), url: "not a url", params: {} })).toBe(false);
  });

  it("validates public callbacks behind a proxy without dropping or trusting unsigned query values", () => {
    const endpoint = "https://staging.example.com/api/webhooks/twilio/status";
    const query = "?notificationId=abc&label=a%2Fb+test";
    const params = { MessageSid: "SMtest", MessageStatus: "delivered" };
    const signature = sign(`${endpoint}${query}`, params);
    const url = resolveTwilioWebhookUrl(`http://internal:3000/api/webhooks/twilio/status${query}`, endpoint);
    expect(url).toBe(endpoint + query);
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: signature, url, params })).toBe(true);
    const tampered = resolveTwilioWebhookUrl("http://internal:3000/api/webhooks/twilio/status?notificationId=other", endpoint);
    expect(validateTwilioSignature({ authToken: "auth-token", signatureHeader: signature, url: tampered, params })).toBe(false);
    expect(resolveTwilioWebhookUrl(endpoint, endpoint + "?notificationId=abc")).toBe(endpoint);
    expect(resolveTwilioWebhookUrl(endpoint + query)).toBe(endpoint + query);
  });
});
