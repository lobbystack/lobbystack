// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CallActionsSection, CallOutcomeSection, type CallActionView } from "./call-actions-section";

// Keys come back with their values, so a test can see which service or count a line names.
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string, values?: Record<string, unknown>) => values && Object.keys(values).length ? `${key} ${JSON.stringify(values)}` : key }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...props }: { href: string; children?: React.ReactNode }) => <a href={href} {...props}>{children}</a> }));
// The sheet is the appointments page's own; here it shows which appointment it opened.
vi.mock("@/components/appointment-details-sheet", () => ({ AppointmentDetailsSheet: ({ appointment, contactName }: { appointment?: { id: string }; contactName: string }) => appointment ? <div role="dialog">{`${appointment.id} ${contactName}`}</div> : null }));

afterEach(cleanup);

const appointment = { id: "appointment-1", startsAt: "2026-09-03T14:00:00Z", endsAt: "2026-09-03T14:30:00Z", timezone: "UTC", status: "confirmed", sourceChannel: "voice", calendarSyncState: "not_required", createdAt: "2026-09-01T12:02:00Z", staffId: "staff-1", contactName: "Ada", contactPhone: "+14165550142", contactEmail: null, serviceName: "Cut", staffName: "Sam", employeeName: null, serviceId: "service-1", notes: null, internalNotes: null };

const labels = () => screen.getAllByRole("listitem").map((item) => item.querySelector(".type-body")?.textContent);

describe("call outcome", () => {
  it("shows the outcome and the summary sentence, both masked", () => {
    render(<CallOutcomeSection outcome={{ kind: "booked", serviceName: "Cut", startsAt: "2026-09-03T14:00:00Z" }} summary="Booked a cut and asked about parking." />);
    expect(screen.getByRole("heading", { name: "detail.details.outcomeTitle" })).toBeTruthy();
    expect(screen.getByText(/^outcome\.booked/).className).toContain("ph-mask");
    expect(screen.getByText("Booked a cut and asked about parking.").className).toContain("ph-mask");
  });

  it("shows a summary outcome once", () => {
    render(<CallOutcomeSection outcome={{ kind: "summary", summary: "Asked for the opening hours." }} summary={null} />);
    expect(screen.getAllByText("Asked for the opening hours.")).toHaveLength(1);
    expect(document.querySelector("[data-slot='call-insights']")).toBeNull();
  });

  it("renders intent, sentiment shift, masked key facts, and read-only masked next steps", () => {
    render(
      <CallOutcomeSection
        insights={{
          intent: "problem_or_complaint",
          keyFacts: ["Boiler stopped heating last night", "Prefers a morning visit"],
          nextSteps: ["Call back with an arrival window"],
          sentimentStart: "negative",
          sentimentEnd: "neutral",
        }}
        outcome={{ kind: "summary", summary: "Reported a broken boiler." }}
        summary={null}
      />,
    );
    expect(screen.getByText("detail.insights.intent.problem_or_complaint").getAttribute("data-slot")).toBe("call-intent");
    const sentiment = screen.getByText("detail.insights.sentiment.negative_neutral");
    expect(sentiment.getAttribute("data-slot")).toBe("status");
    expect(sentiment.getAttribute("data-variant")).toBe("neutral");
    expect(screen.getByRole("heading", { name: "detail.insights.keyFactsTitle" })).toBeTruthy();
    expect(screen.getByText("Boiler stopped heating last night").className).toContain("ph-mask");
    expect(screen.getByText("Prefers a morning visit").className).toContain("ph-mask");
    expect(screen.getByRole("heading", { name: "detail.insights.nextStepsTitle" })).toBeTruthy();
    expect(screen.getByText("Call back with an arrival window").className).toContain("ph-mask");
    // Next steps are read-only: no checkboxes or Mark done buttons.
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("omits empty key facts and next steps lists while keeping intent and sentiment", () => {
    render(
      <CallOutcomeSection
        insights={{
          intent: "hours_or_location",
          keyFacts: [],
          nextSteps: [],
          sentimentStart: "neutral",
          sentimentEnd: "positive",
        }}
        outcome={{ kind: "summary", summary: "Asked about Friday hours." }}
        summary={null}
      />,
    );
    expect(screen.getByText("detail.insights.intent.hours_or_location")).toBeTruthy();
    expect(screen.getByText("detail.insights.sentiment.neutral_positive").getAttribute("data-variant")).toBe("success");
    expect(screen.queryByRole("heading", { name: "detail.insights.keyFactsTitle" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "detail.insights.nextStepsTitle" })).toBeNull();
  });
});

describe("what the agent did", () => {
  it("shows an empty state for a call where the agent did nothing", () => {
    render(<CallActionsSection actions={[]} />);
    expect(screen.getByRole("heading", { name: "detail.actions.title" })).toBeTruthy();
    expect(screen.getByText("detail.actions.empty").closest("[data-slot='empty-state']")).toBeTruthy();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("lists each action in order with its result", () => {
    const actions: CallActionView[] = [
      { kind: "appointment", change: "booked", at: "2026-09-01T12:02:00Z", serviceName: "Cut", startsAt: "2026-09-03T14:00:00Z", appointment },
      { kind: "appointment", change: "cancelled", at: "2026-09-01T12:03:00Z", serviceName: null, startsAt: null, appointment: null },
      { kind: "message", at: "2026-09-01T12:04:00Z", inboxItemId: "item-1", status: "open" },
      { kind: "request", request: "reschedule", at: "2026-09-01T12:04:30Z", inboxItemId: "item-2", status: "open", appointment: null },
      { kind: "text", text: "booking_confirmation", at: "2026-09-01T12:05:00Z", status: "delivered", appointmentId: "appointment-1" },
      { kind: "verification_code", at: "2026-09-01T12:01:00Z", count: 2 },
      { kind: "transfer", at: null, result: "busy" },
    ];
    render(<CallActionsSection actions={actions} />);
    expect(labels()).toEqual([
      'detail.actions.appointment.booked {"service":"Cut"}',
      'detail.actions.appointment.cancelled {"service":"outcome.genericService"}',
      "detail.actions.message",
      "detail.actions.request.reschedule",
      "detail.actions.text.booking_confirmation",
      'detail.actions.verificationCode {"count":2}',
      "detail.actions.transfer",
    ]);
    for (const status of ["detail.actions.followUpStatus.open", "detail.actions.textStatus.delivered", "detail.actions.transferResult.busy"]) expect(screen.getByText(status)).toBeTruthy();
  });

  it("opens the appointment an action changed in the appointments page's sheet", async () => {
    render(<CallActionsSection actions={[{ kind: "appointment", change: "booked", at: "2026-09-01T12:02:00Z", serviceName: "Cut", startsAt: appointment.startsAt, appointment }]} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "detail.actions.viewAppointment" }));
    expect(screen.getByRole("dialog").textContent).toBe("appointment-1 Ada");
  });

  it("offers no link for an appointment that no longer exists", () => {
    render(<CallActionsSection actions={[{ kind: "appointment", change: "booked", at: null, serviceName: "Cut", startsAt: appointment.startsAt, appointment: null }]} />);
    expect(screen.queryByRole("button", { name: "detail.actions.viewAppointment" })).toBeNull();
  });

  it("links an open question to Knowledge, masks it, and shows an answered one's status", () => {
    render(<CallActionsSection actions={[
      { kind: "question", at: "2026-09-01T12:02:00Z", questionId: "question-1", question: "Do you have parking?", status: "open" },
      { kind: "question", at: "2026-09-01T12:03:00Z", questionId: "question-2", question: "Do you sell gift cards?", status: "answered" },
    ]} />);
    expect(screen.getByRole("link", { name: "detail.actions.answerQuestion" }).getAttribute("href")).toBe("/business/knowledge");
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByText("Do you have parking?").className).toContain("ph-mask");
    expect(screen.getByText("detail.actions.questionStatus.answered")).toBeTruthy();
  });
});
