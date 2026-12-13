# Spec: sell numbers in Spain, Italy, Mexico, France and Germany

Status: approved by the owner on 2026-12-04

## Problem Statement

LobbyStack sells numbers in the US, Canada, Puerto Rico, the UK, Australia and New Zealand. A business in France, Germany, Spain, Italy, Mexico or Serbia can sign up, but the number step has nothing to offer it, so it never hears its agent answer a real call.

The UK, Australian and New Zealand numbers go out under one Twilio regulatory bundle per country in LobbyStack's own name. That shortcut doesn't work in the six new countries. Their regulators want the business that answers the number on the paperwork, with an address in the country and its own registry documents.

## Solution

The business submits what its country's regulator asks for, from the dashboard. LobbyStack builds the carrier's registration from it through the carrier's API, submits it, and buys the number as soon as the carrier approves. No one at LobbyStack touches the case.

The owner decided:

- **Countries**: Spain, Italy, Mexico, France and Germany
- **Price**: each number costs exactly what the carrier charges LobbyStack for it each month, with no margin, on paid plans
- **Free trials**: allowed in these countries, through the same checks as every other free trial number, the mobile verified by text among them, with the documents and the carrier's review on top
- **No manual step**: from the form to a live number, everything runs through carrier APIs

## Research

Figures come from Twilio's Regulations, Pricing and AvailablePhoneNumbers APIs on LobbyStack's account on 2026-12-04, read-only, and from Telnyx's published requirement pages. Prices are US dollars.

| Country | Carrier | Kind to sell | Non-local business | Address | Texts | Monthly price | Inbound per minute | Review |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| France | Twilio | Local (+33 1 to 5) | No | In France | No | $1.35 | $0.006 on the SIP trunk | Up to 3 business days |
| Germany | Twilio | Local | No | In the number's area code | No | $1.35 | $0.006 on the SIP trunk | Up to 3 business days |
| Mexico | Twilio | Local | No | In the region of the number's prefix | No | $6.25 | $0.006 on the SIP trunk | Up to 3 business days |
| Spain | Telnyx | Local | No | In the number's area code, proof dated within 3 months | No | From $1 | Read from the account | About 72 hours |
| Italy | Telnyx | Local | No | In Italy, proof dated within 3 months | No | From $2 | Read from the account | A few business days |
| Serbia | Telnyx | Local | No | In Serbia, proof dated within 3 months | No | From $25 | Read from the account | Weeks |

Serbia is left out for now: Telnyx charges $25 a month plus $25 upfront.

Twilio prices a phone call to a number at $0.010 a minute; the SIP trunk price above replaces it for numbers on the trunk, which every LobbyStack number joins. Telnyx doesn't publish per-country number or minute prices without an account key, and none was available for this research. Its search returns each number's monthly price, so the product reads it at search time rather than from a catalog.

### Why these carriers and kinds

- **France**: Twilio stocks local and national (+33 9) numbers, both $1.35. Mobile isn't in stock. Local numbers need a Kbis extract and a proof of address in France. The national numbers report text support in Twilio's inventory; that needs a live test before the product offers them.
- **Germany**: Twilio stocks local ($1.35) and mobile ($30) numbers. Mobile numbers text, but at 22 times the price. Both need a commercial register extract, trade licence or tax document for the registration number, the name and the address.
- **Mexico**: Twilio stocks local ($6.25), mobile ($15) and toll-free ($30) numbers. Local numbers need a business registration and a proof of address. Mobile numbers text, but also need the representative's ID and proof of their authority.
- **Spain**: Twilio publishes a Spanish regulation but has no Spanish price or stock on LobbyStack's account, so Spain goes to Telnyx. Telnyx asks for the company registration certificate, the CIF, the representative's name and phone, and an address that matches the area code.
- **Italy**: Twilio has no local or toll-free stock, and its Italian mobile numbers take texts but not calls ($45). Telnyx sells local numbers under a requirement group, which Italy makes mandatory. It asks for the representative's ID front and back, birth date and place, gender, nationality and ID details, the company registration certificate, the VAT number and an Italian address, all as PDF.
- **Serbia**: Twilio publishes a regulation with no requirements and has no stock. Telnyx sells local numbers to registered Serbian companies: representative's ID, company registration, APR registration document, a letter of intent signed within the month, contact email, and a Serbian address with proof. Open pull request #418 adds a third carrier for Serbian landlines with an Asterisk bridge and a city picker. It takes no documents through an API, so it can't run this flow. This spec uses Telnyx for Serbia and leaves #418 as a separate decision.

Every country's local numbers need an address in the country, so a business abroad can't get one. That matches the country lock: a workspace sees numbers only in the country of the browser time zone it first signed in from.

### What Twilio asks for, per country

The `GET /v2/RegulatoryCompliance/Regulations` response for `EndUserType=business`:

| Country, kind | End-user fields | Documents |
| --- | --- | --- |
| France, local | Business name, registration number, website, representative's first and last name, email | Kbis extract (`commercial_registrar_excerpt`) for name and registration number; Kbis, utility bill, tax document, rental receipt or title deed for the address |
| Germany, local | Business name, registration number, website, representative's first and last name, email, comments | Commercial register extract or tax document for the registration number; extract, trade licence or tax document for the name; the same three for the address |
| Mexico, local | Business name | Business registration for the name; registration, utility bill or government letter for the address |

The product reads these from the API at form time. The table records what the form shows today.

## Flow

The business moves through one registration per country and kind of number. An approved registration covers every later number of that kind in that country, so the second number buys at once.

1. **Country and kind**: the number step, or **Buy a number** on an agent's phone page, opens in the workspace's locked country. In a registration country it shows the kind to sell, the monthly price, and an area picker instead of a number list. The owner picks an area and, when the carrier lists them, a preferred number.
2. **Form**: the admin builds the form from the carrier's requirements, cached for a day: Twilio's Regulations API, or Telnyx's `GET /v2/requirements` with `action=ordering`. Each end-user field becomes an input, each document requirement a file input with the accepted document types, and each address requirement the address fields.
3. **Submit**: one request carries the fields and files. The admin creates, in order and storing each carrier ID before the next step:
   - Twilio: the address, the end user, each supporting document, the bundle with a status callback, its item assignments, an evaluation, then the submission
   - Telnyx: the address, each document, the requirement group with its values, then the submission for approval
   A failed evaluation returns the fields and documents the carrier flagged, deletes the carrier objects, and keeps nothing.
4. **Review**: the registration shows **In review**. Onboarding continues without the number; the browser test call works as today.
5. **Status**: Twilio calls `/api/webhooks/twilio/regulatory`, signed as its other webhooks are. The route checks the signature and queues `numberRegistration.sync`; the worker reads the bundle from Twilio and trusts nothing in the callback's body. Telnyx documents no requirement-group webhook, so a sweep every 30 minutes syncs open registrations on both carriers. A registration fails when it stays open 60 days or the carrier no longer has it. On Telnyx, only a 404 with Telnyx's resource-not-found error (`10005`) means it's gone; any other 404, such as a proxy's, fails the sync and the next one tries again. Each carrier call in a submission has a time limit (15 seconds, a minute for a document upload) and the whole submission stops at 4 minutes, so a carrier that stops answering fails the submission with a 504 and its carrier objects are deleted. A submission still in `submitting` 10 minutes after it began, such as one an admin restart cut off, fails at the next sweep.
6. **Approval**: the worker searches the saved area, takes the preferred number if it's still for sale or the first other one, and creates a number claim with the registration's carrier IDs. `phoneNumber.provision` buys and routes it as today, passing the bundle and address (Twilio) or requirement group (Telnyx) instead of the deployment's.
7. **Notifications**: approval and rejection each post a business notification and email the owner and admins. A bought number shows in the Numbers list as any other.
8. **Rejection**: the registration shows **Not approved** and **Send again**, which reopens the form empty. When the carrier names a field or document, the form marks it. The carrier's own reason text stays in the database for support, and the dashboard doesn't show it.

### Where documents live

Uploads pass through the admin's memory to the carrier in the same request: at most 10 MB a file, PDF, JPEG or PNG, and PDF only for Italy. Nothing goes to object storage, the database, logs or telemetry. LobbyStack stores the carrier's IDs for the bundle or group, end user, address and documents, the status, and the carrier's rejection reason. Field values, such as names, tax numbers and birth dates, go to the carrier and nowhere else. Deleting the business, or a registration that never reached approval, deletes the carrier's objects too. When the deleted business's number still uses its registration, the carrier refuses the deletion until the number's release goes through, so the worker tries again every 15 minutes for a day and then reports the job as failed.

## Billing at cost

Numbers in these countries bill through the extra numbers add-on that exists today: a monthly Polar subscription with one metered price on `billing.extra_numbers` at $0.01 a unit. Each month of each number sends one event whose quantity is the carrier's monthly price in US cents. No new Polar product, meter or per-country product is needed.

The differences from extra numbers today:

- **Every number costs**: plans include one number, and a number in these six countries is never the included one. `business_number_charges` gains `billed_at_cost`, and `billing.chargeExtraNumbers` bills those months even for the business's oldest number.
- **Price from the carrier**: the admin reads `getPhoneNumberMonthlyPrice` when the business opens the form and again when it submits, and stores that price with the registration. The number bills at that price.
- **Proration**: none. The carrier bills a full month from purchase, so the business pays a full month too, at the add-on's next renewal.
- **Add-on first**: a paid registration needs the add-on live before it submits, through the checkout extra numbers use.

### Free trial

The trial number costs the business nothing, and LobbyStack pays the carrier's first month. A trial covers a kind whose monthly price is $7 or less: France, Germany, Mexico, Spain and Italy local today, and not Serbia. Australia stays paid only under the same rule. When the business subscribes, the number's months start billing on the add-on, and the trial converts as it does today.

## Trial rules

- A trial registration goes through the same checks as every other free trial number: a verified email, a mobile verified by text in the number's country, with internet numbers and landlines refused, and once per business, person, phone and device, by trial and by mark. The documents and the carrier's review come on top.
- The checks run when the business sends its documents, before anything reaches the carrier, and again when the worker buys the number. A refusal is neutral: `number_trial_unavailable` with the plans, or `phone_not_accepted` for the mobile.
- On Free, the number step asks for the mobile first, then shows the documents form.
- The country lock and the blocked countries stay as they are.
- During the trial, calls transfer only to the mobile that backs it, as on every trial.
- A business that runs out of trial days before approval still gets its number if it subscribes. Without a plan, the registration stays approved and buys nothing.

## Surfaces

- **Onboarding number step**: area picker, the form, then **In review** with **Continue**
- **Agent phone page**: **Buy a number** opens the same form in a registration country without an approved registration, and buys at once with one
- **Agent phone page**: the registration's country and status (**In review**, **Approved**, **Not approved**), with **Send again** on a rejected one
- **Public API and CLI**: unchanged in the first version. A search in a registration country answers `409 number_registration_required`

Every refusal stays neutral: no copy explains the review, the documents' purpose or anti-abuse rules.

## Data, RLS and migrations

Migration 0242 adds `number_registrations`, scoped to a business. Migration 0243 adds its `trial` column, `business_number_charges.billed_at_cost`, and the functions that reserve a registered number and start its charges:

| Column | Holds |
| --- | --- |
| `business_id`, `agent_id`, `created_by` | Owner, the agent the number joins, who submitted |
| `carrier`, `country_code`, `number_kind` | Carrier and what it covers |
| `status` | `submitting`, `in_review`, `approved`, `rejected`, `failed`, `canceled` |
| `carrier_registration_id`, `carrier_end_user_id`, `carrier_address_id`, `carrier_document_ids` | Carrier IDs only |
| `selection` | Area and preferred number |
| `monthly_price_cents` | Price shown at submission |
| `trial` | Whether the number starts the trial |
| `rejection_reason`, `rejected_fields` | The carrier's reason and flagged items |
| `submitted_at`, `decided_at`, `last_synced_at` | Timeline |

The migration enables and forces row-level security with the business policy the other tenant tables use, grants the app and worker roles, and adds a unique index on one open registration per business, country and kind. `business_number_charges` gains `billed_at_cost boolean not null default false`. The highest migration on `main` today is `0238`, and open pull request #496 takes `0239`.

## Telemetry

Registered in `packages/telemetry` with a test on each production path:

- `number_registration_submitted`: country, kind, carrier, trial
- `number_registration_decided`: country, kind, carrier, outcome, hours in review
- `number_registration_number_bought`: country, kind, carrier, monthly price in cents

No event carries a field value, file name or carrier ID.

## Configuration

- `NUMBER_REGISTRATION_COUNTRIES`: the countries open to this flow, such as `FR,DE,MX`, so each country turns on when its carrier is ready
- `TELEPHONY_NUMBERS`: `ES:telnyx,IT:telnyx,*:twilio`
- `TWILIO_REGULATORY_EMAIL`: the address Twilio emails about each bundle, which its API requires

## Owner actions before launch

- Confirm the Telnyx account sells Spanish and Italian local numbers, and read their monthly and per-minute prices in the portal.
- Set `TELNYX_API_KEY` and the other Telnyx settings on production, then `TELEPHONY_NUMBERS` as above.
- Set `TWILIO_REGULATORY_EMAIL` to a mailbox someone reads.
- Set `NUMBER_REGISTRATION_COUNTRIES`, one country at a time.
- Keep `POLAR_EXTRA_NUMBERS_PRODUCT_ID` set; no new Polar product is needed.

## Pull requests

1. This spec.
2. Carrier registrars for Twilio and Telnyx, and purchases under a business's registration.
3. The lifecycle: migration 0242, the domain module, the submit and status routes, the webhook, the sync and sweep jobs, purchase on approval, notifications and telemetry.
4. Dashboard: the form and the statuses in onboarding and on the agent's phone page, in four languages. The area picker waits for a later change; the worker buys in the country when no area is set.
5. Billing at cost, the trial rules, the Help Center in English, French and Spanish, and the changelog in four languages.

## Verification

- Unit tests for each requirement mapping, status transition and refusal.
- Integration tests against a throwaway Postgres for the table's RLS and cross-tenant denial.
- End-to-end tests with the carrier fakes in `apps/admin/e2e/full-stack/`: submit, approve, number bought; reject and submit again.
- No real bundle, requirement group or number during development.

## Sources

- [Twilio: Regulatory Compliance API](https://www.twilio.com/docs/phone-numbers/regulatory/api)
- [Twilio: create and submit a bundle](https://www.twilio.com/docs/phone-numbers/regulatory/getting-started/console-create-new-bundle)
- [Telnyx: regulatory requirements API](https://developers.telnyx.com/docs/numbers/phone-numbers/regulatory-requirements)
- [Telnyx: Spain requirements](https://support.telnyx.com/en/articles/1311073-spain-did-requirements)
- [Telnyx: Italy requirements](https://support.telnyx.com/en/articles/1311462-italy-did-requirements)
- [Telnyx: Serbia requirements](https://support.telnyx.com/en/articles/5467021-serbia-did-requirements)
