---
title: "Save a postal address on each contact"
description: "Add a street, city, region, postal code and country to a contact from the dashboard or the API."
pubDate: 2026-12-10
locale: "en"
canonicalSlug: "contact-addresses"
category: "Product"
dashboardHref: "/contacts"
---

Contacts now have a postal address. Open a contact, click **Edit** in its menu, and fill in the street, city, state or province, postal code and country. The address shows on the contact's **Details** tab, with the country named in your dashboard's language. Clear every field to remove it.

Through the API, contacts carry an `address` object with `lines`, `city`, `region`, `postal_code` and `country`, a two-letter ISO code such as `CA`. Send it on `POST /v1/contacts` or `PATCH /v1/contacts/{contact_id}`, or send `null` to remove it. The `contact.created` webhook includes it too.
