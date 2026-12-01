---
title: "Réceptionniste IA avec n8n ou en vibe coding ?"
seoTitle: "Agent vocal IA : n8n, vibe coding ou plateforme ?"
description: "Agent vocal IA sur n8n, application en vibe coding ou plateforme prête : comparez mise en place, coûts, latence, réservation, maintenance et conformité."
pubDate: 2026-12-01T09:00:00-05:00
updatedDate: 2026-12-01T09:00:00-05:00
author: "Équipe LobbyStack"
category: "Comparaisons"
featured: false
coverImage: "/illustrations/n8n-ai-receptionist-hero.webp"
coverImageAlt: "Carte beige clair avec un petit motif de points et le titre « n8n AI receptionist vs vibe coding: which to build? » en lettres noires"
locale: "fr"
canonicalSlug: "n8n-ai-receptionist"
---

Un réceptionniste IA sur n8n associe une plateforme d'**agent vocal IA**, comme Vapi ou Retell, qui répond au téléphone et parle, à des workflows n8n qui consultent votre agenda et réservent. Le vibe coding consiste à demander à un outil de code IA d'écrire toute l'application sur le modèle vocal d'OpenAI. Les deux fonctionnent. n8n donne la démo la plus rapide, le vibe coding le plus de contrôle, et une plateforme prête répond aux vrais clients en premier.

Nous développons LobbyStack, un réceptionniste IA hébergé et open source : tenez-en compte en nous lisant. Ce guide compare les trois voies sur ce qui vous attend après la démo : mise en place, coût mensuel, qualité d'appel, réservation, maintenance et conformité. Prix relevés le 1er décembre 2026.

## Les trois façons de créer un agent vocal IA

- **n8n avec une plateforme vocale.** Vapi, Retell ou ElevenLabs gère le numéro, la voix et le modèle. Quand l'appelant demande un créneau, la plateforme appelle un webhook n8n, et le workflow consulte Google Calendar puis renvoie une réponse.
- **Une application en vibe coding.** Vous décrivez le réceptionniste à Claude Code, Cursor ou un outil semblable, qui écrit un serveur reliant un opérateur téléphonique au modèle GPT-Live d'OpenAI, avec les outils de réservation, le stockage et un tableau de bord.
- **Une plateforme prête, automatisée autour.** Un produit de réceptionniste répond et réserve, et vous utilisez ses webhooks, son API ou son serveur MCP pour le relier à votre CRM, à Slack ou à n8n.

## Comment les trois voies se comparent-elles ?

| | n8n + plateforme vocale | Application en vibe coding | Plateforme prête |
| --- | --- | --- | --- |
| Premier appel de test | Rapide, une fois la plateforme vocale configurée | Plus lent : opérateur, modèle et serveur d'abord | Le plus rapide : importez votre site et appelez |
| Qui gère l'audio | Vapi, Retell ou ElevenLabs | Votre code et OpenAI | La plateforme |
| Réservation | Vous la construisez avec des nœuds d'agenda | Vous la codez | Incluse |
| Quand un outil échoue | Le message d'erreur de la plateforme vocale | Ce que fait votre code | Le problème du fournisseur |
| Maintenance | Les changements de deux fournisseurs, plus vos workflows | Chaque changement de fournisseur, plus votre code | Celle du fournisseur |
| Pour qui | Les équipes qui utilisent déjà n8n | Les développeurs qui veulent maîtriser toute la pile | Les entreprises qui veulent répondre aux appels dès maintenant |

## Combien de temps prend la mise en place ?

**n8n :** le premier appel d'outil fonctionne vite. Vapi publie un [modèle de départ n8n](https://docs.vapi.ai/tools/integrations/n8n) de trois nœuds (Webhook, Code, Respond to Webhook) qui indique à l'agent si un commerce est ouvert. Le réceptionniste demande plus de temps, car ce modèle « ne tient compte ni des jours fériés ni des disponibilités de rendez-vous ». Vous construisez vous-même les disponibilités, la réservation, le déplacement, l'annulation, les messages et les transferts, un workflow à la fois.

**Vibe coding :** le premier prompt produit du code vite, et c'est la mise en place autour qui prend du temps. Vous ouvrez un compte API OpenAI, achetez un numéro chez un opérateur, reliez les deux en SIP ou par un pont audio, hébergez un serveur avec une adresse HTTPS publique et enregistrez une application Google Cloud pour accéder à l'agenda. Notre guide pour [créer un réceptionniste IA sur GPT-Live](/fr/blog/how-to-build-an-ai-receptionist/) détaille chaque élément.

**Une plateforme :** l'essentiel de la mise en place, ce sont les informations de votre entreprise. Dans LobbyStack, vous entrez votre site web, il importe vos services, vos horaires et votre FAQ, et vous testez l'agent dans votre navigateur ou [choisissez un numéro](https://docs.lobbystack.com/fr/quickstart). Connecter Google Calendar, Cal.com ou Calendly demande une connexion et le choix d'un agenda.

## Combien coûte un réceptionniste IA par mois ?

À la minute, les deux voies « à construire » coûtent moins cher qu'une plateforme. L'écart, c'est votre temps, qu'aucune ligne ci-dessous n'inclut.

**Hypothèses :** 500 minutes d'appel par mois, soit environ 165 appels de trois minutes, prix américains hors taxes, relevés le 1er décembre 2026.

| Poste | n8n + Vapi | Vibe coding sur GPT-Live | LobbyStack Pro |
| --- | --- | --- | --- |
| Voix et modèle | 41 $ à 65 $ | 25 $ | Inclus |
| Numéro et minutes | 0 $ avec le numéro inclus chez Vapi | Environ 5,40 $ chez Twilio | Inclus |
| Workflows ou backend | 20 € pour n8n Starter | Modèle backend, serveur et base de données | Inclus |
| Outil de code | Aucun | 8 $ à 17 $ par mois | Aucun |
| Total | 41 $ à 65 $, plus 20 € | Environ 30 $, plus backend, hébergement et outil de code | 100 $, ou 80 $ en facturation annuelle |

D'où viennent ces chiffres :

- **Vapi :** son [calculateur de prix](https://vapi.ai/pricing) estime 82 $ à 129 $ pour 1 000 minutes avec Deepgram, un modèle OpenAI et une voix ElevenLabs, frais d'hébergement Vapi de 0,05 $ la minute compris. La moitié donne 41 $ à 65 $. L'offre inclut un numéro Vapi. [Retell](https://www.retellai.com/pricing) affiche 0,07 $ à 0,31 $ la minute.
- **n8n :** [Starter](https://n8n.io/pricing/) coûte 20 € par mois en facturation annuelle pour 2 500 exécutions de workflow. Chaque appel d'outil pendant un appel compte pour une exécution, donc trois recherches par appel en utilisent environ 500 par mois. L'édition Community auto-hébergée ne coûte que le serveur.
- **GPT-Live :** la [page du modèle](https://developers.openai.com/api/docs/models/gpt-live-1) d'OpenAI indique 0,05 $ la minute, donc 25 $ pour 500 minutes. Le modèle backend qui répond à ses questions coûte en plus.
- **Twilio :** un numéro local américain coûte 1,15 $ par mois et la réception d'appels 0,0085 $ la minute ([tarifs Twilio Voice](https://www.twilio.com/en-us/voice/pricing/us)), soit 4,25 $ pour 500 minutes.
- **Outils de code :** Cursor Plus coûte 8 $ par mois ([tarifs Cursor](https://cursor.com/pricing)) et Claude Pro 17 $ par mois en facturation annuelle ([tarifs Claude](https://claude.com/pricing)).
- **LobbyStack :** Pro coûte 100 $ par mois pour 500 minutes, ou 80 $ en facturation annuelle ([tarifs](/fr/pricing/)). Starter coûte 30 $ pour 150 minutes, puis 0,20 $ la minute. LobbyStack compte à la seconde et ne facture ni le spam ni les appels de moins de 10 secondes.

## Quelle voie sonne le mieux au téléphone ?

Avec n8n, l'audio ne passe jamais par n8n. La plateforme vocale gère la parole, les tours de parole et le modèle, donc l'appel sonne aussi bien que la plateforme et les modèles choisis. n8n ajoute un délai quand l'agent cherche une information : la plateforme envoie une requête HTTP à votre workflow, le workflow appelle Google Calendar, puis la réponse revient. Vapi peut dire une phrase d'attente pendant ce temps, comme « Je vérifie ».

Un workflow lent ou en panne se traduit par un silence ou une mauvaise réponse. L'[outil API Request](https://docs.vapi.ai/tools/api-request/reliability) de Vapi attend 20 secondes par défaut et ne réessaie pas après un délai dépassé ou une erreur. Vapi prévient aussi qu'une requête expirée peut quand même aboutir de votre côté : l'appelant peut entendre que la réservation a échoué alors que l'événement arrive dans l'agenda. Sur n8n Cloud Starter, cinq exécutions tournent en même temps et les autres [attendent dans une file](https://docs.n8n.io/deploy/use-n8n-cloud/understand-concurrency/), donc une heure chargée peut ralentir les recherches de chaque appelant.

Une application en vibe coding sur GPT-Live peut très bien sonner, puisqu'elle utilise le même modèle que ChatGPT Voice. À vous d'en découvrir les particularités. Un exemple tiré de nos journaux : GPT-Live attend que l'appelant parle en premier, donc nous envoyons une commande d'accueil quand l'appel se connecte. Du 3 au 8 octobre 2026, le modèle a salué à partir de cette commande sur 24 appels sur 40, et nous avons dû ajouter des relances pour les autres.

Une plateforme porte ce travail pour vous. LobbyStack fait passer chaque appel par GPT-Live et continue de parler pendant qu'il réserve.

## Qui construit la réservation et la logique d'agenda ?

La réservation concentre la plupart des cas limites d'un réceptionniste. Il vous faut :

- les créneaux libres dans le fuseau horaire de l'appelant, selon vos horaires et la durée de chaque service
- une vérification que deux appelants ne prennent pas le même créneau
- un moyen de déplacer ou d'annuler un rendez-vous, après avoir confirmé l'identité de l'appelant
- une confirmation par texto et un rappel
- une solution de repli quand l'agenda ne répond pas

**n8n :** le [nœud Google Calendar](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googlecalendar/) indique si un créneau précis est libre. Il ne liste pas les créneaux disponibles, donc vous écrivez cette logique dans un nœud Code ou bouclez sur des horaires candidats.

**Vibe coding :** votre outil de code écrit la logique, et vous la relisez. Attention aux règles OAuth de Google : une application laissée au statut « Testing » reçoit des [jetons d'actualisation qui expirent au bout de 7 jours](https://developers.google.com/identity/protocols/oauth2), donc un réceptionniste qui réserve le lundi peut cesser de réserver le lundi suivant.

**Une plateforme :** LobbyStack trouve les disponibilités et réserve dans Google Calendar, Cal.com ou Calendly. Avant de déplacer ou d'annuler un rendez-vous, il peut [vérifier l'appelant](https://docs.lobbystack.com/fr/agent/calls-and-booking) avec un code envoyé par texto ou un NIP saisi au clavier. Il envoie une confirmation et un rappel 24 heures avant le rendez-vous aux clients qui l'acceptent.

## Qu'est-ce qui casse, et qui le répare ?

**n8n :** vous maintenez deux systèmes. La plateforme vocale fait évoluer son API et ses modèles, et vos workflows dépendent des deux. Certaines pannes passent inaperçues. Si un workflow échoue avant son nœud Respond to Webhook, [n8n renvoie une erreur 500](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.respondtowebhook/) et l'agent annonce à l'appelant qu'un problème est survenu. Un outil enregistré avec la Test URL de n8n au lieu de la Production URL ne répond que pendant que l'éditeur attend un événement de test. Sur Starter, n8n garde 7 jours de journaux d'exécution, donc un problème signalé deux semaines plus tard ne laisse aucune trace.

**Vibe coding :** vous maintenez un code que vous n'avez peut-être pas lu ligne par ligne, et chaque changement de fournisseur vous revient. Quand OpenAI a lancé GPT-Live, son [guide pour les partenaires](https://developers.openai.com/api/docs/guides/live-partner-integrations) prévenait qu'une intégration Realtime existante n'était pas compatible d'office. Votre outil de code peut aider à corriger, mais quelqu'un doit d'abord remarquer que le réceptionniste ne réserve plus.

**Une plateforme :** le fournisseur répare le réceptionniste. Ce que vous construisez autour reste à votre charge, alors choisissez une plateforme dont les événements sont renvoyés en cas d'échec. LobbyStack [renvoie un webhook en échec](https://docs.lobbystack.com/fr/api/webhooks) 9 fois sur environ 23 heures, tient un journal des envois et vous laisse renvoyer un événement une fois votre point de terminaison réparé.

## Quelles règles de conformité s'appliquent à un réceptionniste IA ?

Les mêmes règles valent quelle que soit la voie. Ce qui change, c'est qui s'en occupe.

- **Consentement à l'enregistrement.** [Onze États américains](https://www.dmlp.org/legal-guide/recording-phone-calls-and-conversations) exigent le consentement de chaque participant pour enregistrer un appel. Si vous enregistrez, votre message d'accueil doit le couvrir.
- **Textos.** Les opérateurs américains bloquent les textos envoyés depuis des numéros non enregistrés. Un numéro local doit passer par l'[enregistrement A2P 10DLC](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc), qui demande une marque, une campagne et une approbation. Sur le service hébergé de LobbyStack, les textos partent d'un numéro sans frais vérifié appartenant à LobbyStack, donc vous n'enregistrez rien. LobbyStack auto-hébergé envoie depuis votre numéro, que vous devez [enregistrer](https://docs.lobbystack.com/fr/integrations/sms) vous-même.
- **Données de santé.** Vapi vend l'éligibilité HIPAA avec un BAA en option à 2 000 $ par mois ([tarifs](https://vapi.ai/pricing)). Si vous traitez des renseignements de patients, chaque fournisseur qui y touche, n8n compris, doit signer un BAA. LobbyStack ne revendique pas la conformité HIPAA.
- **Lieu des données.** n8n Cloud stocke les données à Francfort, en Allemagne ([FAQ tarifaire de n8n](https://n8n.io/pricing/)). n8n ou LobbyStack auto-hébergé garde les données d'appel sur les serveurs de votre choix.

## Peut-on combiner n8n ou le vibe coding avec une plateforme ?

Oui, et pour la plupart des entreprises, c'est le meilleur partage : une plateforme prend l'appel en direct, et votre automatisation tourne après, là où une étape lente ne fait attendre aucun appelant.

**Avec n8n :** ajoutez un nœud Webhook, copiez sa Production URL et ajoutez-la dans LobbyStack sous **Réglages** > **Webhooks** pour `call.completed`, `appointment.booked` ou `message.taken`. Chaque envoi porte une signature [Standard Webhooks](https://www.standardwebhooks.com) que vous pouvez vérifier dans un nœud Code, puisque n8n Cloud y autorise le module `crypto`. Dans l'autre sens, un nœud HTTP Request peut appeler l'[API LobbyStack](https://docs.lobbystack.com/fr/api/overview) pour créer des contacts, réserver des rendez-vous ou ajouter des connaissances. Notre article sur les [workflows de réceptionniste IA](/fr/blog/ai-receptionist-workflows/) explique pourquoi la logique d'appel doit rester hors de n8n.

**Avec un outil de code IA :** connectez Claude Code, Cursor ou ChatGPT au [serveur MCP](https://docs.lobbystack.com/fr/ai/mcp) de LobbyStack et demandez en langage courant : « Qui a appelé hier sans réserver ? » ou « Ferme le samedi à partir de maintenant. » Pour des mises en place répétées, la [commande](https://docs.lobbystack.com/fr/api/cli) `lobbystack onboard` crée une entreprise à partir d'un seul fichier.

**Avec le code lui-même :** LobbyStack est sous licence MIT. Si vous voulez faire du vibe coding, partez de la [version auto-hébergée](/fr/solutions/self-hosted-ai-receptionist/) et demandez à votre outil de modifier ce dont vous avez besoin : vous gardez la gestion des appels, la réservation et le tableau de bord au lieu de les écrire à partir d'un dépôt vide.

## Questions sur la création d'un réceptionniste IA avec n8n

### n8n peut-il répondre seul aux appels ?

Non. n8n exécute des workflows et ne gère pas l'audio d'un appel en direct. Un réceptionniste IA sur n8n a besoin d'une plateforme vocale, comme Vapi, Retell ou ElevenLabs, pour décrocher, transcrire l'appelant et parler. n8n répond aux demandes de données et d'actions de cette plateforme.

### n8n est-il gratuit pour un réceptionniste IA ?

L'édition Community auto-hébergée est gratuite, et vous payez le serveur. n8n Cloud commence à 20 € par mois en facturation annuelle pour 2 500 exécutions. La plateforme vocale, le modèle et le numéro de téléphone coûtent en plus dans les deux cas.

### Le vibe coding d'un réceptionniste IA est-il une bonne idée ?

C'est une bonne façon d'apprendre et une voie raisonnable pour un produit que vous comptez vendre. Pour la ligne d'une seule entreprise, cela fait de vous l'ingénieur de garde de cette ligne. Prévoyez du temps pour l'opérateur, les cas limites de l'agenda et les correctifs après les changements de fournisseurs.

### Qu'est-ce qui coûte le moins cher, n8n ou le vibe coding ?

Sur les seules factures des fournisseurs, une application en vibe coding sur GPT-Live coûte moins cher à la minute : 0,05 $ pour le modèle vocal contre 0,08 $ à 0,13 $ tout compris selon l'estimation de Vapi. n8n avec Vapi demande moins de temps de développement. Comptez vos heures avant de comparer.

### Peut-on utiliser n8n avec LobbyStack ?

Oui. LobbyStack envoie des webhooks signés à un nœud Webhook n8n quand un appel se termine, qu'un rendez-vous est réservé, déplacé ou annulé, qu'un message est pris ou qu'un contact est créé. n8n peut appeler l'API LobbyStack avec une clé d'API pour lire les appels, réserver des rendez-vous et mettre à jour les contacts.

## Quelle voie choisir ?

- **Votre entreprise ou votre agence tourne déjà sur n8n et vous voulez relier le réceptionniste à beaucoup d'outils internes :** n8n avec Vapi ou Retell. Gardez chaque workflow court et prévoyez les délais dépassés.
- **Vous êtes développeur et créez un produit, ou vos appels exigent un comportement qu'aucune plateforme n'offre :** passez au vibe coding, et envisagez de partir d'un code open source plutôt que d'un dossier vide.
- **Vous voulez que vos appelants obtiennent une réponse et un rendez-vous dès cette semaine, et vous préférez automatiser le suivi plutôt que l'appel :** une plateforme prête, avec n8n ou votre outil de code IA autour.

Vous voulez entendre la voie « plateforme » avant de construire quoi que ce soit ? [Créez un compte LobbyStack gratuit](https://app.lobbystack.com/fr/signup) et testez-le avec 30 minutes vocales et un numéro américain ou canadien gratuit pendant 14 jours, sans carte. Pour le détail des coûts d'un développement maison, lisez [Créer ou acheter son réceptionniste IA ?](/fr/blog/build-or-buy-ai-receptionist/)
