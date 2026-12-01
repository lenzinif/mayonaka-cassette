# 真夜中Cassette (Mayonaka Cassette): roadmap e attività

Piano di sviluppo per portare il gioco dalla versione attuale (v0.8.1) alla beta e al rilascio.

---

## Indice

0. [Roadmap attiva — Prossimo ciclo di sviluppo](#0-roadmap-attiva--prossimo-ciclo-di-sviluppo)
1. [Sprite e prop prospettici (Prossimo MAJOR Update)](#1-sprite-e-prop-prospettici-prossimo-major-update)
2. [Nuovi ambienti e biomi](#2-nuovi-ambienti-e-biomi)
3. [Raccolta feedback](#3-raccolta-feedback)
4. [Meccaniche di gioco e progressione](#4-meccaniche-di-gioco-e-progressione)
5. [Dettagli visivi e sonori](#5-dettagli-visivi-e-sonori)

---

## 0. Roadmap attiva — Prossimo ciclo di sviluppo

Obiettivi fissati e ordinati per priorità e dipendenze tecniche.

### P0 — Fondamenta: Rendering
- [ ] **Terreno migliorato (oltre il monocolore):**
  - [ ] Superare l'attuale resa piatta a tinta unita del terreno fuori strada con dettagli procedurali/gradiente/texture coerenti con la profondità e il bioma, restando rigorosamente dentro il budget dei 60 FPS.

### P1 — Major Gameplay Overhaul
- [ ] **Revisione e fix completi del core gameplay:**
  - [ ] **Collisioni:** sistemare hitbox, rilevamento e risposta agli urti (traffico e prop a bordo strada), garantendo coerenza visiva e protezione del *flow state* senza impatti innaturali o inevitabili.
  - [ ] **Meccaniche di guida:** rivedere e rifinire fisica di sterzo, derapata, curva di coppia/velocità e sensibilità complessiva della vettura.
  - [ ] **Tofu Cup (`MelonSoda`):** sistemare fisica dello *slosh*, soglie di sversamento, leggibilità degli avvisi e bilanciamento della modalità Tofu.
  - [ ] **Groove Meter:** sistemare calcolo, guadagno/perdita, *decay*, soglie dei tier e coerenza con cambio marcia a tempo, derapata e collisioni.

### P2 — Gameplay & Interattività sui Beat Veloci (Dopo P1)
- [ ] **Velocità e interattività nei tratti a beat veloci:**
  - [ ] Alzare leggermente la velocità massima raggiungibile.
  - [ ] Rendere più interattivi i tratti in cui i beat sono più veloci, incentivando attivamente l'uso del cambio marcia e del beat-shift.
  - [ ] Verificare la leggibilità anticipata delle curve (segnaletica/`chevron`) e la tolleranza della derapata affinché l'aumento di velocità e ritmo non comprometta il *flow state* né causi urti inevitabili col traffico.

### P3 — Sprite e Prop Prospettici (Prossimo MAJOR Update)
- [ ] **Passaggio allo stile prospettico e volumetrico:**
  - [ ] Evolvere prop, sprite stradali e veicoli (dando finalmente un corpo tridimensionale/prospettico alle macchine) come prossimo MAJOR update del progetto. Tutti i dettagli operativi sono raccolti nella sezione [1. Sprite e prop prospettici](#1-sprite-e-prop-prospettici-prossimo-major-update).

### P4 — Personalizzazione Auto
- [ ] **Personalizzazione estetica del veicolo:**
  - [ ] Selezione di livree/colori (es. rosso corsa, bianco perla, viola o nero), varianti di cerchioni, dettagli e finiture in continuità con lo stile dell'abitacolo e con il nuovo corpo vettura prospettico.

### P5 — Long Term Theorycrafting
- [ ] **Nuovi tipi di macchina:**
  - [ ] Introdurre nuovi modelli/tipi di vettura selezionabili dal giocatore (oltre al modello base), realizzati con il nuovo stile volumetrico/prospettico.
- [ ] **Modalità prima persona:**
  - [ ] Implementare una visuale in prima persona completa a pieno schermo dalla postazione di guida.

---

## 1. Sprite e prop prospettici (Prossimo MAJOR Update)

Prossimo aggiornamento maggiore dedicato alla direzione artistica di prop e veicoli: passare da sprite piatti bidimensionali a una resa **prospettica e volumetrica**, sullo stile già raggiunto dal ponte, mantenendo i 60 FPS stabili.

### Stile prospettico e volume dei veicoli
- [ ] **Dare un corpo alle macchine:**
  - [ ] Riprogettare l'auto del giocatore con un corpo volumetrico e prospettico (fiancate, cofano/tetto, profondità in curva e sterzata, ombreggiatura coerente con la strada).
  - [ ] Riprogettare i veicoli del traffico con la stessa resa prospettica e profondità in base alla corsia/distanza.
- [ ] **Prop e sprite in stile prospettico:**
  - [ ] Rielaborare i prop bidimensionali piatti (edifici, portali, segnali, elementi urbani e naturali) introducendo volume, piani laterali e coerenza prospettica con ponte, viadotti e gallerie.

### Fluidità, LOD e nuovi prop/veicoli
- [ ] **Tweak alla fluidità di molti prop:**
  - [ ] Rifinire la scalatura e le transizioni continue dei prop per eliminare gli scatti visivi residui e le soglie discrete di dettaglio lungo la profondità, preservando il budget dei 60 FPS.
- [ ] **Nuovi prop a bordo strada:**
  - [ ] Distributori automatici (*jihanki*) illuminati a bordo strada: **temporaneamente sospesi dallo spawn** finché non verrà implementato il sistema di archetipi ambientali per chunk (`urbano` / `semiurbano`).
- [ ] **Varietà nel traffico:**
  - [ ] Nuovi veicoli oltre al kei truck: berline squadrate anni '80, furgoni per le consegne e motociclette con scia luminosa.

---

## 2. Nuovi ambienti e biomi

- [ ] Mount Haruna / Touge notturno: strada di montagna tra i pini, tornanti stretti, nebbia viola sui crinali e luna piena.
- [ ] Transizioni di palette: dissolvenza graduale dei colori tra cielo e orizzonte durante il passaggio tra i brani.
- [ ] **Sistema di Archetipi Ambientali per Chunk:** categorizzare i `RoadChunk` (es. `urbano`, `semiurbano`, `rurale`, `foresta`, `deserto`, `costiero`) affinché la densità, i prop stradali, i vignette (incluso il ritorno contestuale dei *jihanki*) e i corridoi di vegetazione siano coerenti col carattere ambientale del chunk.

---

## 3. Raccolta feedback

- [ ] Pulsante rapido per il feedback:
  - [ ] Inclusione di dati tecnici utili nei parametri URL: browser, risoluzione, framerate medio, brano giocato e stato della modalità Tofu.
- [ ] Spazi di discussione:
  - [ ] Canale della community per condividere punteggi, registrazioni e consigli sui brani.

---

## 4. Meccaniche di gioco e progressione

- [ ] Modalità crociera (Zen): guida rilassata senza collisioni né sversamenti, con cambio automatico, per ascoltare la musica senza penalità.
- [ ] Bivi di percorso differenziati: rendere le due diramazioni visivamente distinte, ad esempio una rampa panoramica sopraelevata a sinistra e un sottopasso a destra.

---

## 5. Dettagli visivi e sonori

- [ ] Particelle al neon:
  - [ ] Scintille dal fondo piatto quando l'auto tocca l'asfalto al termine di una discesa ripida.
  - [ ] Gocce di soda che lasciano un alone temporaneo sul parabrezza prima di svanire.
