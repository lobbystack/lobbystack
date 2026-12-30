---
title: "Recepcionista con IA en n8n o con vibe coding"
seoTitle: "Agente de voz IA: n8n, vibe coding o plataforma"
description: "¿Agente de voz IA en n8n, una app hecha con vibe coding o una plataforma lista? Compare configuración, costos, latencia, reservas, mantenimiento y cumplimiento."
pubDate: 2026-12-01T09:00:00-05:00
updatedDate: 2026-12-01T09:00:00-05:00
author: "Equipo de LobbyStack"
category: "Comparativas"
featured: false
coverImage: "/illustrations/n8n-ai-receptionist-hero.webp"
coverImageAlt: "Portada crema con una sombra suave y el título en inglés «n8n AI receptionist vs vibe coding: which to build?»"
locale: "es"
canonicalSlug: "n8n-ai-receptionist"
---

Una recepcionista con IA en n8n combina una plataforma de **agente de voz IA**, como Vapi o Retell, que contesta el teléfono y habla, con flujos de n8n que revisan su calendario y agendan. El vibe coding consiste en pedirle a una herramienta de código con IA que escriba toda la aplicación sobre el modelo de voz de OpenAI. Las dos opciones funcionan. n8n le da la demo más rápida, el vibe coding el mayor control, y una plataforma lista atiende primero a clientes reales.

Desarrollamos LobbyStack, una recepcionista con IA alojada y de código abierto, así que tenga eso en cuenta al leernos. Esta guía compara los tres caminos en lo que encontrará después de la demo: configuración, costo mensual, calidad de llamada, reservas, mantenimiento y cumplimiento. Precios revisados el 1 de diciembre de 2026.

## Las tres formas de crear un agente de voz IA

- **n8n con una plataforma de voz.** Vapi, Retell o ElevenLabs maneja el número, la voz y el modelo. Cuando quien llama pide un horario, la plataforma llama a un webhook de n8n, y el flujo consulta Google Calendar y devuelve una respuesta.
- **Una app hecha con vibe coding.** Usted le describe la recepcionista a Claude Code, Cursor o una herramienta parecida, y esta escribe un servidor que conecta un operador telefónico con el modelo GPT-Live de OpenAI, más las herramientas de reserva, el almacenamiento y un panel.
- **Una plataforma lista, con automatizaciones alrededor.** Un producto de recepcionista contesta y agenda, y usted usa sus webhooks, su API o su servidor MCP para conectarlo con su CRM, Slack o n8n.

## ¿Cómo se comparan los tres caminos?

| | n8n + plataforma de voz | App con vibe coding | Plataforma lista |
| --- | --- | --- | --- |
| Primera llamada de prueba | Rápida, una vez configurada la plataforma de voz | Más lenta: primero operador, modelo y servidor | La más rápida: importe su sitio y llame |
| Quién maneja el audio | Vapi, Retell o ElevenLabs | Su código y OpenAI | La plataforma |
| Reservas | Las arma con nodos de calendario | Las programa usted | Incluidas |
| Cuando falla una herramienta | El mensaje de error de la plataforma de voz | Lo que haga su código | Problema del proveedor |
| Mantenimiento | Cambios de dos proveedores, más sus flujos | Cada cambio de proveedor, más su código | El del proveedor |
| Para quién | Equipos que ya usan n8n | Desarrolladores que quieren controlar todo | Negocios que necesitan atender llamadas ya |

## ¿Cuánto tarda la configuración?

**n8n:** la primera llamada a una herramienta funciona pronto. Vapi publica una [plantilla inicial de n8n](https://docs.vapi.ai/tools/integrations/n8n) con tres nodos (Webhook, Code, Respond to Webhook) que le dice al agente si un negocio está abierto. La recepcionista toma más tiempo, porque esa plantilla "no tiene en cuenta los feriados ni la disponibilidad de citas". Usted construye la disponibilidad, las reservas, los cambios, las cancelaciones, los mensajes y las transferencias, un flujo a la vez.

**Vibe coding:** el primer prompt produce código rápido, y lo que toma tiempo es todo lo que lo rodea. Abre una cuenta de la API de OpenAI, compra un número a un operador, conecta ambos por SIP o con un puente de audio, aloja un servidor con una dirección HTTPS pública y registra una app de Google Cloud para acceder al calendario. Nuestra guía para [crear una recepcionista con IA sobre GPT-Live](/es/blog/how-to-build-an-ai-receptionist/) detalla cada pieza.

**Una plataforma:** casi toda la configuración son los datos de su negocio. En LobbyStack ingresa su sitio web, la plataforma importa sus servicios, horarios y preguntas frecuentes, y usted prueba el agente en su navegador o [elige un número](https://docs.lobbystack.com/es/quickstart). Conectar Google Calendar, Cal.com o Calendly requiere iniciar sesión y elegir un calendario.

## ¿Cuánto cuesta al mes una recepcionista con IA?

Por minuto, los dos caminos de "construir" cuestan menos que una plataforma. La diferencia es su tiempo, que ninguna línea de abajo incluye.

**Supuestos:** 500 minutos de llamadas al mes, unas 165 llamadas de tres minutos, precios de EE. UU. antes de impuestos, revisados el 1 de diciembre de 2026.

| Concepto | n8n + Vapi | Vibe coding sobre GPT-Live | LobbyStack Pro |
| --- | --- | --- | --- |
| Voz y modelo | $41 a $65 | $25 | Incluido |
| Número y minutos | $0 con el número incluido de Vapi | Unos $5.40 en Twilio | Incluido |
| Flujos o backend | 20 € por n8n Starter | Modelo de backend, servidor y base de datos | Incluido |
| Herramienta de código | Ninguna | $8 a $17 al mes | Ninguna |
| Total | $41 a $65, más 20 € | Unos $30, más backend, hosting y herramienta de código | $100, o $80 con facturación anual |

De dónde salen las cifras:

- **Vapi:** su [calculadora de precios](https://vapi.ai/pricing) estima de $82 a $129 por 1,000 minutos con Deepgram, un modelo de OpenAI y una voz de ElevenLabs, incluida la tarifa de alojamiento de Vapi de $0.05 por minuto. La mitad da $41 a $65. El plan incluye un número de Vapi. [Retell](https://www.retellai.com/pricing) publica de $0.07 a $0.31 por minuto.
- **n8n:** [Starter](https://n8n.io/pricing/) cuesta 20 € al mes con facturación anual por 2,500 ejecuciones de flujo. Cada llamada a una herramienta durante una llamada es una ejecución, así que tres consultas por llamada usan unas 500 al mes. La edición Community autoalojada solo cuesta el servidor.
- **GPT-Live:** la [página del modelo](https://developers.openai.com/api/docs/models/gpt-live-1) de OpenAI indica $0.05 por minuto, así que 500 minutos cuestan $25. El modelo de backend que responde sus preguntas cuesta aparte.
- **Twilio:** un número local de EE. UU. cuesta $1.15 al mes, y recibir llamadas $0.0085 por minuto ([precios de Twilio Voice](https://www.twilio.com/en-us/voice/pricing/us)), así que 500 minutos cuestan $4.25.
- **Herramientas de código:** Cursor Plus cuesta $8 al mes ([precios de Cursor](https://cursor.com/pricing)) y Claude Pro $17 al mes con facturación anual ([precios de Claude](https://claude.com/pricing)).
- **LobbyStack:** Pro cuesta $100 al mes por 500 minutos, o $80 con facturación anual ([precios](/es/pricing/)). Starter cuesta $30 por 150 minutos y luego $0.20 por minuto. LobbyStack cuenta por segundo y no cobra el spam ni las llamadas de menos de 10 segundos.

## ¿Qué camino suena mejor en una llamada?

En una configuración con n8n, el audio nunca pasa por n8n. La plataforma de voz maneja el habla, los turnos y el modelo, así que la llamada suena tan bien como la plataforma y los modelos que elija. n8n agrega demora cuando el agente busca un dato: la plataforma envía una solicitud HTTP a su flujo, el flujo consulta Google Calendar y la respuesta regresa. Vapi puede decir una frase de espera mientras tanto, como "Déjeme revisar".

Un flujo lento o roto se convierte en silencio o en una respuesta equivocada. La [herramienta API Request](https://docs.vapi.ai/tools/api-request/reliability) de Vapi espera 20 segundos por defecto y no reintenta tras un tiempo agotado o un error. Vapi también advierte que una solicitud que agotó el tiempo puede terminar igual de su lado: quien llama puede oír que la reserva falló mientras el evento aparece en el calendario. En n8n Cloud Starter corren cinco ejecuciones a la vez y las demás [esperan en una cola](https://docs.n8n.io/deploy/use-n8n-cloud/understand-concurrency/), así que una hora de mucho trabajo puede volver lentas las consultas de cada llamada.

Una app hecha con vibe coding sobre GPT-Live puede sonar muy bien, porque usa el mismo modelo que ChatGPT Voice. Las rarezas le toca descubrirlas a usted. Un ejemplo de nuestros registros: GPT-Live espera a que quien llama hable primero, así que enviamos una orden de saludo cuando la llamada se conecta. Del 3 al 8 de octubre de 2026, el modelo saludó a partir de esa orden en 24 de 40 llamadas, y tuvimos que agregar reintentos para el resto.

Una plataforma carga con ese trabajo por usted. LobbyStack atiende cada llamada con GPT-Live y sigue hablando mientras agenda.

## ¿Quién construye las reservas y la lógica del calendario?

Las reservas concentran la mayoría de los casos difíciles de una recepcionista. Necesita:

- los horarios libres en la zona horaria de quien llama, según su horario y la duración de cada servicio
- una verificación para que dos personas no tomen el mismo horario
- una forma de mover o cancelar una cita, después de confirmar la identidad de quien llama
- una confirmación por SMS y un recordatorio
- un plan alternativo cuando el calendario no responde

**n8n:** el [nodo de Google Calendar](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googlecalendar/) indica si un horario específico está libre. No lista los horarios disponibles, así que usted escribe esa lógica en un nodo Code o recorre horarios candidatos.

**Vibe coding:** su herramienta de código escribe la lógica y usted la revisa. Cuidado con las reglas de OAuth de Google: una app que se queda en estado "Testing" recibe [tokens de actualización que vencen a los 7 días](https://developers.google.com/identity/protocols/oauth2), así que una recepcionista que agenda el lunes puede dejar de agendar el lunes siguiente.

**Una plataforma:** LobbyStack busca horarios libres y agenda en Google Calendar, Cal.com o Calendly. Antes de mover o cancelar una cita, puede [verificar a quien llama](https://docs.lobbystack.com/es/agent/calls-and-booking) con un código enviado por SMS o un PIN marcado en el teclado. Envía una confirmación y un recordatorio 24 horas antes de la cita a los clientes que lo aceptan.

## ¿Qué se rompe y quién lo arregla?

**n8n:** usted mantiene dos sistemas. La plataforma de voz cambia su API y sus modelos, y sus flujos dependen de ambos. Algunas fallas pasan desapercibidas. Si un flujo falla antes de su nodo Respond to Webhook, [n8n devuelve un error 500](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.respondtowebhook/) y el agente le dice a quien llama que algo salió mal. Una herramienta guardada con la Test URL de n8n en lugar de la Production URL solo responde mientras el editor espera un evento de prueba. En Starter, n8n guarda 7 días de registros de ejecución, así que un problema que alguien reporta dos semanas después no deja rastro.

**Vibe coding:** usted mantiene código que quizá no leyó línea por línea, y cada cambio de proveedor le toca a usted. Cuando OpenAI lanzó GPT-Live, su [guía para socios](https://developers.openai.com/api/docs/guides/live-partner-integrations) advirtió que una integración Realtime existente no era compatible de forma automática. Su herramienta de código puede ayudar a corregir, pero alguien tiene que notar primero que la recepcionista dejó de agendar.

**Una plataforma:** el proveedor arregla la recepcionista. Lo que usted construya alrededor sigue siendo suyo, así que elija una plataforma que reintente sus eventos. LobbyStack [reintenta un webhook fallido](https://docs.lobbystack.com/es/api/webhooks) 9 veces durante unas 23 horas, guarda un registro de envíos y le permite reenviar un evento cuando su endpoint vuelve a funcionar.

## ¿Qué reglas de cumplimiento aplican a una recepcionista con IA?

Las mismas reglas aplican sin importar el camino. Lo que cambia es quién se encarga.

- **Consentimiento para grabar.** [Once estados de EE. UU.](https://www.dmlp.org/legal-guide/recording-phone-calls-and-conversations) exigen el consentimiento de todas las partes para grabar una llamada. Si graba, su saludo tiene que cubrirlo.
- **SMS.** Los operadores de EE. UU. bloquean los mensajes de números no registrados. Un número local necesita el [registro A2P 10DLC](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc), que pide una marca, una campaña y una aprobación. En el servicio alojado de LobbyStack, los SMS salen de un número gratuito verificado que pertenece a LobbyStack, así que usted no registra ninguno. LobbyStack autoalojado envía desde su propio número, que usted debe [registrar](https://docs.lobbystack.com/es/integrations/sms).
- **Datos de salud.** Vapi vende la elegibilidad HIPAA con un BAA como complemento de $2,000 al mes ([precios](https://vapi.ai/pricing)). Si maneja información de pacientes, cada proveedor que la toque, n8n incluido, debe firmar un BAA. LobbyStack no declara cumplir con HIPAA.
- **Dónde quedan los datos.** n8n Cloud guarda los datos en Fráncfort, Alemania ([preguntas frecuentes de precios de n8n](https://n8n.io/pricing/)). n8n o LobbyStack autoalojados guardan los datos de llamadas en los servidores que usted elija.

## ¿Se puede combinar n8n o el vibe coding con una plataforma?

Sí, y para la mayoría de los negocios es la mejor división: una plataforma atiende la llamada en vivo y su automatización corre después, donde un paso lento no deja a nadie esperando en la línea.

**Con n8n:** agregue un nodo Webhook, copie su Production URL y agréguela en LobbyStack en **Configuración** > **Webhooks** para `call.completed`, `appointment.booked` o `message.taken`. Cada envío lleva una firma [Standard Webhooks](https://www.standardwebhooks.com) que puede verificar en un nodo Code, ya que n8n Cloud permite ahí el módulo `crypto`. En sentido inverso, un nodo HTTP Request puede llamar a la [API de LobbyStack](https://docs.lobbystack.com/es/api/overview) para crear contactos, agendar citas o agregar conocimiento. Nuestro artículo sobre [flujos de recepcionista con IA](/es/blog/ai-receptionist-workflows/) explica por qué la lógica de la llamada debe quedar fuera de n8n.

**Con una herramienta de código con IA:** conecte Claude Code, Cursor o ChatGPT al [servidor MCP](https://docs.lobbystack.com/es/ai/mcp) de LobbyStack y pida en lenguaje normal: "¿Quién llamó ayer y no agendó?" o "Cierra los sábados a partir de ahora". Para configuraciones repetidas, el [comando](https://docs.lobbystack.com/es/api/cli) `lobbystack onboard` crea un negocio a partir de un solo archivo.

**Con el código mismo:** LobbyStack tiene licencia MIT. Si quiere hacer vibe coding, parta de la [versión autoalojada](/es/solutions/self-hosted-ai-receptionist/) y pídale a su herramienta que cambie lo que necesite: así conserva la gestión de llamadas, las reservas y el panel en lugar de escribirlos desde un repositorio vacío.

## Preguntas sobre crear una recepcionista con IA en n8n

### ¿n8n puede contestar llamadas por sí solo?

No. n8n ejecuta flujos y no maneja el audio de una llamada en vivo. Una recepcionista con IA en n8n necesita una plataforma de voz, como Vapi, Retell o ElevenLabs, para contestar, transcribir a quien llama y hablar. n8n responde a las solicitudes de datos y acciones de esa plataforma.

### ¿n8n es gratis para una recepcionista con IA?

La edición Community autoalojada es gratis, y usted paga el servidor. n8n Cloud empieza en 20 € al mes con facturación anual por 2,500 ejecuciones. La plataforma de voz, el modelo y el número de teléfono se pagan aparte en ambos casos.

### ¿Es buena idea hacer una recepcionista con IA con vibe coding?

Es una buena forma de aprender y un camino razonable para un producto que piensa vender. Para la línea de un solo negocio, lo convierte en el ingeniero de guardia de esa línea. Reserve tiempo para el operador, los casos difíciles del calendario y las correcciones tras los cambios de los proveedores.

### ¿Qué sale más barato, n8n o el vibe coding?

Solo en facturas de proveedores, una app con vibe coding sobre GPT-Live cuesta menos por minuto: $0.05 por el modelo de voz contra $0.08 a $0.13 con todo incluido según la estimación de Vapi. n8n con Vapi requiere menos tiempo de desarrollo. Cuente sus horas antes de comparar.

### ¿Puedo usar n8n con LobbyStack?

Sí. LobbyStack envía webhooks firmados a un nodo Webhook de n8n cuando termina una llamada, cuando se agenda, mueve o cancela una cita, cuando se toma un mensaje o cuando se crea un contacto. n8n puede llamar a la API de LobbyStack con una clave de API para leer llamadas, agendar citas y actualizar contactos.

## ¿Qué camino le conviene?

- **Su negocio o agencia ya funciona con n8n y quiere conectar la recepcionista con muchas herramientas internas:** n8n con Vapi o Retell. Mantenga cada flujo corto y prepárese para los tiempos agotados.
- **Es desarrollador y está creando un producto, o sus llamadas necesitan un comportamiento que ninguna plataforma ofrece:** use vibe coding, y considere partir de código abierto en lugar de una carpeta vacía.
- **Necesita que sus clientes reciban respuesta y cita esta misma semana, y prefiere automatizar el seguimiento en lugar de la llamada:** una plataforma lista, con n8n o su herramienta de código con IA alrededor.

¿Quiere oír el camino de la plataforma antes de construir nada? [Cree una cuenta gratis de LobbyStack](https://app.lobbystack.com/es/signup) y pruébela con 15 minutos de prueba en el navegador y 50 chats web al mes, sin número de teléfono ni tarjeta. Starter y Pro incluyen un número dedicado y garantía de reembolso de 14 días. Para ver en detalle lo que cuesta desarrollarla usted mismo, lea [¿Desarrollar o comprar una recepcionista con IA?](/es/blog/build-or-buy-ai-receptionist/)
