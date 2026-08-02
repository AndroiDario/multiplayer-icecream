# Ice Cream Empire

Ice Cream Empire e un gioco didattico multiplayer per simulare la gestione di
una catena di gelaterie. Il progetto e pensato per un contesto classroom:
un docente crea una stanza, le squadre entrano con un codice, prendono decisioni
di marketing trimestre per trimestre e confrontano i risultati su ricavi,
profitto, quota di mercato, soddisfazione e cassa.

Il gioco aiuta a ragionare su trade-off reali: prodotto, prezzo, quartiere,
budget pubblicitari, ricerche di mercato, stagionalita, eventi, concorrenza e
vincoli di liquidita.

## Funzionalita Principali

- Stanza multiplayer con codice breve e ruolo docente/squadra.
- Fino a 10 squadre per partita.
- Partita su 12 trimestri, equivalenti a 3 anni.
- Cassa iniziale di 30.000 euro per squadra.
- Scelta di prodotto, fascia prezzo, quartiere e budget su Google, Meta e
  Influencer.
- Ricerche acquistabili per rivelare informazioni di mercato prima della scelta.
- Quartiere bloccato per l'anno in corso: la scelta del Q1 resta valida per Q2,
  Q3 e Q4 dello stesso anno.
- Timer di turno di 5 minuti lato interfaccia.
- Invio automatico di una decisione di fallback per chi non ha inviato prima
  dell'avanzamento del docente.
- Classifica, risultati pubblici, storico cassa e breakdown economico per la
  squadra corrente.
- Persistenza su Cloudflare D1 tramite Drizzle ORM.

## Come Si Gioca

1. Il docente entra come istruttore, inserisce il proprio nome e crea una stanza.
2. Il sistema genera un codice stanza di 5 caratteri.
3. Le squadre entrano come giocatori usando il codice e un nickname.
4. Il docente avvia la partita dalla lobby.
5. A ogni trimestre, ogni squadra:
   - consulta scenario, stagione ed evento;
   - compra eventuali ricerche di mercato;
   - sceglie prodotto, prezzo, quartiere e budget pubblicitari;
   - invia la decisione.
6. Il docente avanza il trimestre. Se alcune squadre non hanno inviato, il server
   inserisce una decisione predefinita.
7. Il server calcola risultati e classifica.
8. Dopo 12 trimestri la stanza passa allo stato `complete`.

La guida pubblica del gioco si trova in `public/guida.html`.

## Stack Tecnico

- Next.js 16 con App Router.
- React 19.
- TypeScript.
- vinext per eseguire Next.js su Cloudflare Workers.
- Vite con plugin Cloudflare.
- Cloudflare D1 come database SQLite serverless.
- Drizzle ORM e Drizzle Kit per schema e migrazioni.
- Tailwind CSS 4 tramite `@import "tailwindcss"`.

## Requisiti

- Node.js `>=22.13.0`
- npm

Il progetto usa una binding D1 chiamata `DB`, configurata in
`.openai/hosting.json` e simulata in locale da `vite.config.ts`.

## Avvio Locale

Installa le dipendenze:

```bash
npm install
```

Avvia il server di sviluppo:

```bash
npm run dev
```

Verifica la build:

```bash
npm run build
```

Avvia la build prodotta:

```bash
npm run start
```

Esegui il lint:

```bash
npm run lint
```

Genera una nuova migrazione Drizzle dopo modifiche a `db/schema.ts`:

```bash
npm run db:generate
```

## Struttura Del Repository

```text
app/
  api/game/route.ts    API del gioco: stanze, join, ricerche, decisioni, avanzamento
  game-client.tsx      Interfaccia client e stato dell'esperienza multiplayer
  globals.css          Stili globali e layout dell'app
  layout.tsx           Metadata, font e root layout
  page.tsx             Entry point della home

db/
  index.ts             Accesso a Cloudflare D1 e inizializzazione Drizzle
  schema.ts            Tabelle Drizzle del dominio di gioco

lib/
  game.ts              Motore di simulazione, opzioni, validazione e scoring

drizzle/
  *.sql                Migrazioni generate
  meta/                Snapshot Drizzle

public/
  guida.html           Guida utente pubblica
  screenshot.jpeg      Screenshot usato nella splash page
  *.svg                Icone e favicon

worker/
  index.ts             Entry point Cloudflare Worker per vinext

build/
  sites-vite-plugin.ts Plugin di build per l'ambiente Sites
```

## Modello Dati

Lo schema principale e definito in `db/schema.ts`.

- `rooms`: stanza di gioco, codice, docente, token host, seed, stato e trimestre
  corrente.
- `players`: squadre iscritte alla stanza, token privato, ricavi/profitti e
  soddisfazione cumulati.
- `market_snapshots`: scenario di mercato generato per stanza e trimestre.
- `research_purchases`: ricerche acquistate da una squadra in un trimestre.
- `quarter_decisions`: decisione inviata da una squadra per un trimestre.
- `quarter_results`: risultati economici e driver calcolati per una squadra.

La route API crea anche le tabelle con `CREATE TABLE IF NOT EXISTS` in
`ensureGameSchema()`. Questo rende il gioco piu resiliente in ambienti dove le
migrazioni non sono ancora state applicate, ma lo schema sorgente resta
`db/schema.ts`.

`ensureGameSchema()` applica anche gli indici unique su `quarter_decisions`,
`quarter_results` e `research_purchases`, ognuno preceduto da un dedup: un
database gia' in produzione puo' contenere duplicati generati dalle race
condition che quegli indici servono a impedire, e senza dedup la creazione
fallirebbe. Il controllo su `sqlite_master` fa si' che il dedup (una scansione
completa) giri una volta sola e non a ogni cold start.

## API Del Gioco

Tutte le operazioni passano da `/api/game`.

### `GET /api/game`

Parametri query:

- `roomCode`: codice stanza obbligatorio.

Restituisce lo stato pubblico della stanza (nessun dato legato a una squadra).
I token **non** si passano in querystring: `playerToken` e `hostToken` nell'URL
vengono rifiutati con 400, perche' finirebbero nei log e nel referer. Per lo
stato personalizzato si usa `POST` con l'azione `getState`, che li trasporta nel
corpo. Lo storico completo (`allResults`) e' incluso solo se si passa
`includeHistory`.

### `POST /api/game`

Il corpo JSON deve includere `action`.

Azioni supportate:

- `getState`: stato della stanza, adattato al ruolo. Il docente vede tutte le
  ricerche di mercato; una squadra vede solo i dati che ha acquistato.
  - Campi: `roomCode`, `playerToken`, `hostToken`, `includeHistory`
- `createRoom`: crea una stanza.
  - Campi: `instructorName`, `mode`
- `joinRoom`: aggiunge una squadra alla lobby.
  - Campi: `roomCode`, `nickname`, `color`, `emoji`
- `purchaseResearch`: compra una ricerca per il trimestre corrente.
  - Campi: `roomCode`, `playerToken`, `researchType`
- `submitDecision`: invia la scelta della squadra.
  - Campi: `roomCode`, `playerToken`, `decision`, `autoSubmit`, `rationale`,
    `predictedProfit`
- `advanceQuarter`: azione docente per avviare o avanzare la partita.
  - Campi: `roomCode`, `hostToken`
- `getDebrief`: report finale, solo docente.
  - Campi: `roomCode`, `hostToken`

`allResults` vale `null` quando lo storico non e' stato richiesto: significa
"nessun aggiornamento", non "nessun risultato". Il client conserva l'ultima
versione ricevuta e lo richiede solo quando cambia il trimestre, per non
rileggere l'intera tabella dei risultati a ogni poll.

I messaggi di errore attesi sono in italiano e vengono mostrati direttamente
nell'interfaccia. Gli errori inattesi restituiscono invece un messaggio generico
piu' un `requestId`: il dettaglio finisce solo nei log del Worker, non al
client.

## Motore Di Simulazione

Il cuore del bilanciamento e in `lib/game.ts`.

### Opzioni di decisione

Prodotti:

- `classic`: gusti affidabili per famiglie e lavoratori.
- `premium`: ingredienti artigianali e percezione di qualita piu alta.
- `novelty`: edizioni limitate e gusti adatti ai social.
- `healthy`: opzioni vegan, low sugar e wellness.

Prezzi:

- `low`: prezzo 3,20 euro, margine 45%.
- `standard`: prezzo 4,40 euro, margine 56%.
- `premium`: prezzo 5,80 euro, margine 64%.
- `luxury`: prezzo 7,20 euro, margine 70%.

Quartieri:

- `downtown`
- `campus`
- `park`
- `station`
- `oldtown`

Canali pubblicitari:

- Google
- Meta
- Influencer

Ricerche:

- `traffic`: rivela il traffico dei quartieri.
- `segments`: rivela preferenze di segmenti e tolleranza al prezzo.
- `channels`: rivela la resa prevista dei canali pubblicitari.
- `competitors`: rivela posizionamento e performance dei concorrenti.

### Calcolo del trimestre

Per ogni squadra il server calcola:

- fit prodotto/segmenti del quartiere;
- fit prezzo/segmenti;
- domanda base del trimestre;
- traffico del quartiere;
- lift pubblicitario con rendimenti decrescenti;
- affollamento causato da squadre nello stesso quartiere;
- ricavi, costi prodotto, affitto, spese pubblicitarie, spese ricerca;
- profitto, soddisfazione e quota di mercato.

La funzione principale e `evaluateQuarter()`. La funzione `projectQuarter()`
riusa la stessa logica per mostrare al client una previsione prima dell'invio,
con intervalli piu larghi quando alcuni dati di mercato non sono stati acquistati.

## Persistenza, Sessioni E Token

La sessione utente e gestita lato client tramite token restituiti dall'API:

- `hostToken` identifica il docente.
- `playerToken` identifica una squadra.

I token sono necessari per leggere lo stato personalizzato e per eseguire azioni
protette. Non c'e un sistema di autenticazione esterno nel gioco: il controllo
di autorizzazione e basato sui token della stanza.

## Note Di Deployment

Il progetto e predisposto per Cloudflare Workers tramite vinext.

- `worker/index.ts` delega le richieste al router vinext e gestisce
  il blocco dell'endpoint dinamico `/_vinext/image`, disabilitato per ridurre
  superficie e costi.
- `.openai/hosting.json` dichiara il binding D1 `DB`.
- `vite.config.ts` configura il binding locale per D1 e l'eventuale R2.

In ambienti Cloudflare reali, assicurarsi che la binding `DB` punti al database
D1 corretto e applicare le migrazioni in `drizzle/` prima di aprire il gioco al
pubblico.

## Sicurezza

### Difese gia' nel codice

- **Il codice stanza non rivela il seed del mercato.** `makeRoomCode()` genera 6
  caratteri da CSPRNG, senza alcun legame con `rooms.seed`. Il legame precedente
  rendeva ricostruibile l'intero mercato dei 12 trimestri a partire dal codice,
  e quindi gratuite le ricerche a pagamento.
- **Vincoli di unicita' su decisioni, risultati e ricerche.** Le scritture erano
  check-then-insert senza transazioni: due richieste parallele duplicavano il
  profitto di una squadra. `advanceQuarter` usa un lock ottimistico
  (UPDATE condizionale) prima di chiudere il trimestre.
- **Il timer e' applicato dal server**, con 15 secondi di tolleranza per latenza
  e clock skew. `autoSubmitted` viene derivato dal server, non creduto sulla
  parola del client.
- **Rate limiting per IP** su tutte le azioni, in memoria dell'isolate.
  Attenzione a toccare le soglie: una classe intera esce da un solo IP e fa gia'
  ~130 richieste/minuto legittime.
- **Economia interamente lato server**: cassa, spesa in ricerche e profitti sono
  sempre riletti da D1, mai accettati dal client.
- **Security header e CSP** in `worker/index.ts` per le pagine e in
  `public/_headers` per gli asset statici, che non passano dal Worker.
- Nomi squadra ripuliti da caratteri di controllo, zero-width e override
  bidirezionali; export CSV protetto dalla formula injection.

La CSP usa `'unsafe-inline'` in `script-src` perche' React in RSC e GTM emettono
script inline senza nonce: **non ferma un XSS**, serve a chiudere i canali di
esfiltrazione. E' rilasciata in `Content-Security-Policy-Report-Only`: prima di
passare in enforcing va verificata la console su home, gioco, cookie policy e
`guida.html`.

### Da fare fuori dal repository

- Configura una regola Cloudflare WAF/rate limiting su `/api/game*`. Soglia
  consigliata **600 richieste/minuto per IP**, alta apposta per non bloccare una
  classe dietro NAT scolastico.
- Revoca e rigenera qualunque API token, private key o credenziale Cloudflare
  usata durante lo sviluppo.
- Conserva i segreti con Cloudflare Secrets (`wrangler secret put`), non in file
  versionati o variabili pubbliche.
- Abilita GitHub secret scanning e push protection sul repository pubblico.
- Esegui una scansione della history con `gitleaks` o `trufflehog`.
- Controlla le metriche Worker e D1 dopo la pubblicazione, soprattutto nei primi
  giorni di condivisione pubblica.

## Sviluppo

Quando si modifica il gioco, i punti piu importanti sono:

- `lib/game.ts` per cambiare regole, bilanciamento, prodotti, prezzi, quartieri,
  eventi o ricerche.
- `app/api/game/route.ts` per cambiare flussi server, validazioni e shape delle
  risposte API.
- `app/game-client.tsx` per cambiare UX, componenti e gestione dello stato.
- `db/schema.ts` per cambiare persistenza e struttura dati.

Se cambi `db/schema.ts`, genera una migrazione con `npm run db:generate` e
applicala al database D1 prima del deploy.

## Comandi Utili

```bash
npm run dev
npm run build
npm run start
npm run lint
npm run db:generate
```

## Stato Del README

Questo README descrive il progetto applicativo presente nel repository, non lo
starter vinext di partenza. Se vengono aggiunte nuove modalita di gioco,
endpoint o tabelle, aggiornarlo insieme al codice.
