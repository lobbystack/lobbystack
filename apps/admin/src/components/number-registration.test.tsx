// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NumberRegistrationPanel } from "./number-registration";

const known = new Set(["phoneNumber.registration.fields.business_registration_number", "phoneNumber.registration.types.utility_bill"]);
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en", resolvedLanguage: "en", exists: (key: string) => known.has(key) }, t: (key: string, values?: Record<string, unknown>) => values ? `${key} ${JSON.stringify(values)}` : key }) }));

const requirements = {
  countryCode: "FR",
  fields: [{ key: "business_registration_number", label: "Business Registration Number", input: "text" }, { key: "rt-cif", label: "CIF", input: "text" }],
  documents: [{ key: "business_address_proof_info", label: "Proof of Business Address", types: [{ type: "commercial_registrar_excerpt", label: "Excerpt" }, { type: "utility_bill", label: "Utility bill" }] }],
  address: true,
  fileTypes: ["application/pdf"],
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup(registrations: unknown[], submit: () => Response = () => Response.json({ id: "registration-1", status: "in_review" }, { status: 201 })) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sent: FormData[] = [];
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    if (input.startsWith("/api/phone-numbers/registrations/requirements?")) return Response.json({ requirements, monthlyPriceCents: 135 });
    if (input.startsWith("/api/phone-numbers/registrations?") && init?.method === "POST") { sent.push(init.body as FormData); return submit(); }
    if (input.startsWith("/api/phone-numbers/registrations?")) return Response.json({ registrations });
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><NumberRegistrationPanel businessId="business-1" countryCode="FR" /></QueryClientProvider>);
  return { sent };
}

async function fill(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText("phoneNumber.registration.businessName"), "Boulangerie Martin");
  await user.type(screen.getByLabelText("phoneNumber.registration.fields.business_registration_number"), "123456789");
  await user.type(screen.getByLabelText("CIF"), "B1");
  await user.type(screen.getByLabelText("phoneNumber.registration.address.street"), "12 rue de la Paix");
  await user.type(screen.getByLabelText("phoneNumber.registration.address.postalCode"), "75002");
  await user.type(screen.getByLabelText("phoneNumber.registration.address.city"), "Paris");
  await user.selectOptions(screen.getByLabelText("phoneNumber.registration.documentType"), "utility_bill");
  // The file input labels itself in the dashboard's language, not the browser's.
  expect(screen.getByText("phoneNumber.registration.chooseFile")).toBeTruthy();
  expect(screen.getByText("phoneNumber.registration.noFile")).toBeTruthy();
  await user.upload(screen.getByLabelText("phoneNumber.registration.file"), new File(["%PDF"], "facture.pdf", { type: "application/pdf" }));
  expect(screen.getByText("facture.pdf")).toBeTruthy();
}

describe("NumberRegistrationPanel", () => {
  it("builds the carrier's form, with known labels translated and the carrier's own otherwise, and sends it as one submission", async () => {
    const user = userEvent.setup();
    const { sent } = setup([]);
    expect(await screen.findByText(/phoneNumber\.registration\.price .*1\.35/)).toBeTruthy();
    expect(screen.getByRole("option", { name: "phoneNumber.registration.types.utility_bill" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Excerpt" })).toBeTruthy();
    await fill(user);
    await user.click(screen.getByRole("button", { name: "phoneNumber.registration.submit" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const form = sent[0]!;
    expect(form.get("businessName")).toBe("Boulangerie Martin");
    expect(JSON.parse(form.get("fields") as string)).toEqual({ business_registration_number: "123456789", "rt-cif": "B1" });
    expect(JSON.parse(form.get("address") as string)).toEqual({ street: "12 rue de la Paix", postalCode: "75002", city: "Paris" });
    expect(form.get("documentType:business_address_proof_info")).toBe("utility_bill");
    expect((form.get("document:business_address_proof_info") as File).name).toBe("facture.pdf");
  });

  it("marks each field and document the carrier flagged", async () => {
    const user = userEvent.setup();
    setup([], () => Response.json({ error: "Check the highlighted fields and documents.", code: "registration_invalid", fields: ["business_registration_number", "business_address_proof_info"] }, { status: 422 }));
    await fill(user);
    await user.click(screen.getByRole("button", { name: "phoneNumber.registration.submit" }));
    expect(await screen.findAllByText("phoneNumber.registration.check")).toHaveLength(2);
    expect(screen.getByLabelText("phoneNumber.registration.fields.business_registration_number").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("CIF").getAttribute("aria-invalid")).toBeNull();
  });

  it("shows a registration in review instead of the form, and reopens the form for one turned down", async () => {
    const user = userEvent.setup();
    setup([{ id: "registration-1", countryCode: "FR", kind: "local", status: "rejected", rejectedFields: [], monthlyPriceCents: 135 }]);
    expect(await screen.findByText("phoneNumber.registration.status.rejected")).toBeTruthy();
    expect(screen.queryByLabelText("phoneNumber.registration.businessName")).toBeNull();
    await user.click(screen.getByRole("button", { name: "phoneNumber.registration.resubmit" }));
    expect(await screen.findByLabelText("phoneNumber.registration.businessName")).toBeTruthy();
  });

  it("offers no way to send again while the carrier reviews", async () => {
    setup([{ id: "registration-1", countryCode: "FR", kind: "local", status: "in_review", rejectedFields: [], monthlyPriceCents: 135 }]);
    expect(await screen.findByText("phoneNumber.registration.status.in_review")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "phoneNumber.registration.resubmit" })).toBeNull();
  });

  it("maps partner tier refusals cleanly and hides resubmit when disallowed", async () => {
    const user = userEvent.setup();
    setup([], () => Response.json({ error: "Partner needs a paid tier.", code: "partner_number_limit_reached" }, { status: 409 }));
    await fill(user);
    await user.click(screen.getByRole("button", { name: "phoneNumber.registration.submit" }));
    expect(await screen.findByText("phoneNumber.partnerTierRequired.description")).toBeTruthy();
    cleanup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ registrations: [{ id: "registration-1", countryCode: "FR", kind: "local", status: "rejected", rejectedFields: [], monthlyPriceCents: null }] })));
    render(<QueryClientProvider client={client}><NumberRegistrationPanel allowResubmit={false} businessId="business-1" countryCode="FR" /></QueryClientProvider>);
    expect(await screen.findByText("phoneNumber.registration.status.rejected")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "phoneNumber.registration.resubmit" })).toBeNull();
  });
});
