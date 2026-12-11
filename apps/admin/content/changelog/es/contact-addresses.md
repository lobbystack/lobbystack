---
title: "Guarde una dirección postal en cada contacto"
description: "Añada la calle, la ciudad, la región, el código postal y el país de un contacto desde el panel o la API."
pubDate: 2026-12-10
locale: "es"
canonicalSlug: "contact-addresses"
category: "Producto"
dashboardHref: "/contacts"
---

Sus contactos ya tienen una dirección postal. Abra un contacto, haga clic en **Editar** en su menú y complete la calle, la ciudad, el estado o la provincia, el código postal y el país. La dirección aparece en la pestaña **Detalles** del contacto, con el nombre del país en el idioma de su panel. Para quitarla, vacíe todos sus campos.

En la API, cada contacto lleva un objeto `address` con `lines`, `city`, `region`, `postal_code` y `country`, un código ISO de dos letras como `CA`. Envíelo con `POST /v1/contacts` o `PATCH /v1/contacts/{contact_id}`, o envíe `null` para quitarla. El webhook `contact.created` también la incluye.
