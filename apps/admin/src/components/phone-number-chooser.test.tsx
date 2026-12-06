// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PhoneNumberChooser, type AvailableNumberSummary, type ClaimResult } from "./phone-number-chooser";
afterEach(cleanup);
const labels = { countryLabel: "Country", areaCodeLabel: "Area code", areaCodePlaceholder: "Area", search: "Search", searching: "Searching...", phoneNumberHeader: "Phone number", select: "Select", loadMore: "Load more", empty: "Empty", loadFailed: "Load failed", searchFailed: "Search failed", claimFailed: "Claim failed", unavailable: "Unavailable" };
function offer(index: number): AvailableNumberSummary { return { e164: `+14165550${String(index).padStart(3, "0")}`, display: `(416) 555-0${String(index).padStart(3, "0")}`, countryCode: "CA", kind: "local", capabilities: { sms: true, voice: true }, selectionContext: { mode: "suggested", countryCode: "CA" }, claimToken: `token-${index}` }; }
function setup(overrides: Partial<React.ComponentProps<typeof PhoneNumberChooser>> = {}) {
  const props = { businessId: "business-1", labels, countries: ["US", "CA", "PR", "GB", "AU", "NZ"] as readonly string[], getErrorMessage: (_error: unknown, fallback: string) => fallback, getInitialNumberSuggestion: vi.fn().mockResolvedValue({ market: { countryCode: "CA", areaCode: "416" }, suggestion: offer(0), alternatives: Array.from({ length: 9 }, (_, i) => offer(i + 1)) }), searchAvailableNumbers: vi.fn().mockResolvedValue({ market: { countryCode: "CA" }, selectionContext: { mode: "suggested", countryCode: "CA" }, numbers: Array.from({ length: 20 }, (_, i) => offer(i)) }), claimNumber: vi.fn().mockResolvedValue({ status: "failed" }), onClaimed: vi.fn(), ...overrides };
  render(<PhoneNumberChooser {...props} />);
  return props;
}
describe("original phone inventory chooser", () => {
  it("loads the verified market and merges more inventory without duplicates", async () => {
    const props = setup();
    expect(await screen.findByText(offer(0).display)).toBeTruthy();
    expect((screen.getByLabelText("Area code") as HTMLInputElement).value).toBe("416");
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Select" })).toHaveLength(20));
    expect(props.searchAvailableNumbers).toHaveBeenCalledWith({ businessId: "business-1", mode: "area_code", countryCode: "CA", areaCode: "416", limit: 20 });
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });
  it("shows the verified phone's country without a picker", async () => {
    setup({ getInitialNumberSuggestion: vi.fn().mockResolvedValue({ market: { countryCode: "NZ" }, suggestion: null, alternatives: [], countryFixed: true }) });
    expect(await screen.findByText("Empty")).toBeTruthy();
    expect(screen.getByText("NZ")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });
  it("omits area-code search for a UK market", async () => {
    setup({ getInitialNumberSuggestion: vi.fn().mockResolvedValue({ market: { countryCode: "GB" }, suggestion: null, alternatives: [] }) });
    expect(await screen.findByText("Empty")).toBeTruthy();
    expect(screen.queryByLabelText("Area code")).toBeNull();
  });
  it("prevents concurrent claims while showing progress only on the chosen number", async () => {
    let resolveClaim!: (result: ClaimResult) => void;
    const claimNumber = vi.fn(() => new Promise<ClaimResult>(resolve => { resolveClaim = resolve; }));
    const props = setup({ claimNumber });
    await screen.findByText(offer(0).display);
    const buttons = screen.getAllByRole("button", { name: "Select" });
    await userEvent.click(buttons[0]!);
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(buttons[1]!);
    expect(claimNumber).toHaveBeenCalledTimes(1);
    expect(buttons[0]!.querySelector(".animate-spin")).toBeTruthy();
    expect(buttons[1]!.querySelector(".animate-spin")).toBeNull();
    await act(async () => resolveClaim({ status: "claimed", phoneNumberId: "phone-1", e164: offer(0).e164 }));
    expect(props.onClaimed).toHaveBeenCalledWith({ status: "claimed", phoneNumberId: "phone-1", e164: offer(0).e164 }, offer(0));
  });
  it("shows a spinner and Searching... on the search button while it searches", async () => {
    let resolveSearch!: (result: Awaited<ReturnType<React.ComponentProps<typeof PhoneNumberChooser>["searchAvailableNumbers"]>>) => void;
    const searchAvailableNumbers = vi.fn(() => new Promise<Awaited<ReturnType<React.ComponentProps<typeof PhoneNumberChooser>["searchAvailableNumbers"]>>>(resolve => { resolveSearch = resolve; }));
    setup({ searchAvailableNumbers });
    await screen.findByText(offer(0).display);
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    const busy = screen.getByRole("button", { name: "Searching..." }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(busy.querySelector(".animate-spin")).toBeTruthy();
    await act(async () => resolveSearch({ market: { countryCode: "CA" }, selectionContext: { mode: "suggested", countryCode: "CA" }, numbers: [offer(0)] }));
    expect(screen.getByRole("button", { name: "Search" })).toBeTruthy();
  });
  it("lists only the countries it's given, with Other country last", async () => {
    const other = vi.fn();
    setup({ countries: ["US", "CA", "PR"], otherCountry: { label: "Other country", onSelect: other } });
    await screen.findByText(offer(0).display);
    await userEvent.click(screen.getByRole("combobox", { name: "Country" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["US", "CA", "PR", "Other country"]);
    await userEvent.click(screen.getByRole("option", { name: "Other country" }));
    expect(other).toHaveBeenCalledTimes(1);
  });
  it("shows a single country as text, even when the first search fails", async () => {
    setup({ countries: ["CA"], getInitialNumberSuggestion: vi.fn().mockRejectedValue(new Error("offline")) });
    expect(await screen.findByText("Load failed")).toBeTruthy();
    expect(screen.getByText("CA")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});

describe("ordering a number by city", () => {
  const cityLabels = { header: "City", select: "Order", empty: "No cities", failed: "Order failed" };
  const serbia = { market: { countryCode: "RS" }, suggestion: null, alternatives: [] };

  function cityOrder(overrides: Partial<NonNullable<React.ComponentProps<typeof PhoneNumberChooser>["cityOrder"]>> = {}) {
    return { countries: ["RS"], loadCities: vi.fn().mockResolvedValue(["Belgrade", "Novi Sad"]), orderCity: vi.fn().mockResolvedValue({ status: "claimed", phoneNumberId: "phone-1", e164: "+381211234567" } satisfies ClaimResult), labels: cityLabels, ...overrides };
  }

  it("lists cities instead of numbers, with no search, and orders the one picked", async () => {
    const order = cityOrder();
    const props = setup({ getInitialNumberSuggestion: vi.fn().mockResolvedValue(serbia), cityOrder: order });
    expect(await screen.findByText("Novi Sad")).toBeTruthy();
    expect(order.loadCities).toHaveBeenCalledWith({ businessId: "business-1", country: "RS" });
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
    expect(screen.queryByText("Phone number")).toBeNull();
    await userEvent.click(screen.getAllByRole("button", { name: "Order" })[1]!);
    await waitFor(() => expect(props.onClaimed).toHaveBeenCalled());
    expect(order.orderCity).toHaveBeenCalledWith({ businessId: "business-1", country: "RS", city: "Novi Sad" });
    expect(props.onClaimed).toHaveBeenCalledWith({ status: "claimed", phoneNumberId: "phone-1", e164: "+381211234567" }, expect.objectContaining({ e164: "+381211234567", locality: "Novi Sad", countryCode: "RS" }));
  });

  it("lets the owner move on when the carrier took the order but is still checking it", async () => {
    const onOrderPending = vi.fn();
    const order = cityOrder({ orderCity: vi.fn().mockResolvedValue({ status: "pending" } satisfies ClaimResult) });
    const props = setup({ getInitialNumberSuggestion: vi.fn().mockResolvedValue(serbia), cityOrder: order, onOrderPending });
    await userEvent.click((await screen.findAllByRole("button", { name: "Order" }))[0]!);
    await waitFor(() => expect(onOrderPending).toHaveBeenCalledOnce());
    expect(props.onClaimed).not.toHaveBeenCalled();
  });

  it("asks to confirm before ordering a city, and orders nothing when the answer is no", async () => {
    const order = cityOrder();
    const confirmClaim = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const props = setup({ getInitialNumberSuggestion: vi.fn().mockResolvedValue(serbia), cityOrder: order, confirmClaim });
    await userEvent.click((await screen.findAllByRole("button", { name: "Order" }))[0]!);
    await waitFor(() => expect(confirmClaim).toHaveBeenCalledOnce());
    expect(confirmClaim).toHaveBeenCalledWith(expect.objectContaining({ locality: "Belgrade", countryCode: "RS" }));
    expect(order.orderCity).not.toHaveBeenCalled();
    await userEvent.click((await screen.findAllByRole("button", { name: "Order" }))[0]!);
    await waitFor(() => expect(props.onClaimed).toHaveBeenCalled());
    expect(order.orderCity).toHaveBeenCalledOnce();
  });

  it("shows one order at a time and says so when it fails", async () => {
    let fail!: (reason: Error) => void;
    const order = cityOrder({ orderCity: vi.fn(() => new Promise<ClaimResult>((_resolve, reject) => { fail = reject; })) });
    setup({ getInitialNumberSuggestion: vi.fn().mockResolvedValue(serbia), cityOrder: order });
    const [first, second] = await screen.findAllByRole("button", { name: "Order" });
    await userEvent.click(first!);
    expect((second as HTMLButtonElement).disabled).toBe(true);
    expect(first!.querySelector(".animate-spin")).toBeTruthy();
    await act(async () => fail(new Error("boom")));
    expect(await screen.findByText("Order failed")).toBeTruthy();
    expect(order.orderCity).toHaveBeenCalledTimes(1);
  });

  it("says when a country has no cities, and keeps listing numbers in other countries", async () => {
    setup({ getInitialNumberSuggestion: vi.fn().mockResolvedValue(serbia), cityOrder: cityOrder({ loadCities: vi.fn().mockResolvedValue([]) }) });
    expect(await screen.findByText("No cities")).toBeTruthy();
    cleanup();
    setup({ cityOrder: cityOrder() });
    expect(await screen.findByText(offer(0).display)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Search" })).toBeTruthy();
  });
});
