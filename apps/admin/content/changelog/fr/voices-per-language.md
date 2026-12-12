---
title: "Des voix enregistrées en français, en allemand et en espagnol"
description: "Choisissez parmi 12 nouvelles voix, et l'agent d'un nouvel espace de travail commence avec une voix enregistrée dans sa langue."
pubDate: 2026-12-11
locale: "fr"
canonicalSlug: "voices-per-language"
category: "Produit"
notify: true
dashboardHref: "/agents/primary"
---

Sous **Changer de voix**, vous pouvez maintenant choisir parmi 12 voix qu'OpenAI a enregistrées dans une seule langue : Brise et Sillage en français, Nuri, Juni et Flitz en allemand, Luciérnaga et Destello en espagnol du Mexique, Calandria, Compás et Hornero en espagnol d'Argentine, Pearl en anglais australien et Halo en anglais britannique. La liste indique l'accent de chaque voix.

L'agent d'un nouvel espace de travail commence maintenant avec une voix adaptée à sa langue client par défaut : Brise pour le français, Nuri pour l'allemand, Luciérnaga pour l'espagnol et Bossa pour le portugais. Vos agents actuels gardent leur voix.

Dans l'API, indiquez `voice` dans `PATCH /v1/receptionist` avec le nom en minuscules et sans accent, par exemple `luciernaga`.
