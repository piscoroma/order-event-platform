# inventory-service

Gestisce l'inventario ed elabora gli eventi degli ordini. MongoDB (con
transazioni, serve un replica set) e NATS JetStream.

La specifica completa, con tutti i casi, è in [SPEC.md](SPEC.md). È la versione
di riferimento: va aggiornata nello stesso commit che cambia il comportamento.

## Comandi

Dalla root del repository (npm workspaces):

```bash
npm ci
npm test -w @order-event-platform/inventory-service                  # unit
npm run test:integration -w @order-event-platform/inventory-service  # richiede Docker
npm run dev:inventory
npm run lint
```

Gli unit test usano `mongodb-memory-server` (o `/usr/bin/mongod`, se presente).

## Flusso degli eventi

- Consuma `order.created` e `order.cancelled` dallo stream `ORDERS`, con il
  consumer durable `inventory-service`.
- Pubblica `inventory.reserved`, `inventory.released`,
  `inventory.reservation.failed` e `inventory.dlq` sullo stream `INVENTORY`.

```
handler -> service -> [transazione: stato + stock + outbox] -> publisher -> NATS
```

| Percorso in `src/` | Ruolo |
|---|---|
| `messaging/order.*.handler.js` | decidono `ack` o `nak` |
| `services/inventory.service.js` | transazioni, lease, metriche |
| `repositories/outbox.repository.js` | accesso all'outbox |
| `messaging/outbox.publisher.js` | pubblica l'outbox ogni secondo |
| `jobs/stuck-orders.sweeper.js` | chiude gli ordini bloccati |

## Stati di un ordine

| Da | A | Quando |
|---|---|---|
| nessuno | `processing` | arriva `order.created` |
| nessuno | `cancelled` | `order.cancelled` arriva prima di `order.created` |
| `processing` | `done` | prenotazione riuscita |
| `processing` | `failed` | errore di business, tentativi esauriti o ordine bloccato |
| `done` | `cancelled` | rilascio dello stock |

`failed` e `cancelled` sono finali.

## Regole da non rompere

- **Eventi legati allo stato:** stato, stock ed evento vanno nella stessa
  transazione, tramite outbox. Niente `js.publish` dopo una scrittura su
  MongoDB. L'unica pubblicazione diretta è quella del payload non valido, che
  non scrive nulla e fa `ack` solo dopo l'invio.
- **Lease:** `tryStartProcessing` restituisce `acquired`, `done` o `busy`.
  Chi scrive deve presentare il proprio `lockedAt`; se non coincide, il service
  lancia `LeaseLostError` e la transazione viene annullata.
- **Rilascio:** ripristina `reservedItems`, salvati nello stato alla
  prenotazione, non gli articoli di `order.cancelled` (usati solo per gli
  ordini prenotati prima che venissero salvati).
- **`ack` significa "lavoro concluso"**, non "non me ne occupo io". Con `busy`
  o lease perso si fa `nak`: chi ha il lease potrebbe essere in crash.
- **Errori:** sono definitivi solo quelli di business elencati in
  `DEFINITIVE_ERRORS`; gli altri si ritentano. Un nuovo errore di business va
  aggiunto all'elenco.
- **Tentativi:** la DLQ scatta al quinto errore temporaneo (`failures`), non
  alla quinta consegna. Le attese consumano consegne (`max_deliver: 20`).
- **Ordine degli eventi:** per ogni `orderId` è pubblicabile solo il più
  vecchio evento non inviato.
- **Consegna at-least-once:** chi consuma deve essere idempotente. La
  deduplica di JetStream (`msgID`) vale solo in una finestra breve.
- **Metriche:** stanno nel service e si incrementano fuori dalla transazione,
  che può essere rieseguita.

## Limiti e problemi noti

- Uno stream `ORDERS` già creato senza il subject `order.cancelled` va
  aggiornato a mano: `ensureStream` lo crea solo se manca.
- Uno stream `INVENTORY` già creato con storage `memory` resta tale: va
  cancellato a mano, perdendo i messaggi che contiene.
- Un ordine fermo in `processing` da 15 minuti viene segnato `failed`, anche
  se la causa è NATS irraggiungibile.
- Un evento che fallisse sempre bloccherebbe i successivi dello stesso ordine.
- `mongoRetry` (in `mongo/mongo-retry.js`) non richiama
  `isRetryableMongoError`, quindi ritenta qualsiasi errore.
- Residui inutilizzati: `buildHeaders` in `order.cancelled.handler.js` e
  `AlreadyProcessingError`.
- Gli integration test aggiornati al flusso con outbox non sono ancora stati
  eseguiti, e il servizio non è stato provato con un NATS reale (al
  23/12/2026). Rimuovere questa voce dopo la verifica.

## Come lavorare

- Un punto alla volta: spiegare il problema, proporre la soluzione e aspettare
  conferma prima di modificare il codice.
- Commit separati per argomento, ognuno con i suoi test verdi. Si lavora
  direttamente su `main`; il push solo su richiesta.
