---
title: "Interrogez les connaissances de votre agent depuis l'API et MCP"
description: "De nouveaux points de terminaison cherchent dans vos connaissances, répondent aux questions sans réponse, marquent les messages comme faits et lient les enregistrements. MCP couvre presque toute l'API."
pubDate: 2026-11-28
locale: "fr"
canonicalSlug: "api-knowledge-mcp"
category: "Produit"
---

`POST /v1/knowledge/search` cherche une question comme votre agent le fait pendant un appel et renvoie les passages qu'il lirait, avec l'adresse de chaque page. Servez-vous-en pour vérifier ce que votre agent dit de vos prix avant qu'un client le demande.

Les questions sans réponse de la page **Connaissances** sont aussi dans l'API. `GET /v1/knowledge/questions` les liste, les plus posées d'abord. Répondre à une question enregistre une FAQ partagée que tous les agents utilisent ensuite, et vous pouvez ignorer les autres.

Trois autres points de terminaison complètent le tout. `POST /v1/messages/{message_id}/done` marque un message comme fait, avec la nouvelle portée `messages:write`. `GET /v1/calls/{call_id}/recording` renvoie un lien vers l'enregistrement qui fonctionne pendant 5 minutes. `GET /v1/knowledge/sources/{source_id}` inclut maintenant le texte que LobbyStack a lu, et chaque page nomme son site web dans `parent_id`.

Le serveur MCP construit maintenant ses outils à partir de l'API : un assistant peut modifier les règles, les services et les réglages de l'agent, gérer les sites web et les connaissances, et utiliser tout ce qui précède. Les connexions peuvent recevoir les portées `knowledge:read` et `messages:write`. Chaque nouveau point de terminaison a aussi sa commande `lobbystack`, comme `lobbystack knowledge search`.
