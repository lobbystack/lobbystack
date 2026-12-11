---
title: "Sačuvajte poštansku adresu za svaki kontakt"
description: "Dodajte ulicu, grad, region, poštanski broj i državu kontakta iz kontrolne table ili preko API-ja."
pubDate: 2026-12-10
locale: "sr"
canonicalSlug: "contact-addresses"
category: "Proizvod"
dashboardHref: "/contacts"
---

Kontakti sada imaju poštansku adresu. Otvorite kontakt, kliknite na **Izmeni** u njegovom meniju i popunite ulicu, grad, region ili okrug, poštanski broj i državu. Adresa se prikazuje na kartici **Detalji** kontakta, a ime države piše na jeziku vaše kontrolne table. Da biste je uklonili, ispraznite sva njena polja.

U API-ju svaki kontakt ima objekat `address` sa poljima `lines`, `city`, `region`, `postal_code` i `country`, dvoslovnim ISO kodom kao što je `CA`. Pošaljite ga uz `POST /v1/contacts` ili `PATCH /v1/contacts/{contact_id}`, ili pošaljite `null` da biste ga uklonili. Webhook `contact.created` ga takođe sadrži.
