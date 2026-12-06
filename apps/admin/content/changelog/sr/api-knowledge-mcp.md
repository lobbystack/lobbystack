---
title: "Pretražite znanje svog agenta preko API-ja i MCP-a"
description: "Nove krajnje tačke pretražuju Vaše znanje, odgovaraju na neodgovorena pitanja, označavaju poruke kao završene i daju link do snimaka. MCP server pokriva veći deo API-ja."
pubDate: 2026-11-28
locale: "sr"
canonicalSlug: "api-knowledge-mcp"
category: "Proizvod"
---

`POST /v1/knowledge/search` traži odgovor na pitanje kao što to Vaš agent radi tokom poziva i vraća odlomke koje bi pročitao, sa adresom svake stranice. Koristite ga da proverite šta Vaš agent kaže o cenama pre nego što klijent pita.

Neodgovorena pitanja sa stranice **Znanje** sada su i u API-ju. `GET /v1/knowledge/questions` ih navodi, prvo ona koja se najčešće postavljaju. Odgovor na pitanje čuva se kao deljeno često pitanje koje od tada koriste svi agenti, a ostala možete odbaciti.

Još tri krajnje tačke zaokružuju celinu. `POST /v1/messages/{message_id}/done` označava poruku kao završenu, uz novu dozvolu `messages:write`. `GET /v1/calls/{call_id}/recording` vraća link do snimka koji radi 5 minuta. `GET /v1/knowledge/sources/{source_id}` sada sadrži tekst koji je LobbyStack pročitao, a svaka stranica navodi svoj sajt u polju `parent_id`.

MCP server sada pravi svoje alate iz API-ja, pa asistent može da menja pravila, usluge i podešavanja agenta, upravlja sajtovima i znanjem i koristi sve navedeno. Veze mogu da dobiju dozvole `knowledge:read` i `messages:write`. Svaka nova krajnja tačka ima i svoju `lobbystack` komandu, na primer `lobbystack knowledge search`.
