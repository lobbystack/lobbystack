---
title: "Consulte lo que sabe su agente desde la API y MCP"
description: "Nuevos endpoints buscan en su conocimiento, responden preguntas sin respuesta, marcan mensajes como hechos y enlazan las grabaciones. El servidor MCP cubre casi toda la API."
pubDate: 2026-11-28
locale: "es"
canonicalSlug: "api-knowledge-mcp"
category: "Producto"
---

`POST /v1/knowledge/search` busca una pregunta como lo hace su agente en una llamada y devuelve los pasajes que leería, con la dirección de cada página. Úselo para comprobar lo que su agente dice de sus precios antes de que un cliente pregunte.

Las preguntas sin respuesta de la página **Conocimiento** también están en la API. `GET /v1/knowledge/questions` las enumera, las más preguntadas primero. Responder una guarda una pregunta frecuente compartida que todos los agentes usan desde entonces, y puede descartar las demás.

Otros tres endpoints completan el conjunto. `POST /v1/messages/{message_id}/done` marca un mensaje como hecho, con el nuevo permiso `messages:write`. `GET /v1/calls/{call_id}/recording` devuelve un enlace a la grabación que funciona durante 5 minutos. `GET /v1/knowledge/sources/{source_id}` ahora incluye el texto que leyó LobbyStack, y cada página indica su sitio web en `parent_id`.

El servidor MCP ahora construye sus herramientas a partir de la API, así que un asistente puede cambiar reglas, servicios y ajustes del agente, gestionar sitios web y conocimiento, y usar todo lo anterior. Las conexiones pueden recibir los permisos `knowledge:read` y `messages:write`. Cada nuevo endpoint también tiene su comando `lobbystack`, como `lobbystack knowledge search`.
