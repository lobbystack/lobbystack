import {
  bookForCaller,
  cancelForCaller,
  employeeDoesService,
  findOpenings,
  getSmsConsentOnFile,
  issueAppointmentChangeOtp,
  lookupCallerAppointments,
  requestCancellationForCaller,
  requestRescheduleForCaller,
  recordTextConsentForCaller,
  recordUnansweredQuestion,
  requestTeamForWidgetChat,
  requestWebCallPhoneCode,
  rescheduleForCaller,
  resolveEmployee,
  searchAgentKnowledge,
  takeMessageForStaff,
  verifyCallerChangeCode,
  verifyCallerChangePasscode,
  verifyCallerForChange,
  verifyWebCallPhoneCode,
  webCallPhoneConfirmed,
  type DomainContext,
  type SmsConsentOnFile,
  type UnavailableReason,
} from "@lobbystack/domain";
import { canTextNumber, isBusinessOpen, isTransferPermitted, isWrittenChannel, normalizeRuntimeLocale, runtimeLocaleName, type BusinessContextSnapshot, type RuntimeLocale } from "@lobbystack/shared";
import { tool, type ModelMessage, type ToolSet } from "ai";
import { DateTime } from "luxon";
import { z } from "zod";

import { serviceFacts, upcomingClosures, weeklyHours } from "./businessFacts";
import { agentCapabilities, emailCheck, offersWebsiteTexts, type ToolName } from "./capabilities";

/** Where the conversation happens. Phone calls know the caller's number. */
export type AgentChannel = "voice" | "web_voice" | "web_chat" | "instagram" | "sms";

/**
 * What came of a PIN the caller typed on the keypad. "accepted" verifies the
 * change; "retry" means it didn't match and the caller can type it again;
 * "failed" means the change can't be verified on this call.
 */
export type KeypadPasscodeOutcome = {
  status: "accepted" | "retry" | "failed";
  /** Tries left on this call, when the caller can try again. */
  attemptsLeft?: number;
  /** Why the PIN wasn't accepted, as plain facts. */
  reason?: string;
  /** What the next request's agent sees, with the ids it needs to make the change. */
  result: object;
};

/** Checks the digits the caller typed. Only the call controller sees them. */
export type KeypadPasscodeCheck = (passcode: string) => Promise<KeypadPasscodeOutcome>;

/** Live-call controls the agent can use. Only phone calls provide them. */
export type CallControl = {
  /**
   * Phone calls only. Resolves true once the transfer is reserved: the call is
   * referred after the agent has announced it. Resolves false when the
   * transfer can't start, for example the plan is out of transfer attempts.
   */
  transfer?(destination: string): Promise<boolean>;
  hangup(reason: "caller_finished" | "spam" | "abuse"): Promise<void>;
  /**
   * Phone calls only. Starts taking a PIN on the keypad: the digits the caller
   * types next go to `check`, never to the transcript or the agent, and the
   * voice model hears the outcome. Resolves false when the call can't take
   * one, for example because it's ending.
   */
  collectPasscode?(check: KeypadPasscodeCheck): Promise<boolean>;
};

export type AgentToolContext = {
  domain: DomainContext;
  snapshot: BusinessContextSnapshot;
  channel: AgentChannel;
  /** Verified caller ID on phone calls. Never set from what a visitor types, or from a text's sender, which can be spoofed. */
  callerPhone?: string;
  callId?: string;
  conversationId?: string;
  callControl?: CallControl;
  /** Prospect demos only answer questions and take messages: no booking, no transfers. */
  intakeOnly?: boolean;
  /** The caller bounced back from a recent transfer or SIP forwarding loop, so transfers stay off for this call. */
  transferReturned?: boolean;
  /**
   * A chat in the dashboard's test window: the agent answers as on the website
   * but keeps only the read-only tools, so nothing it says changes anything.
   */
  testChat?: boolean;
  /**
   * Website chats whose widget has live chat on: the visitor can ask for
   * someone from the team to join. `locale` is the chat's language, for what
   * the agent says if nobody joins in time. `onTeamRequested` hears
   * when the team was asked.
   */
  liveChat?: { locale: RuntimeLocale; onTeamRequested?: () => void };
  /**
   * Replaces these domain calls. Only the voice eval passes any, since its
   * tools have no database: open times, booking, and the code a website
   * caller reads back.
   */
  standIns?: AgentStandIns;
};

/** The domain calls the voice eval can stand in for. */
export type AgentStandIns = Partial<{ findOpenings: typeof findOpenings; bookForCaller: typeof bookForCaller; requestWebCallPhoneCode: typeof requestWebCallPhoneCode; verifyWebCallPhoneCode: typeof verifyWebCallPhoneCode; webCallPhoneConfirmed: typeof webCallPhoneConfirmed; requestCancellationForCaller: typeof requestCancellationForCaller; requestRescheduleForCaller: typeof requestRescheduleForCaller }>;

type KnowledgeMatch = { title: string; text: string };

const phone = z.string().describe("Phone number in E.164 format, for example +14165550134.");

type NoOpeningsReason = UnavailableReason | "no_times_left";

const TAKE_REQUEST = "Offer to take a message with the caller's name, number and preferred time so the team can book it.";
const UNKNOWN_SERVICE = "Service is not available. Check the service name with getBusinessServices.";

/**
 * Why a time or a day can't be booked, in plain facts, then the next step.
 * Only "taken" means someone else has the time; the agent must not say a time
 * is booked for any other reason.
 */
export const UNAVAILABLE_TOOL_MESSAGES: Record<NoOpeningsReason, string> = {
  no_hours: `Appointments can't be booked automatically yet: the business hasn't set its opening hours. Don't offer times or say any time is taken. ${TAKE_REQUEST}`,
  closed_day: "The business is closed that day. Offer a day it's open; getBusinessHours lists the opening hours.",
  outside_hours: "That time is outside the business's opening hours. Offer a time inside them; getBusinessHours lists the opening hours.",
  closure: "The business is closed then for a planned closure. Offer another day.",
  no_staff: `No staff member takes bookings for this service, so it can't be booked automatically. ${TAKE_REQUEST}`,
  calendar_not_synced: `The business's calendar hasn't synced recently, so times can't be confirmed right now. Don't say the time is taken. ${TAKE_REQUEST}`,
  taken: "That time is already booked. Offer another opening.",
  no_times_left: "No start times are left that day. Offer another day.",
};

const DAY_UNAVAILABLE: Partial<Record<NoOpeningsReason, string>> = {
  // Only the first time was checked, so don't say the whole day is booked.
  taken: "No times are free that day. Offer another day.",
  outside_hours: "The service doesn't fit inside the opening hours that day. Offer another day.",
};

/** The entry of an employee's time off that covers a day (YYYY-MM-DD), if any. */
function timeOffOn(timeOff: Array<{ startsOn: string; endsOn: string }>, day: string) {
  return timeOff.find((entry) => entry.startsOn <= day && day <= entry.endsOn);
}

const isReason = (value: unknown): value is NoOpeningsReason => typeof value === "string" && value in UNAVAILABLE_TOOL_MESSAGES;

/**
 * The city a time zone is named after: "America/Toronto" is Toronto. UTC and
 * Etc/GMT+5 name none, and Etc/GMT+5 is five hours behind GMT, not ahead.
 */
export function zoneCity(timezone: string): string | undefined {
  const [region, ...place] = timezone.split("/");
  return place.length && region !== "Etc" ? place.at(-1)!.replace(/_/g, " ") : undefined;
}

const OFFERINGS_QUERY = "What does the business do and offer: services, products and prices";

/**
 * How the latest searchKnowledge since the person's last message went, if the
 * model made one: "empty" saved the question already, and "failed" says
 * nothing about what the business's knowledge covers. Other tools in between
 * don't change which question the save is about.
 */
function latestSearch(messages: readonly ModelMessage[]): "empty" | "failed" | "found" | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") return undefined;
    if (message.role !== "tool") continue;
    let result: "empty" | "failed" | "found" | undefined;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.toolName !== "searchKnowledge") continue;
      const outcome = part.output.type === "json" ? (part.output.value as { outcome?: unknown } | null)?.outcome : "unavailable";
      if (outcome === "unavailable") return "failed";
      if (outcome === "empty") result = "empty";
      else result ??= "found";
    }
    if (result) return result;
  }
  return undefined;
}

function lastUserMessage(messages: readonly ModelMessage[]): ModelMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) if (messages[index]!.role === "user") return messages[index];
  return undefined;
}

/**
 * Whether a tool already put a question on the list since the person's last
 * message: a search that found nothing, or a save.
 */
function savedSinceLastMessage(messages: readonly ModelMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") return false;
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.output.type !== "json") continue;
      const value = part.output.value as { outcome?: unknown; ok?: unknown } | null;
      if (part.toolName === "searchKnowledge" ? value?.outcome === "empty" : part.toolName === "saveUnansweredQuestion" && value?.ok === true) return true;
    }
  }
  return false;
}

export const SEARCH_KNOWLEDGE_DESCRIPTION = "Look up any business-specific fact not in your instructions: prices, policies, parking, payment methods, what to bring, and so on. Never guess. Make the query self-contained. Put a translation in restatements in the same call rather than searching again.";

/** The searchKnowledge tool's input. Every phrasing is searched at once, so restatements add no step to a call. */
export const searchKnowledgeInput = z.object({
  query: z.string().describe("The question, self-contained, in the caller's words and language."),
  restatements: z.array(z.string()).max(2).optional().describe("The question translated, searched with it: into the business's language when the caller spoke another one, and into English when the caller didn't speak English. Leave it out when the caller spoke English and the business's language is English."),
});

/** The language the team reads what the agent writes for it, whatever language the caller spoke. */
export function teamLanguage(snapshot: BusinessContextSnapshot): string {
  return runtimeLocaleName(normalizeRuntimeLocale(snapshot.teamLocale ?? snapshot.defaultLocale));
}

/**
 * Puts a question the agent couldn't answer on the business's list of
 * questions to answer. In the background: the reply never waits for it, and a
 * failed save only logs. Prospect demos and test chats aren't the business's
 * callers, so they're skipped.
 */
export function unansweredQuestionRecorder(context: AgentToolContext): (question: string) => void {
  const { domain, snapshot, channel } = context;
  return (question) => {
    if (context.intakeOnly || context.testChat || !question.trim()) return;
    void Promise.resolve()
      .then(() => recordUnansweredQuestion(domain, {
        businessId: snapshot.businessId,
        question: question.trim(),
        channel,
        ...(context.callId ? { callId: context.callId } : {}),
        ...(context.conversationId ? { conversationId: context.conversationId } : {}),
      }))
      .catch((error: unknown) => console.warn("[knowledge] couldn't save an unanswered question", error instanceof Error ? error.message : error));
  };
}

/**
 * savesInAnswer: the agent's structured answer carries the question its
 * information doesn't answer (live calls), and the call saves that, so a
 * search that finds nothing saves nothing on its own. An answer from the
 * profile after an empty search used to put an answered question on the list.
 */
export function createAgentTools(context: AgentToolContext, options: { savesInAnswer?: boolean } = {}): ToolSet {
  const { domain, snapshot } = context;
  const businessId = snapshot.businessId;
  // A projected snapshot names its agent. A flat one is the default agent.
  const agent = snapshot.agentId ? { agentId: snapshot.agentId } : {};
  const timezone = snapshot.timezone;
  const channel = context.channel;
  const forTeam = `Write it in ${teamLanguage(snapshot)}, even when the caller spoke another language.`;
  const standIns = context.standIns ?? {};
  // capabilities.ts decides which tools this conversation gets.
  const { tools: offeredTools, callerTextable } = agentCapabilities(snapshot, context);
  const offered = (name: ToolName) => offeredTools.includes(name);
  // The team answers an Instagram or text message in the same thread, so it needs no other contact.
  const inThread = (channel === "instagram" || channel === "sms") && Boolean(context.conversationId);
  // A phone call's own number counts as the phone number.
  const messageContact = "an email or a phone number";
  // On a call the caller spells their email and hears it back; in a chat or a text they typed it.
  const voice = !isWrittenChannel(channel);
  // In text transcripts of a message handed over before GPT-Live read the
  // email back, takeMessage saved it unconfirmed in 2 of 3 runs when this
  // said only "spelled and confirmed", and in none of 6 with the second
  // sentence. An email already read back still saved at once, 6 of 6.
  const confirmedEmail = voice ? "The email the caller spelled, once the conversation shows it read back to them and the caller saying it's right. Until then, save nothing: spell it out in your answer and ask the caller to confirm it." : "The email the person typed.";
  // A request to cancel or move an appointment saved an unconfirmed email
  // anyway, in 6 of 9 runs. So on a call the agent says whether the caller
  // confirmed it, and the request waits until they have: none of 9 after,
  // and an email already read back saved at once, 9 of 9.
  const confirmedEmailField = voice ? { callbackEmailConfirmed: z.boolean().optional().describe("Whether the conversation shows callbackEmail read back to the caller and the caller saying it's right.") } : {};
  const unconfirmedEmail = (input: { callbackEmail?: string | undefined; callbackEmailConfirmed?: unknown }) => voice && input.callbackEmail?.trim() && input.callbackEmailConfirmed !== true
    ? { ok: false as const, reason: `Not saved yet: read the email back to the caller letter by letter (${input.callbackEmail.trim()}) and save the request once they say it's right.` }
    : undefined;
  const withConsentOnFile = <T extends object>(result: T & { smsConsentOnFile?: SmsConsentOnFile }) => {
    const { smsConsentOnFile, ...rest } = result;
    return callerTextable && smsConsentOnFile ? { ...rest, smsConsentOnFile } : rest;
  };
  // Each delegation starts fresh, so the agent often books or moves to a time
  // it only saw in the conversation. Read a time without an offset in the
  // business's timezone; the server's own timezone would shift it.
  const startTime = (value: string) => {
    const start = DateTime.fromISO(value, { zone: timezone });
    if (!start.isValid) return { ok: false as const, reason: "Give startsAt as YYYY-MM-DDTHH:mm in the business's timezone." };
    if (start <= DateTime.now()) return { ok: false as const, reason: "That time has already passed. Offer a later time." };
    return { ok: true as const, startsAt: start.toISO()! };
  };
  // The agent answering searches its own sources and the shared ones still on
  // for it, then the entries its snapshot holds, as v1's knowledge search does.
  async function searchKnowledge(query: string, restatements: readonly string[] = []): Promise<{ outcome: string; matches: KnowledgeMatch[] }> {
    // Written conversations rerank the results; a caller on a call can't wait for it.
    const result = await searchAgentKnowledge(domain, { businessId, query, restatements, agentId: snapshot.agentId ?? null, entries: snapshot.knowledgeSnippets ?? [], rerank: !voice, ...(context.callId ? { callId: context.callId } : {}) });
    return { outcome: result.outcome, matches: result.matches.map(({ title, text }) => ({ title, text })) };
  }

  const recordKnowledgeMiss = unansweredQuestionRecorder(context);
  // One unanswered question per request. After an empty search, a second
  // search in other words, or a save, put the same question on the list
  // twice. A request runs from the person's latest message in a chat, or from
  // the delegation's prompt on a call. Searches in the same step don't see
  // each other's results, so the request's user message also marks a save:
  // every step passes the same message objects.
  const savedRequests = new WeakSet<object>();
  const saveOncePerRequest = (messages: readonly ModelMessage[], question: string) => {
    const request = lastUserMessage(messages);
    if (savedSinceLastMessage(messages) || (request && savedRequests.has(request))) return;
    if (request) savedRequests.add(request);
    recordKnowledgeMiss(question);
  };

  const tools: ToolSet = {
    getBusinessHours: tool({
      description: "Get the business's weekly opening hours, upcoming closures, and whether it is open right now.",
      inputSchema: z.object({}),
      execute: async () => {
        const now = DateTime.now().setZone(timezone);
        const minutesNow = now.hour * 60 + now.minute;
        const today = now.weekday % 7;
        const openNow = snapshot.hours.some((window) => window.dayOfWeek === today && minutesNow >= window.openMinutes && minutesNow < window.closeMinutes)
          && !snapshot.closures.some((closure) => now >= DateTime.fromISO(closure.startsAt) && now < DateTime.fromISO(closure.endsAt));
        return {
          timezone,
          now: now.toFormat("cccc h:mm a"),
          openNow,
          configured: snapshot.hours.length > 0,
          weekly: weeklyHours(snapshot),
          // Local times with an offset, like `now` and `weekly`; the snapshot stores UTC.
          upcomingClosures: upcomingClosures(snapshot, now).map((closure) => ({
            ...closure,
            from: DateTime.fromISO(closure.from, { zone: timezone }).toISO()!,
            to: DateTime.fromISO(closure.to, { zone: timezone }).toISO()!,
          })),
        };
      },
    }),

    getBusinessServices: tool({
      description: "List the services and price-only items the business offers, with duration when bookable, price and a short description. Items with bookable set to false can be quoted, never booked. When the business lists none, it returns what the knowledge base says the business offers.",
      inputSchema: z.object({}),
      execute: async () => {
        const services = serviceFacts(snapshot);
        // Without a services list, "what do you offer" is answered from the
        // business's documents and website, in this same tool call.
        return services.length ? { services } : { services, knowledge: await searchKnowledge(OFFERINGS_QUERY) };
      },
    }),

    searchKnowledge: tool({
      description: SEARCH_KNOWLEDGE_DESCRIPTION,
      inputSchema: searchKnowledgeInput,
      execute: async ({ query, restatements }, { messages }) => {
        const result = await searchKnowledge(query, restatements);
        // "empty" means the search ran and found nothing; "unavailable" is our failure, not a gap in the knowledge.
        if (result.outcome === "empty" && !options.savesInAnswer) saveOncePerRequest(messages, query);
        return result;
      },
    }),

    // Search nearly always finds passages, so it can't tell when none of them
    // answers. The agent can: on LobbyStack's own calls it told callers it
    // didn't have the detail, and nothing reached the list. Once it has saved,
    // the agent writes its reply, with the part of the answer it has.
    saveUnansweredQuestion: tool({
      description: "Put a question about the business on the business's list of unanswered questions, so the team can add the answer. Use it when you tell the person the business's information doesn't answer what they asked, for that part only. Not for anything you answered, fully or by a plain conclusion from a fact, not for a general question or a request outside the business, and not when a tool failed.",
      inputSchema: z.object({ question: z.string().describe(`The unanswered question, self-contained and short, as the caller would ask it. ${forTeam}`) }),
      execute: async ({ question }, { messages }) => {
        const search = latestSearch(messages);
        // Without a search, the agent judged from the profile alone.
        if (search === undefined) return { ok: false as const, reason: "Not saved: search for it with searchKnowledge first. Save it only if what the search finds doesn't answer it." };
        if (search === "failed") return { ok: false as const, reason: "Not saved: the search failed, so it isn't known whether the business's information answers this. Say you can't check that right now." };
        // Does nothing when a search in this request found nothing: that
        // search saved the question already, in its own words.
        saveOncePerRequest(messages, question);
        return { ok: true as const };
      },
    }),

    takeMessage: tool({
      // A question it couldn't answer used to be a reason listed here, so the
      // agent took a message for it and the question never reached the
      // business's list of unanswered questions.
      description: `Save a message for the team to follow up on: a callback request or anything the caller wants passed on. It needs ${messageContact}. Save it as soon as the caller agrees and gives one, not at the end of the conversation.${offered("saveUnansweredQuestion") ? " A message doesn't put a question you couldn't answer on the list of unanswered questions: save that question with saveUnansweredQuestion before you offer a message." : ""}`,
      inputSchema: z.object({
        message: z.string().describe(`What the caller needs, summarized for staff. ${forTeam}`),
        callerName: z.string().optional(),
        callbackPhone: phone.optional(),
        callbackEmail: z.email().optional().describe(confirmedEmail),
        urgency: z.enum(["low", "normal", "urgent"]).optional(),
        callbackWindow: z.string().optional().describe("When the caller prefers to be called back, in their words."),
      }),
      execute: async (input) => {
        const callbackPhone = input.callbackPhone?.trim() || context.callerPhone;
        const callbackEmail = input.callbackEmail?.trim();
        if (!callbackPhone && !callbackEmail && !inThread) return { ok: false as const, reason: `Not saved: a message needs ${messageContact}. Ask the caller for one.` };
        return await takeMessageForStaff(domain, {
          businessId,
          ...agent,
          message: input.message,
          channel,
          ...(callbackPhone ? { callbackPhone } : {}),
          ...(callbackEmail ? { callbackEmail } : {}),
          ...(input.callerName ? { callerName: input.callerName } : {}),
          ...(input.urgency ? { urgency: input.urgency } : {}),
          ...(input.callbackWindow ? { callbackWindow: input.callbackWindow } : {}),
          ...(context.callId ? { callId: context.callId } : {}),
          ...(context.conversationId ? { conversationId: context.conversationId } : {}),
        });
      },
    }),
  };
  if (!offered("saveUnansweredQuestion")) delete tools.saveUnansweredQuestion;
  if (!offered("takeMessage")) delete tools.takeMessage;

  if (offered("findAvailability")) {
    // A service a calendar event type books: the calendar decides its times and who takes it.
    const serviceNamed = (name: string) => {
      const key = name.trim().toLocaleLowerCase();
      return snapshot.services.find((service) => service.name.trim().toLocaleLowerCase() === key || Object.values(service.localizedNames ?? {}).some((localized) => localized?.trim().toLocaleLowerCase() === key));
    };
    // A website caller has no phone on record, and a meeting link comes by email, so these bookings need one.
    const onWebsite = channel === "web_voice" || channel === "web_chat";
    // A website caller who wants a text confirmation gives a number and answers the texting question.
    const websiteTexts = offersWebsiteTexts(snapshot, context);
    const employeeName = z.string().optional().describe("Only when the caller asked for a specific employee: that employee's name. Leave it out to book whoever is available first.");
    // The staff member a requested employee books under, or why they can't take this booking.
    const employeeFor = async (name: string | undefined, serviceName: string, day: string | undefined) => {
      if (!name?.trim()) return { ok: true as const };
      const match = await resolveEmployee(domain, { businessId, name });
      if (!match.ok) {
        return {
          ok: false as const,
          reason: match.employees.length
            ? `No single employee matches "${name}". The employees are: ${match.employees.join(", ")}. Ask the caller which one they mean.`
            : "This business doesn't book with specific employees. Leave employeeName out.",
        };
      }
      const off = day ? timeOffOn(match.timeOff, day) : undefined;
      if (off) {
        const back = DateTime.fromISO(off.endsOn).plus({ days: 1 }).toFormat("cccc, LLLL d");
        return {
          ok: false as const,
          reason: `${match.name} is off from ${DateTime.fromISO(off.startsOn).toFormat("cccc, LLLL d")} to ${DateTime.fromISO(off.endsOn).toFormat("cccc, LLLL d")}, so they can't be booked that day. Tell the caller, then offer ${match.name} from ${back} on, or another employee or whoever is available first on the day they wanted.`,
        };
      }
      const check = await employeeDoesService(domain, { businessId, staffId: match.staffId, serviceName });
      if (!check.does) {
        const offers = match.services.length ? `${match.name} does: ${match.services.join(", ")}.` : `${match.name} takes no bookings right now.`;
        return {
          ok: false as const,
          reason: `${match.name} doesn't do ${check.serviceName}, so it can't be booked with them. ${offers} Tell the caller, then offer ${check.serviceName} with an employee who does it or whoever is available first${match.services.length ? `, or one of ${match.name}'s services` : ""}.`,
        };
      }
      return { ok: true as const, staffId: match.staffId, employeeName: match.name };
    };
    tools.findAvailability = tool({
      description: "Find open appointment times for one service on one date. It returns a few of them, and moreOpenings counts the others open that day, so never say the times listed are the only ones. For a part of the day or another time, call it again with preferredTime. Never state availability without calling this. Don't use it to recheck a time the caller already accepted; bookAppointment checks that.",
      inputSchema: z.object({
        serviceName: z.string().describe("One of the business's services."),
        date: z.string().describe("Date as YYYY-MM-DD in the business's timezone."),
        preferredTime: z.string().optional().describe("Preferred start time as HH:mm (24-hour)."),
        employeeName,
      }),
      execute: async ({ serviceName, date, preferredTime, employeeName: requested }) => {
        const employee = serviceNamed(serviceName)?.calendarLinked ? { ok: true as const } : await employeeFor(requested, serviceName, date);
        if (!employee.ok) return employee;
        const [hour, minute] = (preferredTime ?? "").split(":").map(Number);
        const callerPhone = callerTextable ? context.callerPhone : undefined;
        const [result, smsConsentOnFile] = await Promise.all([
          (standIns.findOpenings ?? findOpenings)(domain, {
            businessId,
            serviceName,
            date,
            ...(Number.isFinite(hour) ? { preferredHour24: hour, preferredMinute: Number.isFinite(minute) ? minute : 0 } : {}),
            ...(context.callId ? { callId: context.callId } : {}),
            ...(employee.staffId ? { staffId: employee.staffId } : {}),
          }),
          // The caller's answer on file, so the agent asks about texts only once.
          callerPhone ? getSmsConsentOnFile(domain, { businessId, phone: callerPhone }).catch(() => undefined) : undefined,
        ]);
        if (!result.ok) return { ok: false, reason: UNKNOWN_SERVICE };
        // A website visitor can be anywhere, so their times name the city of the business's time zone.
        const city = onWebsite ? zoneCity(result.timezone) : undefined;
        const openings = city ? result.openings.map((opening) => ({ ...opening, displayTime: `${opening.displayTime} ${city} time` })) : result.openings;
        const withEmployee = employee.employeeName ? { ...result, openings, employeeName: employee.employeeName } : { ...result, openings };
        const answer = smsConsentOnFile ? { ...withEmployee, smsConsentOnFile } : withEmployee;
        // An empty day says why, so the agent doesn't call it fully booked when it isn't.
        if (answer.openings.length || !answer.reason) return answer;
        return { ...answer, reason: DAY_UNAVAILABLE[answer.reason] ?? UNAVAILABLE_TOOL_MESSAGES[answer.reason] };
      },
    });
    tools.bookAppointment = tool({
      description: "Book an appointment once the caller accepts a time you offered. It checks the time is still open, so don't call findAvailability again first.",
      inputSchema: z.object({
        serviceName: z.string(),
        startsAt: z.string().describe("A startsAt value from findAvailability, or the accepted time as YYYY-MM-DDTHH:mm in the business's timezone."),
        contactName: z.string().optional().describe("The caller's name. Required to book."),
        contactPhone: phone.optional().describe(websiteTexts ? "Only when the caller wants a text confirmation and gave their number." : onWebsite ? "Only when the caller gives one." : "Required when the caller's number isn't already known."),
        ...(websiteTexts ? { textConsent: z.enum(["agreed", "declined"]).optional().describe("The caller's answer to the texting question, asked once they gave a number for a text confirmation.") } : {}),
        contactEmail: z.email().optional().describe(`${confirmedEmail} Required on a website conversation and for a service with a meeting link.`),
        employeeName,
      }),
      execute: async (input) => {
        const contactPhone = input.contactPhone?.trim() || context.callerPhone;
        const contactEmail = input.contactEmail?.trim();
        const contactName = input.contactName?.trim();
        const textConsent = websiteTexts ? (input as { textConsent?: "agreed" | "declined" }).textConsent : undefined;
        const service = serviceNamed(input.serviceName);
        if (!contactName) return { ok: false, reason: "Ask for the caller's name before booking." };
        if (!contactEmail && (onWebsite || service?.meetingLink)) return { ok: false, reason: `Not booked: ${service?.meetingLink ? "the meeting link" : "the confirmation"} comes by email. Ask for the caller's email, ${emailCheck(voice)}, and book once they confirm it.` };
        if (!contactPhone && !contactEmail) return { ok: false, reason: "Ask for a phone number before booking." };
        const employee = service?.calendarLinked ? { ok: true as const } : await employeeFor(input.employeeName, input.serviceName, DateTime.fromISO(input.startsAt, { zone: timezone }).toISODate() ?? undefined);
        if (!employee.ok) return employee;
        const start = startTime(input.startsAt);
        if (!start.ok) return start;
        // A yes to texts counts only for a number the caller proved is theirs by reading back its code.
        if (textConsent === "agreed" && input.contactPhone?.trim() && !(context.callId && await (standIns.webCallPhoneConfirmed ?? webCallPhoneConfirmed)(domain, { businessId, callId: context.callId, phone: input.contactPhone.trim() }).catch(() => false))) {
          return { ok: false, reason: "Not booked yet: that number isn't confirmed. Call sendTextCode with it and have the caller read back the code with checkTextCode, then book again. If they can't, book without contactPhone and textConsent, and say the confirmation comes by email." };
        }
        // A repeated request returns the booking it already made, found only
        // by the call's own number or the call itself.
        let booked: Awaited<ReturnType<typeof bookForCaller>>;
        try {
          booked = await (standIns.bookForCaller ?? bookForCaller)(domain, {
            businessId,
            service: { name: input.serviceName },
            startsAt: start.startsAt,
            timezone,
            ...(contactPhone ? { contactPhone } : {}),
            ...(contactEmail ? { contactEmail } : {}),
            contactName,
            channel,
            ...(context.callerPhone ? { callerPhone: context.callerPhone } : {}),
            ...(context.callId ? { callId: context.callId } : {}),
            ...(employee.staffId ? { preferredStaffId: employee.staffId } : {}),
            ...(textConsent && contactPhone ? { smsConsent: textConsent } : {}),
          });
        } catch {
          return { ok: false, reason: "The booking could not be completed." };
        }
        if (!booked.ok) return { ok: false, reason: booked.reason === "unknown_service" ? UNKNOWN_SERVICE : UNAVAILABLE_TOOL_MESSAGES[booked.reason] };
        // The calendar emails its own confirmation and link to the caller's address.
        if (contactEmail && service?.calendarLinked) booked = { ...booked, emailConfirmation: `The calendar emails the confirmation${service.meetingLink ? " and the meeting link" : ""} to ${contactEmail}.` } as typeof booked;
        if (websiteTexts && contactPhone) {
          const texts = textConsent === "agreed" && canTextNumber(snapshot.contactChannels?.smsNumber, contactPhone);
          return { ...booked, textConfirmation: texts ? `The caller will get a text confirming the booking at ${contactPhone}.` : textConsent === "agreed" ? "This business can't text that number, so say the confirmation comes by email only." : "No text goes out for this booking: the caller didn't agree to texts." };
        }
        // An answer about texts on this call covers only the number calling.
        return callerTextable && contactPhone !== context.callerPhone
          ? { ...booked, textConfirmation: "This booking is under another number than the one calling. The caller's answer about texts doesn't cover it, so don't say texts will come for it." }
          : booked;
      },
    });
  }

  // Its own tool, so the answer counts whenever the caller gives it: GPT-Live
  // often asks about texts only after the booking or cancellation is done.
  const callId = context.callId;
  if (offered("recordTextPreference") && callId) {
    tools.recordTextPreference = tool({
      description: "Save the caller's answer as soon as they say whether they want texts about their appointments, before or after booking or cancelling. A yes to a time or to booking isn't a yes to texts.",
      inputSchema: z.object({ answer: z.enum(["agreed", "declined"]) }),
      execute: async ({ answer }) => {
        const onFile = await recordTextConsentForCaller(domain, { businessId, callId, callerPhone: context.callerPhone!, answer });
        if (!onFile) return { ok: false, reason: "The answer could not be saved." };
        const result = onFile === "subscribed" ? "Saved: the number calling will get texts about appointments booked under it." : onFile === "declined" ? "Saved: the number calling won't get texts about its appointments." : "This number opted out of texts, so it won't get any.";
        return { ok: true, smsConsentOnFile: onFile, result };
      },
    });
  }

  // A website caller gives the number to text, so it's confirmed with a code before it gets any.
  if (offered("sendTextCode") && offered("checkTextCode") && callId) {
    tools.sendTextCode = tool({
      description: "Text a 4-digit code to the number a website caller gave for a text confirmation, once they agreed to texts. Then ask them to read it to you and pass it to checkTextCode.",
      inputSchema: z.object({ phone }),
      execute: async ({ phone: number }) => {
        const sent = await (standIns.requestWebCallPhoneCode ?? requestWebCallPhoneCode)(domain, { businessId, callId, phone: number.trim() }).catch(() => null);
        if (!sent) return { ok: false, reason: "The code couldn't be sent. Book without contactPhone and textConsent, and say the confirmation comes by email." };
        if (sent.ok) return { ok: true, result: `A 4-digit code is on its way to ${number.trim()}. Don't book yet: tell the caller you've texted them a 4-digit code and ask them to read it to you. Then pass what they read to checkTextCode.` };
        const reasons: Record<typeof sent.reason, string> = {
          unknown_call: "The code couldn't be sent on this call.",
          cannot_text: "This business can't text that number.",
          opted_out: "That number opted out of texts from this business.",
          too_many_for_call: "This call has sent as many codes as it can.",
          too_many_for_visitor: "This caller has asked for as many codes as they can today.",
          too_many_for_number: "That number has had as many codes as it can today.",
          too_many_for_business: "This business has sent as many codes as it can today.",
          unavailable: "Codes can't be sent right now.",
        };
        return { ok: false, reason: `${reasons[sent.reason]} Book without contactPhone and textConsent, and say the confirmation comes by email.` };
      },
    });
    tools.checkTextCode = tool({
      description: "Check the 4-digit code the caller read back against the one sendTextCode texted to their number.",
      inputSchema: z.object({ phone, code: z.string().describe("The digits the caller read, as they said them.") }),
      execute: async ({ phone: number, code }) => {
        const checked = await (standIns.verifyWebCallPhoneCode ?? verifyWebCallPhoneCode)(domain, { businessId, callId, phone: number.trim(), code }).catch(() => null);
        if (!checked) return { ok: false, reason: "The code couldn't be checked. Book without contactPhone and textConsent." };
        if (checked.ok) return { ok: true, result: "The number is confirmed. Book with it as contactPhone and textConsent agreed." };
        const reasons: Record<typeof checked.reason, string> = {
          no_code: "No code was sent to that number on this call. Call sendTextCode first.",
          not_sent_yet: "The code is still on its way. Ask the caller to wait a moment, then try again.",
          expired: "The code expired. Send a new one with sendTextCode, or book without texts.",
          mismatch: `That code doesn't match. Tell the caller, and ask them to read it again: ${checked.attemptsLeft ?? 0} ${checked.attemptsLeft === 1 ? "try" : "tries"} left.`,
          locked: "Too many wrong codes. Book without contactPhone and textConsent, and say the confirmation comes by email.",
        };
        return { ok: false, reason: reasons[checked.reason] };
      },
    });
  }

  if (offered("requestAppointment")) {
    tools.requestAppointment = tool({
      description: "Pass an appointment request to the team, who will confirm the time with the caller. Collect the service, preferred day and time, name, and callback number first.",
      inputSchema: z.object({
        serviceName: z.string(),
        preferredTime: z.string().describe("The caller's preferred day and time, in their words."),
        callerName: z.string(),
        callbackPhone: phone.optional(),
        notes: z.string().optional().describe(`Anything else the team should know. ${forTeam}`),
      }),
      execute: async (input) => {
        const callbackPhone = input.callbackPhone?.trim() || context.callerPhone;
        if (!callbackPhone) return { ok: false, reason: "Ask for a callback number first." };
        const message = [`Appointment request: ${input.serviceName}`, `Preferred time: ${input.preferredTime}`, input.notes ? `Notes: ${input.notes}` : ""].filter(Boolean).join("\n");
        return await takeMessageForStaff(domain, {
          businessId,
          ...agent,
          message,
          channel,
          callbackPhone,
          callerName: input.callerName,
          ...(context.callId ? { callId: context.callId } : {}),
          ...(context.conversationId ? { conversationId: context.conversationId } : {}),
        });
      },
    });
  }

  // Changing an appointment identifies the caller by the call's own number.
  const callerPhone = context.callerPhone;
  if (offered("lookupAppointmentForChange") && callerPhone) {
    tools.lookupAppointmentForChange = tool({
      description: "Check whether this caller's number has upcoming appointments before cancelling or rescheduling. It does not reveal appointment details.",
      inputSchema: z.object({}),
      execute: async () => await lookupCallerAppointments(domain, { businessId, ...agent, callerPhone }),
    });
    tools.verifyAppointmentForChange = tool({
      description: "Verify the appointment before any change, with one fact the caller gives: its date and time, or its service. The call's number already identifies the caller, so their name isn't needed.",
      inputSchema: z.object({
        action: z.enum(["cancel", "reschedule"]),
        appointmentStartsAt: z.string().optional().describe("The appointment time as the caller described it."),
        serviceName: z.string().optional(),
      }),
      execute: async (input) => withConsentOnFile(await verifyCallerForChange(domain, {
        businessId,
        ...agent,
        callerPhone,
        // An accepted keypad PIN counts only on this call.
        ...(context.callId ? { callId: context.callId } : {}),
        action: input.action,
        ...(input.appointmentStartsAt ? { appointmentStartsAt: input.appointmentStartsAt } : {}),
        ...(input.serviceName ? { serviceName: input.serviceName } : {}),
      })),
    });
    const collectPasscode = context.callControl?.collectPasscode?.bind(context.callControl);
    if (offered("requestKeypadPasscode") && collectPasscode) {
      // The caller types the PIN on the keypad, which only the call controller
      // hears, so the PIN never reaches the agent, the voice model or the transcript.
      tools.requestKeypadPasscode = tool({
        description: "Start the keypad PIN check when verifyAppointmentForChange says a PIN is required. The caller types their PIN on the phone keypad; you never see it, and the result comes in a later request.",
        inputSchema: z.object({ verificationId: z.string() }),
        execute: async ({ verificationId }) => {
          const started = await collectPasscode(async (passcode) => {
            const result = withConsentOnFile(await verifyCallerChangePasscode(domain, { businessId, verificationId, passcode }));
            const status = result.ok ? "accepted" : result.status === "passcode_pending" ? "retry" : "failed";
            return { status, result, ...(result.attemptsLeft !== undefined ? { attemptsLeft: result.attemptsLeft } : {}), ...(result.reason ? { reason: result.reason } : {}) };
          });
          return started ? { ok: true, waitingForKeypad: true } : { ok: false, reason: "The call can't take a PIN right now, so the change can't be verified." };
        },
      });
    }
    if (offered("sendAppointmentChangeOtp")) {
      tools.sendAppointmentChangeOtp = tool({
        description: "Text the caller a one-time code when verifyAppointmentForChange says a code is required.",
        inputSchema: z.object({ verificationId: z.string() }),
        execute: async ({ verificationId }) => await issueAppointmentChangeOtp(domain, { businessId, verificationId }),
      });
      tools.verifyAppointmentChangeOtp = tool({
        description: "Check the one-time code the caller reads back.",
        inputSchema: z.object({ verificationId: z.string(), code: z.string() }),
        execute: async ({ verificationId, code }) => withConsentOnFile(await verifyCallerChangeCode(domain, { businessId, verificationId, code })),
      });
    }
    if (offered("cancelAppointment")) {
      tools.cancelAppointment = tool({
        description: "Cancel the verified appointment. Only after the caller explicitly confirms they want it cancelled now.",
        inputSchema: z.object({
          appointmentId: z.string(),
          verificationId: z.string(),
          finalConfirmation: z.boolean(),
        }),
        execute: async (input) => {
          const result = withConsentOnFile(await cancelForCaller(domain, { businessId, ...agent, callerPhone, ...input, ...(context.callId ? { callId: context.callId } : {}) }));
          return "smsConsentOnFile" in result && result.smsConsentOnFile === "subscribed" ? { ...result, textConfirmation: "The caller will get a text confirming the cancellation." } : result;
        },
      });
    }
    if (offered("rescheduleAppointment")) {
      tools.rescheduleAppointment = tool({
        description: "Move the verified appointment to a new time that findAvailability returned. Only after the caller explicitly confirms the new time.",
        inputSchema: z.object({ appointmentId: z.string(), verificationId: z.string(), startsAt: z.string(), finalConfirmation: z.boolean() }),
        execute: async (input) => {
          const start = startTime(input.startsAt);
          if (!start.ok) return start;
          const result = await rescheduleForCaller(domain, { businessId, ...agent, callerPhone, ...input, startsAt: start.startsAt, ...(context.callId ? { callId: context.callId } : {}) });
          return !result.ok && "unavailableReason" in result && isReason(result.unavailableReason) ? { ok: false, reason: UNAVAILABLE_TOOL_MESSAGES[result.unavailableReason] } : result;
        },
      });
    }
  }

  if (offered("requestAppointmentCancellation")) {
    tools.requestAppointmentCancellation = tool({
      description: "Pass the caller's request to cancel an appointment to the team, when you can't cancel it yourself. It doesn't cancel anything: the team does. Get the caller's name and what they know of the appointment (date, time, service) first.",
      inputSchema: z.object({
        callerName: z.string().describe("The name the appointment was booked under."),
        appointmentStartsAt: z.string().optional().describe("The appointment's date as YYYY-MM-DD, or date and time as YYYY-MM-DDTHH:mm, in the business's timezone."),
        serviceName: z.string().optional(),
        callbackPhone: phone.optional().describe("The number the appointment was booked with, if the caller gives it."),
        callbackEmail: z.email().optional().describe(confirmedEmail),
        ...confirmedEmailField,
        notes: z.string().optional().describe(`Anything else the team should know. ${forTeam}`),
      }),
      execute: async (input) => {
        if (!input.callerName.trim()) return { ok: false, reason: "Ask for the name the appointment was booked under." };
        const unconfirmed = unconfirmedEmail(input);
        if (unconfirmed) return unconfirmed;
        const callbackPhone = input.callbackPhone?.trim() || context.callerPhone;
        const callbackEmail = input.callbackEmail?.trim();
        const saved = await (standIns.requestCancellationForCaller ?? requestCancellationForCaller)(domain, {
          businessId,
          ...agent,
          channel,
          timezone,
          callerName: input.callerName,
          ...(input.appointmentStartsAt ? { appointmentStartsAt: input.appointmentStartsAt } : {}),
          ...(input.serviceName ? { serviceName: input.serviceName } : {}),
          ...(input.notes ? { notes: input.notes } : {}),
          ...(callbackPhone ? { callbackPhone } : {}),
          ...(callbackEmail ? { callbackEmail } : {}),
          ...(context.callId ? { callId: context.callId } : {}),
          ...(context.conversationId ? { conversationId: context.conversationId } : {}),
        });
        return { ...saved, cancelled: false, status: "The request is saved for the team. The appointment is still booked until the team cancels it." };
      },
    });
  }

  if (offered("requestAppointmentReschedule")) {
    tools.requestAppointmentReschedule = tool({
      description: "Pass the caller's request to move an appointment to a new time to the team, when you can't move it yourself. It doesn't move anything: the team does. Get the caller's name, what they know of the appointment (date, time, service) and the new date and time they want first.",
      inputSchema: z.object({
        callerName: z.string().describe("The name the appointment was booked under."),
        newStartsAt: z.string().describe("The new date and time the caller wants as YYYY-MM-DDTHH:mm, in the business's timezone."),
        appointmentStartsAt: z.string().optional().describe("The appointment's current date as YYYY-MM-DD, or date and time as YYYY-MM-DDTHH:mm, in the business's timezone."),
        serviceName: z.string().optional(),
        callbackPhone: phone.optional().describe("The number the appointment was booked with, if the caller gives it."),
        callbackEmail: z.email().optional().describe(confirmedEmail),
        ...confirmedEmailField,
        notes: z.string().optional().describe(`Anything else the team should know. ${forTeam}`),
      }),
      execute: async (input) => {
        if (!input.callerName.trim()) return { ok: false, reason: "Ask for the name the appointment was booked under." };
        const newStart = startTime(input.newStartsAt);
        if (!newStart.ok) return newStart;
        const unconfirmed = unconfirmedEmail(input);
        if (unconfirmed) return unconfirmed;
        const callbackPhone = input.callbackPhone?.trim() || context.callerPhone;
        const callbackEmail = input.callbackEmail?.trim();
        const saved = await (standIns.requestRescheduleForCaller ?? requestRescheduleForCaller)(domain, {
          businessId,
          ...agent,
          channel,
          timezone,
          callerName: input.callerName,
          newStartsAt: input.newStartsAt,
          ...(input.appointmentStartsAt ? { appointmentStartsAt: input.appointmentStartsAt } : {}),
          ...(input.serviceName ? { serviceName: input.serviceName } : {}),
          ...(input.notes ? { notes: input.notes } : {}),
          ...(callbackPhone ? { callbackPhone } : {}),
          ...(callbackEmail ? { callbackEmail } : {}),
          ...(context.callId ? { callId: context.callId } : {}),
          ...(context.conversationId ? { conversationId: context.conversationId } : {}),
        });
        return { ...saved, rescheduled: false, status: "The request is saved for the team. The appointment keeps its current time until the team confirms the new one." };
      },
    });
  }

  // A website chat with live chat on brings a person into the chat instead of transferring.
  const liveChat = context.liveChat;
  const conversationId = context.conversationId;
  if (offered("requestTeamMember") && liveChat && conversationId) {
    tools.requestTeamMember = tool({
      description: "Ask someone from the team to join this chat, when the visitor asks for a person or a rule says to transfer them. The team gets an alert and replies in this chat. Only works during opening hours, or at any time when the business has set none.",
      inputSchema: z.object({ reason: z.string().optional().describe("What the visitor needs, in a few words, for the team's alert.") }),
      execute: async ({ reason }) => {
        if (snapshot.hours.length && !isBusinessOpen(snapshot)) return { ok: false, reason: "It's outside opening hours, so nobody from the team can join the chat now." };
        const outcome = await requestTeamForWidgetChat(domain, { businessId, conversationId, locale: liveChat.locale, ...(reason?.trim() ? { reason } : {}) });
        if (outcome.ok) {
          liveChat.onTeamRequested?.();
          return { ok: true, status: `The team was alerted. Someone should join this chat within ${outcome.waitMinutes} minutes. If nobody does, the chat comes back to you and the visitor is asked for a name and number for a callback.` };
        }
        return outcome.reason === "team_has_chat"
          ? { ok: false, reason: "The team already has this chat, or was already asked to join it." }
          : { ok: false, reason: "The team couldn't be asked to join this chat." };
      },
    });
  }

  const callControl = context.callControl;
  const transfer = callControl?.transfer?.bind(callControl);
  if (offered("transferCall") && transfer) {
    tools.transferCall = tool({
      description: "Transfer the call to a person at the business when the caller asks for one or has an urgent problem the business handles, such as a burst pipe or a lockout. Never transfer for a danger the business doesn't handle, such as a medical emergency: that's for emergency services. The business's transfer rules decide whether it goes through.",
      inputSchema: z.object({
        callerRequested: z.boolean().describe("True only if the caller explicitly asked for a person."),
        urgent: z.boolean().describe("True when the caller has an urgent problem the business handles."),
        reason: z.string().optional(),
        employeeName: z.string().optional().describe("Only when the caller asked for a specific employee: that employee's name."),
        safetyStep: z.string().optional().describe("Only when someone's safety is at risk: what the caller must do first, in a sentence. The caller hears it before the transfer."),
      }),
      execute: async (input) => {
        const businessNumber = snapshot.transferPolicy.transferNumber;
        // The business's transfer rules decide whether anyone can be reached, an employee included.
        if (!businessNumber || !isTransferPermitted(snapshot, input)) return { ok: false, reason: "Transfers aren't allowed right now. Offer to take a message." };
        let destination = businessNumber;
        let employeeName: string | undefined;
        if (input.employeeName?.trim()) {
          const match = await resolveEmployee(domain, { businessId, name: input.employeeName });
          if (!match.ok) {
            return {
              ok: false,
              reason: match.employees.length
                ? `No single employee matches "${input.employeeName}". The employees are: ${match.employees.join(", ")}. Ask the caller which one they mean.`
                : "This business has no employees to transfer to by name. Leave employeeName out to reach the business.",
            };
          }
          const off = timeOffOn(match.timeOff, DateTime.now().setZone(snapshot.timezone).toISODate()!);
          if (off) {
            return { ok: false, reason: `${match.name} is off until ${DateTime.fromISO(off.endsOn).toFormat("cccc, LLLL d")}. Tell the caller, and offer to take a message for them or to connect the caller to the business instead.` };
          }
          // An employee without a number of their own, or during a free trial (resolveEmployee leaves it out), is reached through the business.
          destination = match.phone ?? businessNumber;
          employeeName = match.name;
        }
        const started = await transfer(destination);
        if (!started) return { ok: false, reason: "The transfer couldn't be started. Offer to take a message." };
        return employeeName ? { ok: true, transferring: true, employeeName } : { ok: true, transferring: true };
      },
    });
  }
  if (offered("endCall") && callControl) {
    tools.endCall = tool({
      description: "End the call, only when the caller is done or is saying goodbye, with the reason caller_finished, or on a spam or abusive call, with spam or abuse. The voice model says goodbye when it hears the call is ending, so don't write a reply. Never end a call for anything else: a caller with an emergency or an urgent problem needs an answer.",
      inputSchema: z.object({ reason: z.enum(["caller_finished", "spam", "abuse"]) }),
      execute: async ({ reason }) => {
        await callControl.hangup(reason);
        return { ok: true };
      },
    });
  }

  return tools;
}
