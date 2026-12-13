---
title: "Voces grabadas en francés, alemán y español"
description: "Elija entre 12 voces más, y el agente de un espacio de trabajo nuevo empieza con una voz grabada en su idioma."
pubDate: 2026-12-11
locale: "es"
canonicalSlug: "voices-per-language"
category: "Producto"
notify: true
dashboardHref: "/agents/primary"
---

En **Cambiar voz**, ahora puede elegir entre 12 voces que OpenAI grabó en un solo idioma: Brise y Sillage en francés, Nuri, Juni y Flitz en alemán, Luciérnaga y Destello en español de México, Calandria, Compás y Hornero en español de Argentina, Pearl en inglés australiano y Halo en inglés británico. La lista muestra el acento de cada voz.

El agente de un espacio de trabajo nuevo ahora empieza con una voz para su idioma predeterminado del cliente: Brise para el francés, Nuri para el alemán, Luciérnaga para el español y Bossa para el portugués. Sus agentes actuales conservan su voz.

En la API, envíe `voice` en `PATCH /v1/receptionist` con el nombre en minúsculas y sin tildes, por ejemplo `luciernaga`.
