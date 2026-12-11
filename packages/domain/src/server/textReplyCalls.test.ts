import { describe, expect, it } from "vitest";

import { CANCELLATION_REQUEST } from "@lobbystack/shared";

import { describeTextReplyCalls, TEXT_REPLY_CALLS_HEADING, TEXT_REPLY_CALLS_MAX, TEXT_REPLY_CALLS_MAX_CHARS, type TextReplyCall } from "./textReplyCalls";

const businessId = "business-a";
const contactId = "contact-a";
const now = new Date("2026-12-11T15:00:00Z");
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 60 * 60_000);

function call(overrides: Partial<TextReplyCall> & { summary?: string } = {}): TextReplyCall {
  const { summary, ...rest } = overrides;
  return { businessId, contactId, startedAt: hoursAgo(24), disposition: "caller_finished", outcome: summary ? { kind: "summary", summary } : null, followUps: [], ...rest };
}

const describe_ = (calls: TextReplyCall[], input: { contactId?: string | null; timezone?: string } = {}) =>
  describeTextReplyCalls({ businessId, contactId: input.contactId === undefined ? contactId : input.contactId, timezone: input.timezone ?? "UTC", now, calls });

describe("describeTextReplyCalls", () => {
  it("says nothing when no contact matched the number", () => {
    expect(describe_([call({ summary: "Asked about hours." })], { contactId: null })).toBeUndefined();
  });

  it("says nothing when the contact has no calls", () => {
    expect(describe_([])).toBeUndefined();
  });

  it("lists the calls newest first, under the heading, in the business's time zone", () => {
    const text = describe_([
      call({ startedAt: hoursAgo(72), summary: "Asked about prices." }),
      call({ startedAt: hoursAgo(20), summary: "Asked whether the clinic takes new patients." }),
    ], { timezone: "America/Toronto" });

    expect(text).toBe([
      TEXT_REPLY_CALLS_HEADING,
      "- Thu, Dec 10, 2:00 PM: Asked whether the clinic takes new patients.",
      "- Tue, Dec 8, 10:00 AM: Asked about prices.",
    ].join("\n"));
  });

  it("leaves out another contact's calls, another business's, and calls past the window", () => {
    const text = describe_([
      call({ summary: "Mine." }),
      call({ contactId: "contact-b", summary: "Another contact's." }),
      call({ contactId: null, summary: "No contact." }),
      call({ businessId: "business-b", summary: "Another business's." }),
      call({ startedAt: hoursAgo(31 * 24), summary: "Too old." }),
    ]);

    expect(text).toContain("Mine.");
    expect(text).not.toMatch(/Another|No contact|Too old/);
  });

  it(`keeps at most ${TEXT_REPLY_CALLS_MAX} calls and ${TEXT_REPLY_CALLS_MAX_CHARS} characters, dropping the oldest`, () => {
    const many = Array.from({ length: 12 }, (_, index) => call({ startedAt: hoursAgo(index + 1), summary: `Call ${index} ${"x".repeat(150)}` }));
    const text = describe_(many)!;
    const lines = text.split("\n").slice(1);

    expect(text.length).toBeLessThanOrEqual(TEXT_REPLY_CALLS_MAX_CHARS);
    expect(lines.length).toBeLessThanOrEqual(TEXT_REPLY_CALLS_MAX);
    expect(lines.map((line) => line.match(/Call (\d+)/)?.[1])).toEqual(lines.map((_, index) => String(index)));
  });

  it("clips a long summary to one line", () => {
    const text = describe_([call({ summary: `Asked about\nthe parking. ${"y".repeat(400)}` })])!;
    const line = text.split("\n")[1]!;

    expect(line).toContain("Asked about the parking.");
    expect(line.length).toBeLessThan(240);
    expect(line.endsWith("…")).toBe(true);
  });

  it("removes emails, phone numbers and codes a summary quotes", () => {
    const text = describe_([call({ summary: "Gave jane.doe@example.com and 416-555-0199 for a callback; read back code 4 8 2 1." })])!;

    expect(text).not.toMatch(/jane|example\.com|555|0199|4 8 2 1/);
    expect(text).toContain("Gave [removed] and [removed] for a callback; read back code [removed].");
  });

  it("names a booking without its service or time", () => {
    const text = describe_([call({ outcome: { kind: "booked", serviceName: "Root canal", startsAt: "2026-12-14T15:00:00Z" } })])!;

    expect(text).toContain("Booked an appointment.");
    expect(text).not.toMatch(/Root canal|Dec 14/);
  });

  it("says where each message or request from the call stands", () => {
    const text = describe_([call({
      outcome: { kind: "message_taking", summary: "Asked for a callback about a refund." },
      followUps: [{ request: null, status: "open" }, { request: CANCELLATION_REQUEST, status: "done" }],
    })]);

    expect(text).toContain("Asked for a callback about a refund. Message for the team: open. Cancellation request: handled.");
  });

  it("describes a call with no summary by how it ended", () => {
    expect(describe_([call({ outcome: { kind: "message_taking" } })])).toContain("Left a message for the team.");
    expect(describe_([call({ disposition: "transferred" })])).toContain("Transferred to the team.");
    expect(describe_([call({ disposition: "caller_hung_up" })])).toContain("No summary.");
  });
});
