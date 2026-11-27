# Accesso via MCP

PCB Studio espone i propri strumenti di progettazione via MCP: un agente
esterno (Claude Code, un connettore, uno script) puo' progettare schede con
il proprio modello, usando lo stesso motore dell'app.

**Perche' conviene**: l'agente lo paghi gia' tu. Il modello che usi ogni
giorno (Claude Code, o qualsiasi altro client MCP) si collega al server MCP
di PCB Studio e lavora coi suoi strumenti — nessuna chiave API aggiuntiva da
mantenere, nessun costo per token lato app.

## Strumenti

| Strumento | Cosa fa |
|---|---|
| `list_projects` | progetti accessibili al token |
| `read_project` | legge i file tscircuit (il codice E' il progetto) |
| `write_file` | scrive un file (contenuto completo, niente diff) |
| `compile` | rilegge i file senza instradare ne' piazzare, salva la scheda (prima senza schematico, poi completa), esegue il DRC, restituisce errori e geometria. Da 40 componenti in su risponde appena la scheda senza schematico e' salvata (`schematicoInCorso: true`, `schematicPending`): lo schematico finisce in background entro gli 800 s della funzione e il risultato finale si legge con `inspect_board`. Sulle schede piccole risponde a fine compilazione |
| `inspect_board` | dall'ultima scheda salvata, senza ricompilare: problemi con posizione + componenti con coordinate e reti, `compiledAt`, `stale`, `profile` (tempi e patch dell'ultimo compile), `schematicPending` (scheda salvata senza schematico) e `compileRun` (compile ancora in corso o interrotto). Il risultato di un `compile` si legge sempre anche da qui |
| `stitch_ground` | cucitura della massa, solo se la persona la chiede e solo di una rete di massa: dalla scheda salvata propone vie di massa a passo regolare (di serie 2,5 mm, lambda/20 fino a circa 2,9 GHz in FR4, al massimo 1000) dove la massa copre la corona su due strati e c'e' su ogni strato che ne ha, col foro lontano dalla serigrafia, con scarti per motivo, isole e le zone vietate che escludono posizioni; una colata di un'altra rete su uno strato senza massa (un piano di alimentazione interno) si attraversa, se misurata con tutte le vie proposte resta un pezzo solo senza colli sotto `minTraceWidthMm`, e la risposta dice quante vie la attraversano e quali colate (`pianiAttraversati`: rete, strato, vie); una rete in `retiLontane` non si attraversa mai (`keepout: "solo_rame"` non conta quelle con la massa colata sotto, se la persona lo decide). Prima si guarda: il `dryRun` (di serie) restituisce l'`impronta` di quello che scriverebbe, e `apply: true` con quell'impronta scrive `cucitura-massa.tsx` e non compila; `main.tsx` non si tocca. Non scrive, e dice perche', se la scheda salvata e' piu' vecchia dei file, se le vie non sono piu' quelle dell'anteprima, se `cucitura-massa.tsx` non e' suo o se il progetto non esiste. Guardare chiede la vista del progetto, scrivere la modifica |
| `move_imported_vias` | sposta di poco le vie importate da un altro CAD (i punti con via delle voci `pcb_routes` marcate `importato` di `manual-edits.json`), solo se la persona lo chiede e solo col token di chi possiede il progetto: `move: [{net, from: {x, y}, to: {x, y}}]`, al massimo 20 vie e 0,5 mm ciascuna, sulla griglia di 0,001 mm. Solo sposta: mai toglie o aggiunge una via, mai ne cambia misura o strati, mai una via incollata, una via dei file o una disegnata a mano (per le incollate c'e' `edit_pasted_vias`). Le piste che arrivano sulla via la seguono su ogni strato come nel trascinamento del visore: il tratto che arriva alla via e' ridisegnato con al piu' due gambe (puo' comparire un piccolo gomito a 45 gradi), stesse larghezze, mai staccato; una pista dei file, un arco, un tratto non a 0, 45 o 90 gradi o una pista che passa sulla via senza un suo vertice fanno rifiutare la mossa. Passa dalla scheda salvata e dalle regole del progetto (distanze da piste, vie, piazzole, fori, bordo, zone flessibili, apertura della maschera delle piazzole; non le colate): una distanza gia' rotta deve uscirne chiusa, non solo migliore. Tutto o niente, e dice quale via, contro cosa e di quanto. Non compila: `compile` dopo, e le colate vanno rifatte |
| `search_parts` | componenti reali a magazzino su JLCPCB |
| `import_component_from_lcsc` | footprint e simbolo reali di un part LCSC |
| `library_list` / `library_read` / `library_save` | componenti riusabili in libreria |
| `list_datasheets` / `read_datasheet` / `fetch_datasheet_url` | datasheet del progetto |
| `simulate` | simulazione SPICE di un sottocircuito |
| `pick_variant` | sceglie una variante di routing per sezione |
| `export_urls` | link a gerber, distinta, pick & place |

Il Circuit JSON **non** e' una superficie di scrittura: la verita' e' il
codice tscircuit, e ogni modifica passa da `write_file` + `compile`. Un
agente che manipolasse il JSON vedrebbe il proprio lavoro sparire alla
compilazione dopo.

## Collegamento in 2 passi

1. **Genera un token personale**: nell'app, sezione **Team** → *Accesso da
   agenti esterni (MCP)* → **Genera token**. Il token si vede una volta sola
   (nel database resta solo il suo hash) e vale quanto il tuo utente: stessa
   ACL, stessi progetti, niente scorciatoie.
2. **Registra il server** nel tuo client MCP. Con Claude Code:

   ```bash
   claude mcp add --transport http pcb-studio https://pcb-studio.vercel.app/api/mcp/mcp \
     --header "Authorization: Bearer pcbs_iltuotoken"
   ```

   Con qualsiasi altro client MCP: stesso URL, header
   `Authorization: Bearer pcbs_...` — il transport e' HTTP (streamable).
   Self-hosting? Usa l'origin del tuo deployment, il resto non cambia.

L'autenticazione e' il solo cancello: niente SSO Vercel davanti, il token
personale basta.

## Esempio di sessione

> «Apri il progetto bat-bs, guarda i problemi di piazzamento e sistemali:
> sposta i componenti che si sovrappongono, ricompila e dimmi quante
> connessioni restano non instradate.»
