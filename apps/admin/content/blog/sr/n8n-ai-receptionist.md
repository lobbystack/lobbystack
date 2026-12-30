---
title: "AI recepcioner u n8n ili vibe coding: šta izabrati?"
seoTitle: "n8n, vibe coding ili platforma za AI recepcionera"
description: "Virtuelni asistent za pozive u n8n, aplikacija napravljena vibe codingom ili gotova platforma: uporedite podešavanje, troškove, kašnjenje, zakazivanje i održavanje."
pubDate: 2026-12-01T09:00:00-05:00
updatedDate: 2026-12-01T09:00:00-05:00
author: "LobbyStack tim"
category: "Poređenja"
featured: false
coverImage: "/illustrations/n8n-ai-receptionist-hero.webp"
coverImageAlt: "Krem naslovna slika sa blagom senkom i naslovom na engleskom „n8n AI receptionist vs vibe coding: which to build?“"
locale: "sr"
canonicalSlug: "n8n-ai-receptionist"
---

AI recepcioner u n8n spaja glasovnu platformu, kao što su Vapi ili Retell, koja se javlja na telefon i govori, sa n8n tokovima rada koji proveravaju Vaš kalendar i zakazuju termine. Vibe coding znači da od AI alata za programiranje tražite da napiše celu aplikaciju na OpenAI glasovnom modelu. Oba pristupa daju **virtuelnog asistenta** koji radi. n8n najbrže daje demo, vibe coding najviše kontrole, a gotova platforma prva počinje da odgovara pravim klijentima.

Mi pravimo LobbyStack, hostovanog AI recepcionera otvorenog koda, pa to imajte u vidu dok čitate. Ovaj vodič poredi tri puta po onome što Vas čeka posle demo verzije: podešavanje, mesečni trošak, kvalitet poziva, zakazivanje, održavanje i usklađenost s propisima. Cene smo proverili 1. decembra 2026.

## Tri načina da napravite virtuelnog asistenta za pozive

- **n8n sa glasovnom platformom.** Vapi, Retell ili ElevenLabs upravlja brojem, govorom i modelom. Kada pozivalac zatraži termin, platforma poziva n8n webhook, a tok rada proverava Google Calendar i vraća odgovor.
- **Aplikacija napravljena vibe codingom.** Opišete recepcionera alatu kao što su Claude Code ili Cursor, a on napiše server koji povezuje telefonskog operatera sa OpenAI modelom GPT-Live, uz alate za zakazivanje, skladištenje podataka i kontrolnu tablu.
- **Gotova platforma sa automatizacijom okolo.** Proizvod za recepciju odgovara na pozive i zakazuje, a Vi preko njegovih webhookova, API-ja ili MCP servera povezujete CRM, Slack ili n8n.

## Kako se tri puta porede?

| | n8n + glasovna platforma | Aplikacija iz vibe codinga | Gotova platforma |
| --- | --- | --- | --- |
| Prvi probni poziv | Brzo, kada podesite glasovnu platformu | Sporije: prvo operater, model i server | Najbrže: uvezite sajt i pozovite |
| Ko upravlja zvukom | Vapi, Retell ili ElevenLabs | Vaš kod i OpenAI | Platforma |
| Zakazivanje | Sklapate ga od čvorova za kalendar | Programirate ga sami | Uključeno |
| Kada alat zakaže | Poruka o grešci glasovne platforme | Ono što Vaš kod uradi | Problem dobavljača |
| Održavanje | Izmene dva dobavljača, plus Vaši tokovi | Svaka izmena dobavljača, plus Vaš kod | Na dobavljaču |
| Za koga | Timove koji već koriste n8n | Programere koji žele ceo sistem u svojim rukama | Firme kojima treba da se javljaju na pozive odmah |

## Koliko traje podešavanje?

**n8n:** prvi poziv alata brzo proradi. Vapi objavljuje [početni n8n šablon](https://docs.vapi.ai/tools/integrations/n8n) sa tri čvora (Webhook, Code, Respond to Webhook) koji agentu kaže da li je firma otvorena. Recepcioner traži više vremena, jer taj šablon „ne uzima u obzir praznike ni slobodne termine". Slobodne termine, zakazivanje, pomeranje, otkazivanje, poruke i prebacivanje poziva gradite sami, jedan tok rada za drugim.

**Vibe coding:** prvi prompt brzo daje kod, a vreme odlazi na sve oko njega. Otvarate nalog za OpenAI API, kupujete broj kod operatera, povezujete ih preko SIP-a ili audio mosta, hostujete server sa javnom HTTPS adresom i registrujete Google Cloud aplikaciju za pristup kalendaru. Naš vodič za [pravljenje AI recepcionera na GPT-Live](/sr/blog/how-to-build-an-ai-receptionist/) opisuje svaki deo.

**Platforma:** najveći deo podešavanja čine podaci o Vašoj firmi. U LobbyStack unesete sajt, on uveze usluge, radno vreme i česta pitanja, a Vi testirate agenta u pregledaču ili [izaberete broj](https://docs.lobbystack.com/quickstart). Povezivanje Google Calendar, Cal.com ili Calendly naloga traži prijavu i izbor kalendara.

## Koliko mesečno košta AI recepcioner?

Po minutu, oba puta „napravi sam" koštaju manje od platforme. Razlika je Vaše vreme, koje nijedan red ispod ne računa.

**Pretpostavke:** 500 minuta poziva mesečno, oko 165 poziva od po tri minuta, cene u SAD bez poreza, proverene 1. decembra 2026.

| Stavka | n8n + Vapi | Vibe coding na GPT-Live | LobbyStack Pro |
| --- | --- | --- | --- |
| Glas i model | 41 do 65 dolara | 25 dolara | Uključeno |
| Broj i minuti | 0 dolara uz Vapi broj iz paketa | Oko 5,40 dolara kod Twilija | Uključeno |
| Tokovi rada ili backend | 20 evra za n8n Starter | Backend model, server i baza | Uključeno |
| Alat za programiranje | Nema | 8 do 17 dolara mesečno | Nema |
| Ukupno | 41 do 65 dolara, plus 20 evra | Oko 30 dolara, plus backend, hosting i alat | 100 dolara, ili 80 uz godišnje plaćanje |

Odakle su brojevi:

- **Vapi:** njegov [kalkulator cena](https://vapi.ai/pricing) procenjuje 82 do 129 dolara za 1.000 minuta uz Deepgram, OpenAI model i ElevenLabs glas, uključujući Vapi naknadu za hosting od 0,05 dolara po minutu. Polovina je 41 do 65 dolara. Paket uključuje jedan Vapi broj. [Retell](https://www.retellai.com/pricing) navodi 0,07 do 0,31 dolar po minutu.
- **n8n:** [Starter](https://n8n.io/pricing/) košta 20 evra mesečno uz godišnje plaćanje za 2.500 izvršavanja tokova. Svaki poziv alata tokom razgovora je jedno izvršavanje, pa tri provere po pozivu troše oko 500 mesečno. Community izdanje na sopstvenom serveru košta samo server.
- **GPT-Live:** OpenAI [stranica modela](https://developers.openai.com/api/docs/models/gpt-live-1) navodi 0,05 dolara po minutu, pa 500 minuta košta 25 dolara. Backend model koji odgovara na njegova pitanja plaća se posebno.
- **Twilio:** lokalni broj u SAD košta 1,15 dolara mesečno, a primanje poziva 0,0085 dolara po minutu ([Twilio Voice cene](https://www.twilio.com/en-us/voice/pricing/us)), pa 500 minuta košta 4,25 dolara.
- **Alati za programiranje:** Cursor Plus košta 8 dolara mesečno ([Cursor cene](https://cursor.com/pricing)), a Claude Pro 17 dolara mesečno uz godišnje plaćanje ([Claude cene](https://claude.com/pricing)).
- **LobbyStack:** Pro košta 100 dolara mesečno za 500 minuta, ili 80 dolara uz godišnje plaćanje ([cene](/sr/pricing/)). Starter košta 30 dolara za 150 minuta, pa 0,20 dolara po minutu. LobbyStack računa po sekundi i ne naplaćuje spam ni pozive kraće od 10 sekundi.

## Koji put najbolje zvuči u razgovoru?

Kod n8n podešavanja, zvuk nikada ne prolazi kroz n8n. Glasovna platforma upravlja govorom, smenom sagovornika i modelom, pa poziv zvuči onoliko dobro koliko platforma i modeli koje izaberete. n8n dodaje kašnjenje kada agent nešto proverava: platforma šalje HTTP zahtev Vašem toku rada, tok rada pita Google Calendar, i odgovor se vraća. Vapi za to vreme može da izgovori rečenicu za čekanje, na primer „Da proverim".

Spor ili pokvaren tok rada postaje tišina ili pogrešan odgovor. Vapi [API Request alat](https://docs.vapi.ai/tools/api-request/reliability) podrazumevano čeka 20 sekundi i ne pokušava ponovo posle isteka vremena ili greške. Vapi upozorava i da zahtev kome je isteklo vreme može ipak da se završi na Vašoj strani, pa pozivalac čuje da zakazivanje nije uspelo, a događaj se ipak pojavi u kalendaru. Na n8n Cloud Starter paketu istovremeno radi pet izvršavanja, a ostala [čekaju u redu](https://docs.n8n.io/deploy/use-n8n-cloud/understand-concurrency/), pa gužva može da uspori provere svakom pozivaocu.

Aplikacija napravljena vibe codingom na GPT-Live može odlično da zvuči, jer koristi isti model kao ChatGPT Voice. Neobičnosti morate sami da otkrijete. Primer iz naših logova: GPT-Live čeka da pozivalac prvi progovori, pa mi šaljemo komandu za pozdrav kada se poziv uspostavi. Od 3. do 8. oktobra 2026, model je pozdravio na osnovu te komande u 24 od 40 poziva, a za ostale smo morali da dodamo ponovne pokušaje.

Platforma taj posao radi umesto Vas. LobbyStack svaki poziv vodi na GPT-Live i nastavlja da govori dok zakazuje.

## Ko gradi zakazivanje i logiku kalendara?

Zakazivanje nosi većinu teških slučajeva u radu recepcionera. Potrebno Vam je:

- slobodni termini u vremenskoj zoni pozivaoca, prema Vašem radnom vremenu i trajanju svake usluge
- provera da dva pozivaoca ne uzmu isti termin
- način da se termin pomeri ili otkaže, pošto potvrdite ko zove
- potvrda SMS-om i podsetnik
- rezervno rešenje kada kalendar ne odgovara

**n8n:** [Google Calendar čvor](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googlecalendar/) kaže da li je jedan određeni termin slobodan. Ne daje listu slobodnih termina, pa tu logiku pišete u Code čvoru ili prolazite kroz moguće termine jedan po jedan.

**Vibe coding:** alat piše logiku, a Vi je pregledate. Pazite na Google OAuth pravila: aplikacija ostavljena u statusu „Testing" dobija [tokene za osvežavanje koji ističu posle 7 dana](https://developers.google.com/identity/protocols/oauth2), pa recepcioner koji zakazuje u ponedeljak može da prestane da zakazuje sledećeg ponedeljka.

**Platforma:** LobbyStack pronalazi slobodne termine i zakazuje u Google Calendar, Cal.com ili Calendly. Pre nego što pomeri ili otkaže termin, može da [proveri pozivaoca](https://docs.lobbystack.com/agent/calls-and-booking) kodom poslatim SMS-om ili PIN-om ukucanim na tastaturi. Klijentima koji pristanu šalje potvrdu i podsetnik 24 sata pre termina.

## Šta se kvari i ko to popravlja?

**n8n:** održavate dva sistema. Glasovna platforma menja svoj API i modele, a Vaši tokovi rada zavise od oba. Neki kvarovi lako promaknu. Ako tok rada padne pre čvora Respond to Webhook, [n8n vraća grešku 500](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.respondtowebhook/), a agent kaže pozivaocu da nešto nije u redu. Alat sačuvan sa n8n Test URL adresom umesto Production URL adrese odgovara samo dok editor čeka probni događaj. Na Starter paketu n8n čuva logove izvršavanja 7 dana, pa problem koji neko prijavi posle dve nedelje ne ostavlja trag.

**Vibe coding:** održavate kod koji možda niste pročitali red po red, i svaka izmena dobavljača pada na Vas. Kada je OpenAI izbacio GPT-Live, njegov [vodič za partnere](https://developers.openai.com/api/docs/guides/live-partner-integrations) upozorio je da postojeća Realtime integracija nije sama po sebi kompatibilna. Alat za programiranje može da pomogne oko popravke, ali neko prvo mora da primeti da recepcioner više ne zakazuje.

**Platforma:** dobavljač popravlja recepcionera. Ono što gradite oko njega ostaje Vaše, pa izaberite platformu koja ponovo šalje događaje. LobbyStack [ponovo šalje neuspeli webhook](https://docs.lobbystack.com/api/webhooks) 9 puta tokom otprilike 23 sata, vodi dnevnik isporuka i dozvoljava Vam da ponovo pošaljete događaj kada Vaš endpoint proradi.

## Koja pravila usklađenosti važe za AI recepcionera?

Ista pravila važe za svaki put. Razlikuje se samo ko ih sprovodi.

- **Pristanak na snimanje.** [Jedanaest američkih saveznih država](https://www.dmlp.org/legal-guide/recording-phone-calls-and-conversations) traži pristanak svih učesnika za snimanje poziva. Ako snimate, Vaš pozdrav mora to da pokrije.
- **SMS poruke.** Američki operateri blokiraju poruke sa neregistrovanih brojeva. Lokalnom broju treba [A2P 10DLC registracija](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc), koja traži brend, kampanju i odobrenje. Na hostovanom LobbyStack servisu poruke stižu sa verifikovanog besplatnog broja koji pripada LobbyStacku, pa Vi ne registrujete ništa. LobbyStack na sopstvenom serveru šalje sa Vašeg broja, koji morate sami da [registrujete](https://docs.lobbystack.com/integrations/sms).
- **Zdravstveni podaci.** Vapi prodaje HIPAA usklađenost sa BAA ugovorom kao dodatak od 2.000 dolara mesečno ([cene](https://vapi.ai/pricing)). Ako obrađujete podatke pacijenata, svaki dobavljač koji ih dodiruje, uključujući n8n, mora da potpiše BAA. LobbyStack ne tvrdi da je usklađen sa HIPAA.
- **Gde stoje podaci.** n8n Cloud čuva podatke u Frankfurtu, u Nemačkoj ([n8n česta pitanja o cenama](https://n8n.io/pricing/)). n8n ili LobbyStack na sopstvenom serveru čuva podatke o pozivima na serverima koje Vi izaberete.

## Možete li da kombinujete n8n ili vibe coding sa platformom?

Da, i za većinu firmi to je najbolja podela: platforma vodi razgovor uživo, a Vaša automatizacija radi posle, gde spor korak ne ostavlja nikoga da čeka na liniji.

**Sa n8n:** dodajte Webhook čvor, kopirajte njegovu Production URL adresu i dodajte je u LobbyStack pod **Podešavanja** > **Webhooks** za `call.completed`, `appointment.booked` ili `message.taken`. Svaka isporuka nosi [Standard Webhooks](https://www.standardwebhooks.com) potpis koji možete da proverite u Code čvoru, jer n8n Cloud tamo dozvoljava modul `crypto`. U suprotnom smeru, HTTP Request čvor može da pozove [LobbyStack API](https://docs.lobbystack.com/api/overview) da napravi kontakte, zakaže termine ili doda znanje. Naš tekst o [tokovima rada AI recepcionera](/sr/blog/ai-receptionist-workflows/) objašnjava zašto logika poziva treba da ostane van n8n.

**Sa AI alatom za programiranje:** povežite Claude Code, Cursor ili ChatGPT sa LobbyStack [MCP serverom](https://docs.lobbystack.com/ai/mcp) i pitajte običnim jezikom: „Ko je juče zvao, a nije zakazao?" ili „Od sada ne radimo subotom." Za ponovljena podešavanja, [komanda](https://docs.lobbystack.com/api/cli) `lobbystack onboard` pravi firmu iz jedne datoteke.

**Sa samim kodom:** LobbyStack ima MIT licencu. Ako želite vibe coding, krenite od [verzije za sopstveni server](/sr/solutions/self-hosted-ai-receptionist/) i tražite od alata da promeni ono što Vam treba. Tako zadržavate obradu poziva, zakazivanje i kontrolnu tablu umesto da ih pišete iz praznog repozitorijuma.

## Pitanja o pravljenju AI recepcionera u n8n

### Može li n8n sam da se javlja na pozive?

Ne može. n8n pokreće tokove rada i ne obrađuje zvuk poziva uživo. AI recepcioneru u n8n treba glasovna platforma, kao što su Vapi, Retell ili ElevenLabs, da se javi, prepiše šta pozivalac govori i odgovori. n8n odgovara na zahteve te platforme za podacima i radnjama.

### Da li je n8n besplatan za AI recepcionera?

Community izdanje na sopstvenom serveru je besplatno, a plaćate server. n8n Cloud počinje od 20 evra mesečno uz godišnje plaćanje za 2.500 izvršavanja. Glasovna platforma, model i broj telefona plaćaju se posebno u oba slučaja.

### Da li je vibe coding dobra ideja za AI recepcionera?

Dobar je način da naučite i razuman put do proizvoda koji planirate da prodajete. Za telefonsku liniju jedne firme, to Vas čini dežurnim inženjerom te linije. Ostavite vreme za operatera, teške slučajeve u kalendaru i popravke posle izmena kod dobavljača.

### Šta je jeftinije, n8n ili vibe coding?

Ako gledate samo račune dobavljača, aplikacija iz vibe codinga na GPT-Live jeftinija je po minutu: 0,05 dolara za glasovni model naspram 0,08 do 0,13 dolara sa svim troškovima po Vapi proceni. n8n sa Vapijem traži manje vremena za razvoj. Izračunajte svoje sate pre poređenja.

### Mogu li da koristim n8n sa LobbyStackom?

Da. LobbyStack šalje potpisane webhookove n8n Webhook čvoru kada se poziv završi, kada se termin zakaže, pomeri ili otkaže, kada agent primi poruku ili kada nastane novi kontakt. n8n može da pozove LobbyStack API sa API ključem da čita pozive, zakazuje termine i ažurira kontakte.

## Koji put da izaberete?

- **Vaša firma ili agencija već radi na n8n i želite da povežete recepcionera sa mnogo internih alata:** n8n sa Vapijem ili Retellom. Neka svaki tok rada bude kratak i računajte na isteke vremena.
- **Programer ste i pravite proizvod, ili Vašim pozivima treba ponašanje koje nijedna platforma ne nudi:** vibe coding, uz razmatranje da krenete od otvorenog koda umesto od prazne fascikle.
- **Treba Vam da se klijentima javlja i zakazuje već ove nedelje, a radije biste automatizovali ono posle poziva nego sam poziv:** gotova platforma, sa n8n ili AI alatom za programiranje okolo.

Želite da čujete put platforme pre nego što bilo šta pravite? [Napravite besplatan LobbyStack nalog](https://app.lobbystack.com/sr/signup) i isprobajte ga sa 15 minuta probnih poziva u pregledaču i 50 četova na sajtu mesečno, bez broja telefona i bez kartice. Starter i Pro uključuju namenski broj i garanciju povraćaja novca od 14 dana. Za detaljan pregled troškova pravljenja, pročitajte [Da li da napravite ili kupite AI recepcionera?](/sr/blog/build-or-buy-ai-receptionist/)
