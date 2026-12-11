---
title: "Voices recorded in French, German and Spanish"
description: "Pick from 12 more voices, and a new workspace's agent starts on a voice recorded in its language."
pubDate: 2026-12-11
locale: "en"
canonicalSlug: "voices-per-language"
category: "Product"
notify: true
dashboardHref: "/agents/primary"
---

Under **Change voice**, you can now pick from 12 voices that OpenAI recorded in one language: Brise and Sillage in French, Nuri, Juni and Flitz in German, Luciérnaga and Destello in Mexican Spanish, Calandria, Compás and Hornero in Argentine Spanish, Pearl in Australian English and Halo in British English. The list shows the accent of each voice.

A new workspace's agent now starts on a voice for its default customer language: Brise for French, Nuri for German, Luciérnaga for Spanish and Bossa for Portuguese. Agents you already have keep their voice.

In the API, set `voice` on `PATCH /v1/receptionist` to the name in lowercase without accents, such as `luciernaga`.
