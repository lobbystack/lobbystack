---
title: "Search what your agent knows from the API and MCP"
description: "New endpoints search your knowledge, answer unanswered questions, mark messages done and link to call recordings. The MCP server now has a tool for most of the API."
pubDate: 2026-11-28
locale: "en"
canonicalSlug: "api-knowledge-mcp"
category: "Product"
---

`POST /v1/knowledge/search` looks a question up the way your agent does on a call and returns the passages it would read, with each page's address. Use it to check what your agent says about prices before a customer asks.

The unanswered questions from the **Knowledge** page are in the API too. `GET /v1/knowledge/questions` lists them, most asked first. Answering one saves a shared FAQ that every agent uses from then on, and you can dismiss the rest.

Three more endpoints round it out. `POST /v1/messages/{message_id}/done` marks a message handled, with the new `messages:write` scope. `GET /v1/calls/{call_id}/recording` returns a link to the recording that works for 5 minutes. `GET /v1/knowledge/sources/{source_id}` now includes the text LobbyStack read, and each page names its website in `parent_id`.

The MCP server now builds its tools from the API, so an assistant can change rules, services and agent settings, manage websites and knowledge, and use everything above. Connections can be granted `knowledge:read` and `messages:write`. Every new endpoint also has a `lobbystack` command, such as `lobbystack knowledge search`.
