import { beforeEach, describe, expect, it, vi } from "vitest";

import { appointments, businesses, businessHours, calendarConnections, closures, contacts, notifications, services, staff, staffServiceAssignments } from "@lobbystack/db";

const mocks = vi.hoisted(() => ({
  withBusinessTransaction: vi.fn(),
  enqueueOutbox: vi.fn(),
  notifyTeam: vi.fn(async () => []),
}));

vi.mock("./teamActivity", async (original) => ({ ...(await original<typeof import("./teamActivity")>()), notifyTeamInTransaction: mocks.notifyTeam }));

vi.mock("@lobbystack/db", async (original) => ({
  ...(await original<typeof import("@lobbystack/db")>()),
  withBusinessTransaction: mocks.withBusinessTransaction,
  enqueueOutbox: mocks.enqueueOutbox,
}));

import { bookAppointment } from "./booking";

type TransactionConfig = {
  staffRows?: unknown[];
  assignments?: unknown[];
  assignmentsAfterLock?: unknown[];
  connections?: unknown[];
  hours?: unknown[];
  closures?: unknown[];
  appointments?: unknown[];
  contacts?: unknown[];
};

function createRecordingTransaction(config: TransactionConfig = {}) {
  const fromCounts = new Map<unknown, number>();
  const insertCounts = new Map<unknown, number>();
  let selectCount = 0;
  let notificationSeq = 0;
  const executeCalls: unknown[] = [];
  const updates: Array<{ table: unknown; values: unknown }> = [];

  const rowsFor = (table: unknown): unknown[] => {
    if (table === services) return [{ id: "svc-1", name: "General Checkup", durationMinutes: 30 }];
    if (table === businesses) return [{ timezone: "UTC" }];
    if (table === staff) return config.staffRows ?? [{ id: "staff-1" }, { id: "staff-2" }, { id: "staff-3" }];
    if (table === staffServiceAssignments) return executeCalls.length && config.assignmentsAfterLock
      ? config.assignmentsAfterLock
      : config.assignments ?? [];
    if (table === calendarConnections) return config.connections ?? [];
    if (table === businessHours) return config.hours ?? [{ dayOfWeek: 1, openMinutes: 0, closeMinutes: 1440 }];
    if (table === closures) return config.closures ?? [];
    if (table === appointments) return config.appointments ?? [];
    if (table === contacts) return config.contacts ?? [];
    return [];
  };

  const thenable = (resolve: () => unknown[]) => {
    const node: Record<string, unknown> = {};
    const self = () => node;
    node.from = (table: unknown) => {
      fromCounts.set(table, (fromCounts.get(table) ?? 0) + 1);
      return thenable(() => rowsFor(table));
    };
    for (const method of ["where", "limit", "orderBy", "set", "values", "returning", "onConflictDoNothing", "innerJoin", "leftJoin", "for"]) node[method] = self;
    node.then = (onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) => Promise.resolve().then(resolve).then(onFulfilled, onRejected);
    return node;
  };

  const tx = {
    select: () => { selectCount += 1; return thenable(() => []); },
    insert: (table: unknown) => {
      insertCounts.set(table, (insertCounts.get(table) ?? 0) + 1);
      if (table === contacts) return thenable(() => [{ id: "contact-1" }]);
      if (table === appointments) return thenable(() => [{ id: "apt-1", revision: 1 }]);
      if (table === notifications) { notificationSeq += 1; return thenable(() => [{ id: `notif-${notificationSeq}` }]); }
      return thenable(() => [{ id: "row-1" }]);
    },
    update: (table: unknown) => {
      const node = thenable(() => [{ id: "row-1" }]);
      node.set = (values: unknown) => { updates.push({ table, values }); return node; };
      return node;
    },
    delete: () => thenable(() => [{ id: "row-1" }]),
    execute: (query: unknown) => { executeCalls.push(query); return Promise.resolve([{ pg_advisory_xact_lock: null }]); },
  };

  return { tx, fromCounts, insertCounts, selectCount: () => selectCount, executeCalls, updates };
}

const context = { db: {} as never };
const takenByEveryone = ["staff-1", "staff-2", "staff-3"].map((staffId) => ({ staffId, startsAt: new Date("2027-06-07T15:00:00.000Z"), endsAt: new Date("2027-06-07T15:30:00.000Z") }));
const input = {
  businessId: "biz-1",
  serviceId: "svc-1",
  startsAt: "2027-06-07T15:00:00.000Z",
  timezone: "UTC",
  contactPhone: "+14165550100",
  sourceChannel: "voice",
};

function useTransaction(config: TransactionConfig) {
  const recording = createRecordingTransaction(config);
  mocks.withBusinessTransaction.mockImplementation(async (_db: unknown, _scope: unknown, callback: (tx: unknown) => unknown) => callback(recording.tx));
  return recording;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.enqueueOutbox.mockResolvedValue(undefined);
});

describe("booking availability reference locking", () => {
  it("reloads reference data while rechecking every candidate under the advisory lock", async () => {
    const recording = useTransaction({ appointments: takenByEveryone });

    await expect(bookAppointment(context, input)).rejects.toMatchObject({ reason: "taken", message: "No staff member is available for this service." });

    // The advisory lock is taken for each candidate that is evaluated.
    expect(recording.executeCalls).toHaveLength(3);
    expect(recording.fromCounts.get(services)).toBe(4);
    expect(recording.fromCounts.get(businesses)).toBe(4);
    expect(recording.fromCounts.get(staff)).toBe(4);
    expect(recording.fromCounts.get(staffServiceAssignments)).toBe(4);
    expect(recording.fromCounts.get(calendarConnections)).toBe(4);
    expect(recording.fromCounts.get(businessHours)).toBe(4);
    expect(recording.fromCounts.get(closures)).toBe(4);
    expect(recording.fromCounts.get(appointments)).toBe(3);
    expect(recording.selectCount()).toBe(31);
  });

  it("keeps the default staff member, and no employee, bookable for a service no employee does", async () => {
    const recording = useTransaction({ appointments: takenByEveryone, staffRows: [{ id: "staff-1" }, { id: "staff-2", isEmployee: true }, { id: "staff-3", isEmployee: true }] });

    await expect(bookAppointment(context, input)).rejects.toThrow("No staff member is available for this service.");
    // staff-1 stands for the business, so it alone reaches the conflict read.
    expect(recording.fromCounts.get(appointments)).toBe(1);
  });

  it("books an employee for a service they are assigned", async () => {
    useTransaction({ staffRows: [{ id: "staff-1" }, { id: "staff-2", isEmployee: true }], assignments: [{ staffId: "staff-2" }] });

    await expect(bookAppointment(context, input)).resolves.toMatchObject({ staffId: "staff-2" });
  });

  it("tells the team about a booking the agent made, and not about one from the dashboard", async () => {
    mocks.notifyTeam.mockClear();
    useTransaction({});
    const { appointmentId } = await bookAppointment(context, { ...input, contactName: "Ada" });
    expect(mocks.notifyTeam).toHaveBeenCalledTimes(1);
    expect(mocks.notifyTeam).toHaveBeenCalledWith(expect.anything(), {
      businessId: input.businessId,
      bell: { kind: "appointment_booked", key: `appointment_booked:${appointmentId}`, params: expect.objectContaining({ change: "booked", caller: "Ada", startsAt: input.startsAt }), href: null },
      alert: expect.objectContaining({ eventKind: "appointmentBooked", eventKey: `appointmentBooked:booked:${appointmentId}`, body: expect.stringContaining("Ada booked") }),
    });
    mocks.notifyTeam.mockClear();
    useTransaction({});
    await bookAppointment(context, { ...input, sourceChannel: "dashboard" });
    expect(mocks.notifyTeam).not.toHaveBeenCalled();
  });

  it("doesn't book an employee during their time off, or outside their own hours", async () => {
    const ana = { id: "staff-2", isEmployee: true, name: "Ana" };
    const hours = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, openMinutes: 0, closeMinutes: 1440 }));
    const timeOff = [{ staffId: "staff-2", startsAt: new Date("2027-06-01T00:00:00.000Z"), endsAt: new Date("2027-06-08T00:00:00.000Z"), reason: "" }];
    useTransaction({ hours, closures: timeOff, staffRows: [{ id: "staff-1" }, ana], assignments: [{ staffId: "staff-2" }] });
    await expect(bookAppointment(context, input)).rejects.toMatchObject({ reason: "taken", message: "No staff member is available for this service." });

    useTransaction({ hours, closures: timeOff, staffRows: [{ id: "staff-1" }, ana], assignments: [{ staffId: "staff-2" }] });
    await expect(bookAppointment(context, { ...input, startsAt: "2027-06-08T15:00:00.000Z" })).resolves.toMatchObject({ staffId: "staff-2", employeeName: "Ana" });

    // Tuesday mornings only.
    useTransaction({ hours: [...hours, { staffId: "staff-2", dayOfWeek: 2, openMinutes: 540, closeMinutes: 720 }], staffRows: [{ id: "staff-1" }, ana], assignments: [{ staffId: "staff-2" }] });
    await expect(bookAppointment(context, { ...input, startsAt: "2027-06-08T15:00:00.000Z" })).rejects.toMatchObject({ reason: "taken" });
  });

  it("only checks the employee the caller asked for", async () => {
    const recording = useTransaction({ appointments: takenByEveryone });

    await expect(bookAppointment(context, { ...input, preferredStaffId: "staff-2" })).rejects.toThrow("No staff member is available for this service.");

    expect(recording.executeCalls).toHaveLength(1);
  });

  it("refuses a time the schedule rules out before locking anyone", async () => {
    const recording = useTransaction({ hours: [] });

    await expect(bookAppointment(context, input)).rejects.toMatchObject({ reason: "no_hours", message: "No staff member is available for this service." });

    expect(recording.executeCalls).toHaveLength(0);
    expect(recording.fromCounts.get(services)).toBe(1);
    expect(recording.fromCounts.get(appointments)).toBeUndefined();
  });

  it("rechecks conflicts after the lock and stops at the first available candidate", async () => {
    const recording = useTransaction({});

    const result = await bookAppointment(context, input);

    expect(result).toEqual({ appointmentId: "apt-1", contactId: "contact-1", staffId: "staff-1" });
    expect(recording.executeCalls).toHaveLength(1);
    expect(recording.fromCounts.get(services)).toBe(2);
    expect(recording.fromCounts.get(staff)).toBe(2);
    // The availability read under the lock is the only conflict check.
    expect(recording.fromCounts.get(appointments)).toBe(1);
    expect(recording.fromCounts.get(contacts)).toBe(1);
    expect(recording.insertCounts.get(notifications)).toBe(2);
  });

  it("keeps unassigned services available to every active staff member", async () => {
    const recording = useTransaction({ assignments: [], appointments: takenByEveryone });

    await expect(bookAppointment(context, input)).rejects.toThrow("No staff member is available for this service.");
    expect(recording.executeCalls).toHaveLength(3);
  });

  it("locks only the staff assigned to the service", async () => {
    const recording = useTransaction({ assignments: [{ staffId: "staff-2" }], appointments: [{ staffId: "staff-2", startsAt: new Date(input.startsAt), endsAt: new Date("2027-06-07T15:30:00.000Z") }] });

    await expect(bookAppointment(context, input)).rejects.toThrow("No staff member is available for this service.");
    expect(recording.executeCalls).toHaveLength(1);
    expect(recording.fromCounts.get(appointments)).toBe(1);
  });

  it("keeps the caller's name on a contact made before anyone knew it", async () => {
    const recording = useTransaction({ contacts: [{ id: "contact-1", smsConsentStatus: "not_asked", operatorBlockedAt: null }] });
    await bookAppointment(context, { ...input, contactName: "Milan" });
    expect(recording.updates).toContainEqual({ table: contacts, values: expect.objectContaining({ name: "Milan" }) });

    // A new contact gets the name when it is created.
    const created = useTransaction({});
    await bookAppointment(context, { ...input, contactName: "Milan" });
    expect(created.updates.filter((update) => update.table === contacts)).toEqual([]);
  });

  it("honors assignment changes committed while waiting for the staff lock", async () => {
    const recording = useTransaction({ assignments: [], assignmentsAfterLock: [{ staffId: "staff-2" }] });

    const result = await bookAppointment(context, input);

    expect(result.staffId).toBe("staff-2");
    expect(recording.executeCalls).toHaveLength(2);
    expect(recording.fromCounts.get(staffServiceAssignments)).toBe(3);
  });
});
