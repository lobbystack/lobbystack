---
title: "Enregistrez une adresse postale sur chaque contact"
description: "Ajoutez la rue, la ville, la province, le code postal et le pays d'un contact depuis le tableau de bord ou l'API."
pubDate: 2026-12-10
locale: "fr"
canonicalSlug: "contact-addresses"
category: "Produit"
dashboardHref: "/contacts"
---

Vos contacts ont maintenant une adresse postale. Ouvrez un contact, cliquez sur **Modifier** dans son menu, puis remplissez la rue, la ville, la province ou l'État, le code postal et le pays. L'adresse s'affiche dans l'onglet **Détails** du contact, avec le nom du pays dans la langue de votre tableau de bord. Pour la retirer, videz tous ses champs.

Dans l'API, chaque contact porte un objet `address` avec `lines`, `city`, `region`, `postal_code` et `country`, un code ISO à deux lettres comme `CA`. Envoyez-le avec `POST /v1/contacts` ou `PATCH /v1/contacts/{contact_id}`, ou envoyez `null` pour le retirer. Le webhook `contact.created` l'inclut aussi.
