---
title: "Glasovi snimljeni na francuskom, nemačkom i španskom"
description: "Birajte između još 12 glasova, a agent novog radnog prostora počinje sa glasom snimljenim na njegovom jeziku."
pubDate: 2026-12-11
locale: "sr"
canonicalSlug: "voices-per-language"
category: "Proizvod"
notify: true
dashboardHref: "/agents/primary"
---

U delu **Promeni glas** sada možete da birate između 12 glasova koje je OpenAI snimio na jednom jeziku: Brise i Sillage na francuskom, Nuri, Juni i Flitz na nemačkom, Luciérnaga i Destello na meksičkom španskom, Calandria, Compás i Hornero na argentinskom španskom, Pearl na australijskom engleskom i Halo na britanskom engleskom. Lista prikazuje akcenat svakog glasa.

Agent novog radnog prostora sada počinje sa glasom za podrazumevani jezik klijenata: Brise za francuski, Nuri za nemački, Luciérnaga za španski i Bossa za portugalski. Vaši postojeći agenti zadržavaju svoj glas.

U API-ju postavite `voice` u `PATCH /v1/receptionist` na naziv malim slovima bez akcenata, na primer `luciernaga`.
