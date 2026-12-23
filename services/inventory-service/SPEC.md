# inventory-service: specifica tecnica

## 1. Scopo e ambito

La specifica definisce come `inventory-service` elabora gli eventi degli ordini, prenota e rilascia lo stock e pubblica gli esiti. Il comportamento descritto è implementato; la verifica di integrazione è ancora da eseguire (sezione 7).

Sono fuori ambito le API HTTP del servizio, l'autenticazione e il servizio che pubblica gli ordini.

Obiettivi:

- nessun evento di esito perso tra database e NATS;
- nessun effetto doppio sullo stock in caso di riconsegna;
- nessun ordine lasciato senza esito a tempo indeterminato.

## 2. Interfacce

Il servizio comunica tramite NATS JetStream. Consuma dallo stream `ORDERS` con il consumer durable `inventory-service` e pubblica sullo stream `INVENTORY`.

| Subject | Direzione | Payload |
| --- | --- | --- |
| `order.created` | in ingresso | `orderId`, `items[]` con `itemId` e `quantity` |
| `order.cancelled` | in ingresso | `orderId`, `items[]` con `itemId` e `quantity` |
| `inventory.reserved` | in uscita | `orderId`, `reserved[]` (`itemId`, `name`, `quantity`, `unitPrice`), `totalAmount` |
| `inventory.released` | in uscita | `orderId` |
| `inventory.reservation.failed` | in uscita | `orderId`, `reason` |
| `inventory.dlq` | in uscita | `orderId`, `reason`, `attempt`, `timestamp`, `originalSubject` |

Per un `order.created` non valido, il payload di `inventory.reservation.failed` contiene `reason` e il `payload` ricevuto.

## 3. Modello dati

Il servizio usa MongoDB con replica set, necessario per le transazioni.

| Entità | Campi principali | Vincoli |
| --- | --- | --- |
| Item | `_id`, `name`, `stock`, `price` | `stock` e `price` non negativi |
| Stato dell'ordine | `orderId`, `status`, `lockedAt`, `failures`, `reservedItems` | `orderId` unico; `status` in `processing`, `done`, `failed`, `cancelled` |
| Evento outbox | `eventId`, `eventType`, `orderId`, `payload`, `correlationId`, `publishedAt`, `lockedUntil` | `eventId` unico; eliminato 7 giorni dopo la pubblicazione |

## 4. Requisiti funzionali

### 4.1 Prenotazione

- **RF-01** Un `order.created` privo di `orderId` o di articoli deve produrre `inventory.reservation.failed` ed essere confermato con `ack` dopo la pubblicazione.
- **RF-02** Prima di elaborare, il consumer deve acquisire un lease di 30 secondi sull'ordine.
- **RF-03** Se l'ordine è in uno stato finale, il messaggio va confermato senza effetti. Se il lease è di altri, va rimandato di 30 secondi con `nak`.
- **RF-04** Stato `done`, riduzione dello stock ed evento `inventory.reserved` devono essere scritti nella stessa transazione.
- **RF-05** Chi ha perso il lease non deve poter modificare stato, stock o outbox.

### 4.2 Errori

- **RF-06** Sono definitivi solo gli errori di business: `InsufficientStockError`, `NotFoundError`, `ValidationError` e `CastError`. Tutti gli altri, compresi quelli di MongoDB, sono temporanei.
- **RF-07** Un errore definitivo deve portare l'ordine a `failed` e produrre `inventory.reservation.failed`.
- **RF-08** Dopo un errore temporaneo si libera il lease, si incrementa `failures` e si fa `nak` con attesa crescente (2, 4, 8 e 16 secondi).
- **RF-09** Al quinto errore temporaneo l'ordine passa a `failed`. `inventory.reservation.failed` e `inventory.dlq` vanno scritti nella stessa transazione.
- **RF-10** Le attese per un lease occupato non contano come tentativi.

### 4.3 Cancellazione

| Stato all'arrivo di `order.cancelled` | Comportamento richiesto |
| --- | --- |
| assente | creare lo stato `cancelled`; il successivo `order.created` non ha effetti |
| `processing` | `nak` di 30 secondi |
| `done` | ripristinare lo stock, passare a `cancelled`, produrre `inventory.released` |
| `failed` o `cancelled` | `ack` senza effetti |

- **RF-11** Lo stock di un ordine deve essere ripristinato una sola volta, usando gli articoli prenotati e salvati nello stato, non quelli di `order.cancelled`.

### 4.4 Pubblicazione degli eventi

- **RF-12** Gli eventi legati a una modifica dei dati devono passare dall'outbox.
- **RF-13** Un evento va segnato come inviato solo dopo la conferma di JetStream; in caso di errore va ritentato.
- **RF-14** Gli eventi di uno stesso `orderId` vanno pubblicati nell'ordine di creazione.
- **RF-15** `eventId` va usato come `msgID` per la deduplica di JetStream.

### 4.5 Ordini bloccati

- **RF-16** Ogni 60 secondi, gli ordini in `processing` non aggiornati da 15 minuti devono passare a `failed` e produrre `inventory.reservation.failed`.

## 5. Casi

Ogni tabella indica la situazione, lo stato finale dell'ordine, la risposta a JetStream e gli eventi prodotti. "Invariato" significa che il messaggio non modifica l'ordine.

### 5.1 Arrivo di `order.created`

| N. | Situazione | Stato dell'ordine | Risposta | Eventi |
| --- | --- | --- | --- | --- |
| C1 | Ordine nuovo, stock sufficiente | `done` | `ack` | `inventory.reserved` |
| C2 | Stock insufficiente | `failed` | `ack` | `inventory.reservation.failed` |
| C3 | Articolo inesistente, `itemId` mancante o `quantity` < 1 | `failed` | `ack` | `inventory.reservation.failed` |
| C4 | `orderId` o articoli mancanti | invariato | `ack` | `inventory.reservation.failed` |
| C5 | Il messaggio non è JSON valido | invariato | `nak` fino a esaurire le consegne | nessuno |
| C6 | Ordine già `done`, `failed` o `cancelled` | invariato | `ack` | nessuno |
| C7 | Lease valido di un altro consumer | invariato | `nak` 30 s | nessuno |
| C8 | Primo consumer andato in crash, lease scaduto | secondo l'esito della nuova elaborazione | come C1, C2, C3 o C9 | come il caso corrispondente |
| C9 | Errore temporaneo, dal primo al quarto | `processing`, lease libero | `nak` 2, 4, 8 o 16 s | nessuno |
| C10 | Errore temporaneo, quinto | `failed` | `ack` | `inventory.reservation.failed`, `inventory.dlq` |
| C11 | Consumer lento che ha perso il lease | invariato | `nak` | nessuno |
| C12 | Non si riesce a registrare il fallimento (es. database irraggiungibile) | `processing` | `nak` | nessuno |
| C13 | Scrittura riuscita ma `ack` perso | invariato alla riconsegna | `ack` | nessun nuovo evento |
| C14 | Ordine annullato prima della creazione | `cancelled` | `ack` | nessuno |

### 5.2 Arrivo di `order.cancelled`

| N. | Situazione | Stato dell'ordine | Risposta | Eventi |
| --- | --- | --- | --- | --- |
| A1 | Ordine non ancora creato | `cancelled` | `ack` | nessuno |
| A2 | Ordine creato nello stesso istante del caso A1 | invariato | `nak`, poi A3 o A4 | nessuno |
| A3 | Ordine in elaborazione | invariato | `nak` 30 s | nessuno |
| A4 | Ordine `done` | `cancelled`, stock ripristinato | `ack` | `inventory.released` |
| A5 | Ordine `failed` o `cancelled` | invariato | `ack` | nessuno |
| A6 | Due cancellazioni contemporanee | un solo rilascio | `ack` per entrambe | un solo `inventory.released` |
| A7 | Il rilascio fallisce (es. articolo inesistente) | resta `done` | `nak` | nessuno |
| A8 | Consegne esaurite in A3 o A7 | invariato | nessuna: la cancellazione è abbandonata | nessuno |

### 5.3 Pubblicazione e ordini bloccati

| N. | Situazione | Comportamento |
| --- | --- | --- |
| P1 | NATS irraggiungibile | l'evento resta nell'outbox e viene ritentato |
| P2 | Fallisce un evento di un ordine | i successivi dello stesso ordine aspettano; gli altri ordini proseguono |
| P3 | Crash dopo l'invio, prima di segnarlo come inviato | l'evento viene inviato di nuovo; il duplicato è scartato solo entro la finestra di deduplica |
| P4 | Più istanze del servizio | ogni evento è preso da una sola istanza per volta |
| B1 | Ordine in `processing` non aggiornato da 15 minuti | `failed`, con `inventory.reservation.failed`; nessun evento `inventory.dlq` |
| B2 | Ordine bloccato ripreso da un consumer durante il controllo | il controllo non lo modifica |

## 6. Requisiti non funzionali e parametri

- **Consegna:** at-least-once. Chi consuma gli eventi deve essere idempotente.
- **Scalabilità:** il servizio deve funzionare con più istanze in parallelo.
- **Osservabilità:** `inventory_reservations_total` e `inventory_releases_total`, con etichette `status` e `reason`.

| Parametro | Valore |
| --- | --- |
| Durata del lease | 30 s |
| `ack_wait` | 30 s |
| `max_deliver` | 20 |
| Tentativi prima della DLQ (compreso il primo) | 5 |
| Intervallo del publisher | 1 s |
| Intervallo del controllo ordini bloccati | 60 s, fino a 100 ordini |
| Soglia di ordine bloccato | 15 minuti |
| Conservazione di `INVENTORY` e outbox inviata | 7 giorni, storage `file` per lo stream |

## 7. Verifica e accettazione

Gli unit test passano (50 su 50, in una copia separata del progetto, al 23/12/2026). Per accettare la consegna resta da fare:

- [ ] eseguire integration ed e2e test
- [ ] avviare il servizio con un NATS reale e verificare `max_deliver: 20`
- [ ] verificare l'arrivo degli eventi su `INVENTORY` e la ricezione di `order.cancelled`

## 8. Rilascio

- [ ] Aggiungere `order.cancelled` ai subject dello stream `ORDERS` esistente, se manca:

```bash
nats stream info ORDERS
nats stream edit ORDERS --subjects "order.created,order.cancelled,order.confirmed,order.failed"
```

- [ ] Cancellare lo stream `INVENTORY` se è ancora in `memory`: i messaggi che contiene vanno persi.
- [ ] Verificare se la pipeline su `main` rilascia in automatico, prima di inviare i commit a `origin`.

## 9. Vincoli e punti aperti

| Punto | Effetto |
| --- | --- |
| Ordini prenotati prima che gli articoli venissero salvati | il rilascio si basa ancora sugli articoli dell'evento |
| Il payload di `order.cancelled` non viene validato | un messaggio errato può essere rimandato fino a esaurire le consegne |
| I tentativi sono cinque, in circa 30 secondi | un guasto più lungo dei tentativi porta l'ordine in DLQ |
| Una cancellazione abbandonata (A8) non produce avvisi | lo stock può restare prenotato |

Altri limiti:

- Con NATS irraggiungibile per oltre 15 minuti, un ordine in attesa viene segnato `failed`.
- Un evento che fallisse sempre blocca i successivi dello stesso ordine.
- `mongoRetry` non richiama `isRetryableMongoError`, quindi ritenta qualsiasi errore.
- Restano inutilizzati `buildHeaders` nell'handler di cancellazione e `AlreadyProcessingError`.
