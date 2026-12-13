import { asRegistrationTimeout, RegistrationInvalidError, RegistrationMissingError, REGISTRATION_FILE_TYPES, REGISTRATION_TIMEOUTS, registrationInput, registrationSignal, settleAll, throwDiscardFailures, type CarrierRegistration, type NumberRegistrar, type RegistrationDocument, type RegistrationField, type RegistrationRequirements, type RegistrationState, type RegistrationSubmission, type RegistrationTimeouts } from "../telephony/numberRegistration";
import type { NumberKind } from "../telephony/types";

type Fetch = typeof fetch;

const NUMBERS = "https://numbers.twilio.com/v2/RegulatoryCompliance";
const UPLOAD = "https://numbers-upload.twilio.com/v2/RegulatoryCompliance/SupportingDocuments";

type DetailedField = { machine_name?: string; friendly_name?: string; description?: string };
type AcceptedDocument = { type?: string; name?: string; fields?: string[]; detailed_fields?: DetailedField[] };
type DocumentRequirement = { name?: string; requirement_name?: string; description?: string; accepted_documents?: AcceptedDocument[] };
type Regulation = { sid?: string; requirements?: { end_user?: Array<{ fields?: string[]; detailed_fields?: DetailedField[] }>; supporting_document?: DocumentRequirement[][] } };
type Evaluation = { status?: string; results?: Array<{ passed?: boolean; requirement_name?: string; failure_reason?: string; invalid?: Array<{ object_field?: string; failure_reason?: string }> }> };

/**
 * Twilio answered an error status. The message names the status and Twilio's
 * error code, never Twilio's own message, which can quote a submitted value
 * such as a name or an ID number into the logs.
 */
export class TwilioRegulatoryError extends Error {
  readonly status: number;
  readonly code: number | undefined;
  constructor(status: number, body: { code?: number; message?: string } | null, path: string) {
    super(`Twilio ${path} answered ${status}${typeof body?.code === "number" ? ` with error ${body.code}` : ""}.`);
    this.name = "TwilioRegulatoryError";
    this.status = status;
    this.code = body?.code;
  }
}

function notFound(error: unknown): boolean {
  return error instanceof TwilioRegulatoryError && error.status === 404;
}

function numberType(kind: NumberKind): string {
  return kind === "toll_free" ? "toll-free" : kind;
}

const ADDRESS_FIELD = "address_sids";

/** The kind of a Regulations API field, read from the regulation, with its label. */
function fieldOf(key: string, details: DetailedField[]): RegistrationField {
  const detail = details.find((field) => field.machine_name === key);
  return { key, label: detail?.friendly_name ?? key, ...(detail?.description ? { description: detail.description } : {}), input: registrationInput(key) };
}

/**
 * Reads one regulation into the form the dashboard shows. The end user's
 * fields come first, then any field a document needs that the end user
 * doesn't carry, such as an ID's number. A document requirement with
 * alternatives takes its first. A document field `address_sids` means the
 * document proves an address, so the form asks for one.
 */
export function twilioRequirements(regulation: Regulation, input: { countryCode: string; kind: NumberKind }): RegistrationRequirements {
  const endUser = regulation.requirements?.end_user?.[0];
  const details = [...(endUser?.detailed_fields ?? [])];
  const keys = [...(endUser?.fields ?? endUser?.detailed_fields?.map((field) => field.machine_name ?? "") ?? [])].filter(Boolean);
  const documents: RegistrationDocument[] = [];
  let address = false;
  for (const alternatives of regulation.requirements?.supporting_document ?? []) {
    const requirement = alternatives[0];
    if (!requirement?.requirement_name) continue;
    const accepted = requirement.accepted_documents ?? [];
    for (const document of accepted) {
      details.push(...(document.detailed_fields ?? []));
      for (const field of document.fields ?? []) {
        if (field === ADDRESS_FIELD) address = true;
        else if (!keys.includes(field)) keys.push(field);
      }
    }
    documents.push({ key: requirement.requirement_name, label: requirement.name ?? requirement.requirement_name, ...(requirement.description ? { description: requirement.description } : {}), types: accepted.filter((document) => document.type).map((document) => ({ type: document.type!, label: document.name ?? document.type! })) });
  }
  // The business name is asked for on its own.
  const fields = keys.filter((key) => key !== "business_name").map((key) => fieldOf(key, details));
  return { carrier: "twilio", countryCode: input.countryCode.toUpperCase(), kind: input.kind, fields, documents, address, fileTypes: REGISTRATION_FILE_TYPES };
}

/**
 * Twilio's Regulatory Compliance API, for bundles in a business's own name.
 * It talks to the API over fetch, as the SDK has no upload for supporting
 * documents.
 */
export function createTwilioRegistrar(config: { accountSid: string; authToken: string; email?: string | undefined; fetch?: Fetch; timeouts?: RegistrationTimeouts }): NumberRegistrar {
  const call = config.fetch ?? ((...args: Parameters<Fetch>) => fetch(...args));
  const timeouts = config.timeouts ?? REGISTRATION_TIMEOUTS;
  const authorization = `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString("base64")}`;
  const addresses = `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Addresses`;

  /**
   * Every call has a limit, an upload a longer one. A submission's calls also
   * pass its deadline, but its cleanup doesn't, so the cleanup still runs
   * after a timeout.
   */
  async function request<T>(method: string, url: string, body?: URLSearchParams | FormData, deadline?: AbortSignal): Promise<T> {
    const signal = registrationSignal(body instanceof FormData ? timeouts.uploadMs : timeouts.requestMs, deadline);
    const response = await call(url, { method, signal, headers: { authorization, ...(body instanceof URLSearchParams ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(body ? { body } : {}) });
    const text = await response.text();
    const parsed = text ? JSON.parse(text) as T & { code?: number; message?: string } : null;
    if (!response.ok) throw new TwilioRegulatoryError(response.status, parsed, new URL(url).pathname);
    return parsed as T;
  }
  const form = (values: Record<string, string | undefined>) => {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) if (value !== undefined) body.set(key, value);
    return body;
  };

  async function regulation(input: { countryCode: string; kind: NumberKind }, deadline?: AbortSignal): Promise<Regulation> {
    const query = new URLSearchParams({ IsoCountry: input.countryCode.toUpperCase(), NumberType: numberType(input.kind), EndUserType: "business", IncludeConstraints: "true" });
    const found = (await request<{ results?: Regulation[] }>("GET", `${NUMBERS}/Regulations?${query}`, undefined, deadline)).results?.[0];
    if (!found) throw new Error(`Twilio has no business regulation for ${input.kind} numbers in ${input.countryCode.toUpperCase()}.`);
    return found;
  }

  async function flaggedBy(bundleSid: string, evaluation?: Evaluation): Promise<{ flagged: string[]; reason?: string }> {
    const latest = evaluation ?? (await request<{ results?: Evaluation[] }>("GET", `${NUMBERS}/Bundles/${bundleSid}/Evaluations?PageSize=1`)).results?.[0];
    const failed = (latest?.results ?? []).filter((result) => result.passed === false);
    const flagged = [...new Set(failed.flatMap((result) => [result.requirement_name, ...(result.invalid ?? []).map((item) => item.object_field)]).filter((key): key is string => Boolean(key)))];
    const reason = failed.map((result) => result.failure_reason ?? result.invalid?.[0]?.failure_reason).find(Boolean);
    return { flagged, ...(reason ? { reason } : {}) };
  }

  const registrar: NumberRegistrar = {
    carrier: "twilio",
    requirements: async (input) => twilioRequirements(await regulation(input), input),
    submit: async (input: RegistrationSubmission) => {
      const deadline = AbortSignal.timeout(timeouts.submitMs);
      const created: CarrierRegistration & { endUserId?: string } = { registrationId: "", documentIds: [] };
      try {
        const read = await regulation(input, deadline);
        const requirements = twilioRequirements(read, input);
        const endUserKeys = new Set(read.requirements?.end_user?.[0]?.fields ?? []);
        const regulationDocuments = read.requirements?.supporting_document?.map((alternatives) => alternatives[0]) ?? [];
        if (requirements.address) {
          if (!input.address) throw new RegistrationInvalidError(["address"]);
          created.addressId = (await request<{ sid: string }>("POST", `${addresses}.json`, form({ CustomerName: input.businessName, FriendlyName: input.label, Street: input.address.street, City: input.address.city, Region: input.address.region ?? input.address.city, PostalCode: input.address.postalCode, IsoCountry: input.address.countryCode.toUpperCase() }), deadline)).sid;
        }
        const values: Record<string, string> = { ...input.fields, business_name: input.businessName };
        const endUserAttributes = Object.fromEntries(Object.entries(values).filter(([key]) => endUserKeys.has(key)));
        created.endUserId = (await request<{ sid: string }>("POST", `${NUMBERS}/EndUsers`, form({ FriendlyName: input.label, Type: "business", Attributes: JSON.stringify(endUserAttributes) }), deadline)).sid;
        for (const document of input.documents) {
          const accepted = regulationDocuments.find((requirement) => requirement?.requirement_name === document.key)?.accepted_documents?.find((type) => type.type === document.type);
          if (!accepted) throw new RegistrationInvalidError([document.key]);
          const attributes: Record<string, unknown> = {};
          for (const field of accepted.fields ?? []) {
            if (field === ADDRESS_FIELD) attributes[field] = created.addressId ? [created.addressId] : [];
            else if (values[field] !== undefined) attributes[field] = values[field];
          }
          const upload = new FormData();
          upload.set("FriendlyName", input.label);
          upload.set("Type", document.type);
          upload.set("Attributes", JSON.stringify(attributes));
          upload.set("File", new Blob([new Uint8Array(document.file.bytes)], { type: document.file.contentType }), document.file.name);
          created.documentIds.push((await request<{ sid: string }>("POST", UPLOAD, upload, deadline)).sid);
        }
        created.registrationId = (await request<{ sid: string }>("POST", `${NUMBERS}/Bundles`, form({ FriendlyName: input.label, Email: config.email, StatusCallback: input.statusCallbackUrl, IsoCountry: input.countryCode.toUpperCase(), NumberType: numberType(input.kind), EndUserType: "business" }), deadline)).sid;
        for (const objectSid of [created.endUserId, ...created.documentIds]) await request("POST", `${NUMBERS}/Bundles/${created.registrationId}/ItemAssignments`, form({ ObjectSid: objectSid }), deadline);
        const evaluation = await request<Evaluation>("POST", `${NUMBERS}/Bundles/${created.registrationId}/Evaluations`, form({}), deadline);
        if (evaluation.status !== "compliant") throw new RegistrationInvalidError((await flaggedBy(created.registrationId, evaluation)).flagged);
        await request("POST", `${NUMBERS}/Bundles/${created.registrationId}`, form({ Status: "pending-review" }), deadline);
        return created;
      } catch (error) {
        await registrar.discard(created).catch(() => undefined);
        throw asRegistrationTimeout(error, "Twilio");
      }
    },
    status: async ({ registrationId }): Promise<RegistrationState> => {
      const bundle = await request<{ status?: string }>("GET", `${NUMBERS}/Bundles/${registrationId}`).catch((error: unknown) => {
        throw notFound(error) ? new RegistrationMissingError(registrationId, error) : error;
      });
      if (bundle.status === "twilio-approved" || bundle.status === "provisionally-approved") return { status: "approved", flagged: [] };
      if (bundle.status === "twilio-rejected") return { status: "rejected", ...await flaggedBy(registrationId).catch(() => ({ flagged: [] })) };
      return { status: "in_review", flagged: [] };
    },
    discard: async (registration) => {
      const failures = await settleAll([
        ...(registration.registrationId ? [() => request("DELETE", `${NUMBERS}/Bundles/${registration.registrationId}`)] : []),
        ...(registration.endUserId ? [() => request("DELETE", `${NUMBERS}/EndUsers/${registration.endUserId}`)] : []),
        ...registration.documentIds.map((sid) => () => request("DELETE", `${NUMBERS}/SupportingDocuments/${sid}`)),
      ], notFound);
      // Twilio refuses to delete an address a document still names, so it goes last.
      if (registration.addressId) failures.push(...await settleAll([() => request("DELETE", `${addresses}/${registration.addressId}.json`)], notFound));
      throwDiscardFailures(failures);
    },
  };
  return registrar;
}
