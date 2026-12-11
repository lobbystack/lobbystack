// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import en from "../../public/locales/en/contacts.json";
import { EditContactDialog, type EditableContactAddress } from "./edit-contact-dialog";

const toast = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const contact = { id: "contact-1", name: "Alex", email: "alex@example.com" };
const clients: QueryClient[] = [];
beforeEach(() => { vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() }); });
afterEach(() => { cleanup(); clients.forEach((client) => client.clear()); clients.length = 0; vi.unstubAllGlobals(); vi.clearAllMocks(); });

const torontoAddress: EditableContactAddress = { lines: ["12 King St W", "Suite 400"], city: "Toronto", region: "ON", postalCode: "M5H 1A1", country: "CA" };

/** The dialog with the contact's address given, or, with `loaded`, without it, so the dialog reads it from the contact's detail. */
async function setup(saved: typeof contact & { phone?: string } = contact, options: { address?: EditableContactAddress | null; loaded?: EditableContactAddress | null } = {}) {
  const i18n = createInstance();
  await i18n.init({ lng: "en", defaultNS: "contacts", resources: { en: { contacts: en } } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  clients.push(client);
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "PATCH"
    ? Response.json({ contactId: contact.id, name: "Alexandra", email: contact.email })
    : Response.json({ address: options.loaded ?? null }));
  vi.stubGlobal("fetch", fetchMock);
  const onOpenChange = vi.fn();
  const address = "loaded" in options ? {} : { address: options.address ?? null };
  render(<I18nextProvider i18n={i18n}><QueryClientProvider client={client}><EditContactDialog {...address} businessId="business" contact={saved} onOpenChange={onOpenChange} /></QueryClientProvider></I18nextProvider>);
  return { fetchMock, onOpenChange };
}

const save = () => screen.getByRole("button", { name: en.edit.save }) as HTMLButtonElement;
function patches(fetchMock: Mock) {
  return (fetchMock.mock.calls as unknown as Array<[string, RequestInit | undefined]>).filter(([, init]) => init?.method === "PATCH");
}
function body(fetchMock: Mock) {
  return JSON.parse(String(patches(fetchMock)[0]![1]!.body));
}

describe("EditContactDialog", () => {
  it("keeps Save disabled until a field differs from the saved contact", async () => {
    await setup();
    expect(save().disabled).toBe(true);
    await userEvent.type(screen.getByLabelText(en.edit.name), "a");
    expect(save().disabled).toBe(false);
  });

  it("sends only the field that changed, so the audit entry names what the operator edited", async () => {
    const { fetchMock, onOpenChange } = await setup();
    await userEvent.clear(screen.getByLabelText(en.edit.name));
    await userEvent.type(screen.getByLabelText(en.edit.name), "Alexandra");
    await userEvent.click(save());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(body(fetchMock)).toEqual({ name: "Alexandra" });
    expect(toast.success).toHaveBeenCalledWith(en.edit.saved);
  });

  it("sends a cleared field as null", async () => {
    const { fetchMock } = await setup();
    await userEvent.clear(screen.getByLabelText(en.edit.email));
    await userEvent.click(save());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(body(fetchMock)).toEqual({ email: null });
  });

  it("refuses an email the API would refuse", async () => {
    const { fetchMock } = await setup();
    await userEvent.clear(screen.getByLabelText(en.edit.email));
    await userEvent.type(screen.getByLabelText(en.edit.email), "alex@");
    await userEvent.click(save());
    expect(await screen.findByText(en.edit.invalidEmail)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("an address", () => {
    it("sends the whole address, with the country picked from the list", async () => {
      const { fetchMock } = await setup();
      await userEvent.type(screen.getByLabelText(en.edit.address.line1), "12 King St W");
      await userEvent.type(screen.getByLabelText(en.edit.address.city), "Toronto");
      await userEvent.type(screen.getByLabelText(en.edit.address.postalCode), "M5H 1A1");
      await userEvent.click(screen.getByLabelText(en.edit.address.country));
      await userEvent.click(await screen.findByRole("option", { name: "Canada" }));
      await userEvent.click(save());
      await waitFor(() => expect(patches(fetchMock)).toHaveLength(1));
      expect(body(fetchMock)).toEqual({ address: { lines: ["12 King St W"], city: "Toronto", region: null, postal_code: "M5H 1A1", country: "CA" } });
    });

    it("sends null when every address field is cleared", async () => {
      const { fetchMock } = await setup(contact, { address: { lines: [], city: "Toronto", region: null, postalCode: null, country: null } });
      expect((screen.getByLabelText(en.edit.address.city) as HTMLInputElement).value).toBe("Toronto");
      await userEvent.clear(screen.getByLabelText(en.edit.address.city));
      await userEvent.click(save());
      await waitFor(() => expect(patches(fetchMock)).toHaveLength(1));
      expect(body(fetchMock)).toEqual({ address: null });
    });

    it("holds the address fields' places, with their labels hidden, while the address loads", async () => {
      await setup(contact, { loaded: torontoAddress });
      const busy = document.querySelector("[aria-busy=true]");
      expect(busy?.textContent).toContain(en.edit.address.line1);
      expect(screen.queryByLabelText(en.edit.address.line1)).toBeNull();
      expect(await screen.findByLabelText(en.edit.address.line1)).toBeTruthy();
    });

    it("reads the address when it isn't given, and leaves it out of a save that doesn't change it", async () => {
      const { fetchMock } = await setup(contact, { loaded: torontoAddress });
      expect(((await screen.findByLabelText(en.edit.address.line2)) as HTMLInputElement).value).toBe("Suite 400");
      expect(fetchMock).toHaveBeenCalledWith("/api/contacts/contact-1?businessId=business", expect.anything());
      await userEvent.type(screen.getByLabelText(en.edit.name), "a");
      await userEvent.click(save());
      await waitFor(() => expect(patches(fetchMock)).toHaveLength(1));
      expect(body(fetchMock)).toEqual({ name: "Alexa" });
    });
  });

  describe("a phone number", () => {
    const withPhone = { ...contact, phone: "+14165550100" };
    const phoneInput = async () => await screen.findByLabelText(en.create.phone);

    it("keeps Save enabled when the number is cleared, and says it can't be removed", async () => {
      const { fetchMock } = await setup(withPhone);
      await userEvent.clear(await phoneInput());
      expect(save().disabled).toBe(false);
      await userEvent.click(save());
      expect(await screen.findByText(en.create.phoneInvalid)).toBeTruthy();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps Save enabled when only part of a new number is typed, and says it is invalid", async () => {
      const { fetchMock } = await setup(withPhone);
      await userEvent.clear(await phoneInput());
      await userEvent.type(await phoneInput(), "416555");
      expect(save().disabled).toBe(false);
      await userEvent.click(save());
      expect(await screen.findByText(en.create.phoneInvalid)).toBeTruthy();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps Save enabled for a half-typed number on a contact that has none", async () => {
      const { fetchMock } = await setup();
      await userEvent.type(await phoneInput(), "416");
      expect(save().disabled).toBe(false);
      await userEvent.click(save());
      expect(await screen.findByText(en.create.phoneInvalid)).toBeTruthy();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("leaves Save disabled while the number is as saved", async () => {
      await setup(withPhone);
      await phoneInput();
      expect(save().disabled).toBe(true);
    });
  });
});
