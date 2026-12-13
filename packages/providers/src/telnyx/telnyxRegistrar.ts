import { asRegistrationTimeout, REGISTRATION_TIMEOUTS, RegistrationInvalidError, RegistrationMissingError, registrationInput, registrationSignal, settleAll, throwDiscardFailures, type CarrierRegistration, type NumberRegistrar, type RegistrationRequirements, type RegistrationState, type RegistrationSubmission, type RegistrationTimeouts } from "../telephony/numberRegistration";
import type { NumberKind } from "../telephony/types";
import { TelnyxApiError, type TelnyxClient } from "./telnyxClient";

type RequirementType = { id?: string; name?: string; type?: string; description?: string };
type Requirement = { requirements_types?: RequirementType[] };
type RequirementGroup = { id?: string; status?: string; regulatory_requirements?: Array<{ requirement_id?: string; status?: string }> };

/** Telnyx answers some endpoints with `{ data }` and requirement groups bare. */
function unwrap<T>(body: T | { data?: T }): T {
  return body && typeof body === "object" && "data" in body && body.data ? body.data : body as T;
}

/** Telnyx's own error for an ID it doesn't have, as its API error catalog lists it. */
const RESOURCE_NOT_FOUND = "10005";

/**
 * Telnyx answered that it has no such object. A 404 without Telnyx's
 * resource-not-found error, such as a proxy's page, says nothing about the
 * object, so the caller fails and tries again later.
 */
function notFound(error: unknown): boolean {
  return error instanceof TelnyxApiError && error.status === 404 && error.errors.some((detail) => String(detail.code) === RESOURCE_NOT_FOUND);
}

// Telnyx asks for a person's name on every address.
const ADDRESS_NAME_FIELDS = [
  { key: "first_name", label: "First name" },
  { key: "last_name", label: "Last name" },
];

/** Telnyx takes PDF everywhere, and Italy takes nothing else. */
function telnyxFileTypes(countryCode: string): string[] {
  return countryCode.toUpperCase() === "IT" ? ["application/pdf"] : ["application/pdf", "image/jpeg", "image/png"];
}

/**
 * Reads Telnyx's ordering requirements into the form the dashboard shows:
 * a textual requirement is a field, a document requirement a file, and an
 * address requirement the address, which also needs a person's name.
 */
export function telnyxRequirements(requirement: Requirement, input: { countryCode: string; kind: NumberKind }): RegistrationRequirements {
  const types = (requirement.requirements_types ?? []).filter((type) => type.id);
  const address = types.some((type) => type.type === "address");
  const fields = types.filter((type) => type.type === "textual").map((type) => ({ key: type.id!, label: type.name ?? type.id!, ...(type.description ? { description: type.description } : {}), input: registrationInput(type.name ?? "") }));
  if (address) fields.push(...ADDRESS_NAME_FIELDS.map((field) => ({ ...field, input: "text" as const })));
  const documents = types.filter((type) => type.type === "document").map((type) => ({ key: type.id!, label: type.name ?? type.id!, ...(type.description ? { description: type.description } : {}), types: [{ type: type.id!, label: type.name ?? type.id! }] }));
  return { carrier: "telnyx", countryCode: input.countryCode.toUpperCase(), kind: input.kind, fields, documents, address, fileTypes: telnyxFileTypes(input.countryCode) };
}

/** Telnyx requirement groups in a business's own name. Telnyx sends no status webhook for them, so the worker polls. */
export function createTelnyxRegistrar(telnyx: TelnyxClient, timeouts: RegistrationTimeouts = REGISTRATION_TIMEOUTS): NumberRegistrar {
  // Every call has a limit. A submission's calls also share its deadline, but its cleanup doesn't, so the cleanup still runs after a timeout.
  const client = telnyx.withSignal(() => registrationSignal(timeouts.requestMs));
  async function requirement(input: { countryCode: string; kind: NumberKind }, api: TelnyxClient = client): Promise<Requirement> {
    const first = (await api.get<{ data?: Requirement[] }>("/requirements", { "filter[country_code]": input.countryCode.toUpperCase(), "filter[phone_number_type]": input.kind, "filter[action]": "ordering" })).data?.[0];
    if (!first) throw new Error(`Telnyx has no ordering requirements for ${input.kind} numbers in ${input.countryCode.toUpperCase()}.`);
    return first;
  }

  const registrar: NumberRegistrar = {
    carrier: "telnyx",
    requirements: async (input) => telnyxRequirements(await requirement(input), input),
    submit: async (input: RegistrationSubmission) => {
      const deadline = AbortSignal.timeout(timeouts.submitMs);
      const api = telnyx.withSignal(() => registrationSignal(timeouts.requestMs, deadline));
      const upload = telnyx.withSignal(() => registrationSignal(timeouts.uploadMs, deadline));
      const created: CarrierRegistration = { registrationId: "", documentIds: [] };
      try {
        const types = (await requirement(input, api)).requirements_types ?? [];
        const values: Array<{ requirement_id: string; field_value: string }> = [];
        for (const type of types) {
          if (!type.id) continue;
          if (type.type === "address") {
            if (!input.address) throw new RegistrationInvalidError(["address"]);
            created.addressId ??= String(unwrap(await api.post<{ data?: { id?: string | number } }>("/addresses", {
              business_name: input.businessName,
              first_name: input.fields.first_name ?? "",
              last_name: input.fields.last_name ?? "",
              street_address: input.address.street,
              locality: input.address.city,
              ...(input.address.region ? { administrative_area: input.address.region } : {}),
              postal_code: input.address.postalCode,
              country_code: input.address.countryCode.toUpperCase(),
              customer_reference: input.label,
            }) as { id?: string | number }).id ?? "");
            values.push({ requirement_id: type.id, field_value: created.addressId });
          } else if (type.type === "document") {
            const document = input.documents.find((item) => item.key === type.id);
            if (!document) throw new RegistrationInvalidError([type.id]);
            const id = String(unwrap(await upload.post<{ data?: { id?: string } }>("/documents", { file: Buffer.from(document.file.bytes).toString("base64"), filename: document.file.name, customer_reference: input.label }) as { id?: string }).id ?? "");
            created.documentIds.push(id);
            values.push({ requirement_id: type.id, field_value: id });
          } else if (type.type === "textual") {
            const value = input.fields[type.id]?.trim();
            if (!value) throw new RegistrationInvalidError([type.id]);
            values.push({ requirement_id: type.id, field_value: value });
          }
        }
        const group = unwrap(await api.post<RequirementGroup | { data?: RequirementGroup }>("/requirement_groups", { country_code: input.countryCode.toUpperCase(), phone_number_type: input.kind, action: "ordering", customer_reference: input.label, regulatory_requirements: values }));
        if (!group.id) throw new Error("Telnyx created a requirement group without an id.");
        created.registrationId = group.id;
        await api.post(`/requirement_groups/${group.id}/submit_for_approval`, {});
        return created;
      } catch (error) {
        await registrar.discard(created).catch(() => undefined);
        throw asRegistrationTimeout(error, "Telnyx");
      }
    },
    status: async ({ registrationId }): Promise<RegistrationState> => {
      const group = unwrap(await client.get<RequirementGroup | { data?: RequirementGroup }>(`/requirement_groups/${registrationId}`).catch((error: unknown) => {
        throw notFound(error) ? new RegistrationMissingError(registrationId, error) : error;
      }));
      const status = group.status?.toLowerCase().replace(/_/g, "-") ?? "";
      if (status === "approved") return { status: "approved", flagged: [] };
      if (["declined", "rejected", "unapproved", "expired"].includes(status)) {
        const flagged = (group.regulatory_requirements ?? []).filter((item) => item.requirement_id && /declin|reject/i.test(item.status ?? "")).map((item) => item.requirement_id!);
        return { status: "rejected", flagged, reason: status };
      }
      return { status: "in_review", flagged: [] };
    },
    discard: async (registration) => {
      const failures = await settleAll([
        ...(registration.registrationId ? [() => client.delete(`/requirement_groups/${registration.registrationId}`)] : []),
        ...registration.documentIds.map((id) => () => client.delete(`/documents/${id}`)),
      ], notFound);
      if (registration.addressId) failures.push(...await settleAll([() => client.delete(`/addresses/${registration.addressId}`)], notFound));
      throwDiscardFailures(failures);
    },
  };
  return registrar;
}
