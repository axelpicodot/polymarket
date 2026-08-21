# pm-latency-bot — bot de latence sur les marchés BTC 15 min de Polymarket

Bot en **Rust** qui surveille en temps réel le prix spot du BTC (Binance /
Coinbase, WebSocket) et le carnet d'ordres Polymarket (CLOB WebSocket) des
marchés récurrents **« Bitcoin Up or Down » 15 minutes**
(slugs `btc-updown-15m-{fenêtre}`), détecte les moments où le carnet est en
retard sur le spot, et prend le trade quand l'écart **net de frais** dépasse un
seuil. Deux modes :

- **`paper` (défaut)** : données 100 % réelles, exécutions simulées contre le
  carnet réel (avec latence simulée), PnL suivi trade par trade dans un ledger
  JSONL. Aucun fonds, aucune clé requise. **C'est le mode qui répond à la
  question « est-ce que les PnL sont réels ? »**
- **`live`** : mêmes signaux, ordres FAK (immediate-or-cancel) réellement
  signés (EIP-712) et postés sur le CLOB. Double opt-in obligatoire
  (`mode="live"` **et** `--live`), clé privée via variable d'environnement,
  garde-fous de taille.

## Ce que le bot fait vraiment (et ne fait pas)

- Il **ne prédit pas** le BTC. Il calcule une *fair value* de la probabilité
  « Up » à partir du spot en direct, puis compare au prix affiché par le carnet
  Polymarket. Si le carnet n'a pas encore réagi à un mouvement du spot
  (déclencheur : saut ≥ `jump_bps` en < `jump_window_ms`), l'écart est traité
  comme du retard, pas comme une opinion.
- **Mode latence pure par défaut (`signal.anchor = "book"`)** : la cible
  d'entrée n'est pas la fair value absolue (un modèle peut se tromper de
  niveau), mais le **mid actuel du carnet + le mouvement de fair value depuis
  le saut**. Le désaccord absolu modèle-vs-marché s'annule mathématiquement ;
  il ne reste que ce que le carnet n'a *pas encore* intégré. C'est la
  formulation fidèle de « n'exploite que le retard ». Un mode `"model"`
  (conviction absolue) existe pour comparaison — les runs de test montrent
  qu'il sur-trade dès que le modèle et le marché divergent durablement.
- **La règle de résolution réelle est prise en compte** : ces marchés résolvent
  sur le **TWAP Chainlink de la fenêtre** comparé au prix de début de fenêtre —
  pas sur close vs open. La fair value du bot intègre le TWAP partiel déjà
  réalisé : `p = Φ(((W·A + τ·S)/(W+τ) − K) / ((τ/(W+τ))·σ$·√(τ/3)))`.
  En fin de fenêtre, le TWAP se « verrouille » et le modèle devient quasi
  certain — c'est là que les carnets en retard sont détectables.
- **Les frais taker sont modélisés exactement** : sur ces marchés rapides,
  Polymarket applique `frais = 1000 bps × min(p, 1−p) × parts` (lu en direct
  depuis l'API, champ `taker_base_fee`). À p = 0,50 cela fait **5 ¢ par part** —
  un « écart » de 3 ¢ près du milieu est donc perdant. Le bot n'entre que si
  `fair − prix payé − frais ≥ min_edge`, et le PnL du ledger est net de frais.
- Gestion du risque : taille fixe petite, plafond d'exposition, max de trades
  par fenêtre, cooldown, stop sur retournement de fair value, flatten avant la
  zone pile-ou-face de fin de fenêtre, limite de perte quotidienne
  (coupe-circuit), pause après pertes consécutives.

## Démarrage rapide (paper)

```bash
cd latency-bot
cp config.example.toml config.toml   # facultatif : sans fichier, défauts paper
cargo run --release -- run
```

Le bot affiche un `MARK` périodique (spot, fair value, carnets, cash, PnL) et
journalise chaque signal/fill/résolution dans `data/ledger.jsonl`. Ensuite :

```bash
cargo run --release -- report        # statistiques PnL du ledger
cargo run --release -- markets       # marché actif + carnets (sanity check)
```

Laissez tourner **plusieurs heures/jours** avant de conclure quoi que ce soit :
sur quelques fenêtres, le résultat est du bruit.

## Passage en réel (à vos risques)

1. Vérifiez la **légalité dans votre juridiction**. Polymarket bloque
   notamment la France (décision ANJ), les États-Unis (hors produit régulé
   dédié), et d'autres pays. Utiliser un contournement viole leurs CGU.
2. Créez/alimentez un compte Polymarket **dédié avec un petit montant**,
   exportez la clé privée (profil → settings → *Export private key* pour un
   compte email/Magic), notez l'adresse du profil (funder).
3. `cp .env.example .env` puis remplissez `POLY_PRIVATE_KEY` et
   `POLY_FUNDER_ADDRESS`. Dans `config.toml` : `mode = "live"`,
   `signature_type = 1` (compte email/Magic) ou `2` (wallet navigateur).
4. Test d'auth : `cargo run --release -- auth` (dérive les credentials CLOB).
5. Lancement : `cargo run --release -- run --live` — le double opt-in est
   volontaire. `live.max_order_usdc` plafonne chaque ordre.

La cryptographie du chemin live (hachage EIP-712 des ordres, signature,
ClobAuth L1, HMAC L2) est **validée octet par octet contre `py-clob-client`,
le client officiel** : `scripts/crosscheck_signing.py` (3 ordres BUY/SELL,
types de signature 0/1/2, exchange normal et neg-risk) passe intégralement,
et un vecteur HMAC de référence est ancré dans les tests Rust. Le POST
`/order` de bout en bout n'a en revanche pas pu être exercé sans compte
approvisionné : commencez par des tailles minimales (5 parts) et vérifiez vos
premiers fills dans l'UI Polymarket.

## Honnêteté sur la stratégie — à lire avant d'y croire

- **Le paper-trading est un plafond, pas un plancher.** Le simulateur applique
  la latence (fill contre le carnet *après* `sim_latency_ms`) et les frais,
  mais il suppose que la liquidité « en retard » vous attend : en réel, vous
  courez contre d'autres bots et les market makers annulent. Une partie des
  fills paper n'existerait pas en live. Le vrai test final, c'est le mode live
  à taille minimale.
- **« 0,3–0,8 % par trade »** est une hypothèse à vérifier, pas une promesse.
  Avec des frais de `1000 bps × min(p,1−p)`, l'edge net n'existe en pratique
  que sur des prix déjà polarisés (fin de fenêtre, TWAP quasi verrouillé) ou
  des dislocations franches. Le ledger enregistre l'edge signalé, l'âge du
  carnet au moment du signal et le PnL réalisé : c'est la mesure, faites-lui
  dire la vérité.
- **Anti-sélection** : quand vous êtes servi sur une cote « en retard », c'est
  parfois que quelqu'un de plus rapide savait pourquoi il vous la laissait.
  Attendez-vous à un taux de fill réel < taux paper, et à des fills pires.
- **Résolution** : le bot approxime le TWAP Chainlink avec son propre spot
  (Binance/Coinbase) — écart typiquement faible mais non nul. Les fenêtres qui
  finissent à quelques dollars près du strike peuvent résoudre « contre » le
  proxy. Le flatten pré-résolution (`hold_min_fair`) limite cette exposition.
- **CryptoQuant etc.** : données on-chain, minutes/heures de granularité —
  inutiles pour de la latence sub-seconde ; volontairement non intégrées.

## Architecture

```
src/
├── main.rs        CLI : run / markets / report / auth / debug-sign
├── config.rs      config TOML (défauts sûrs, mode paper)
├── feeds.rs       spot WS Binance→Binance Vision→Coinbase (rotation),
│                  vol réalisée EWMA 1 s, détection de sauts
├── gamma.rs       découverte des marchés (slug btc-updown-15m-{unix}),
│                  seed strike/TWAP via klines si on rejoint en cours
├── clob.rs        REST + WS carnet (snapshot `book`, deltas `price_change`,
│                  fallback REST, reconnexion), auth L1/L2
├── engine.rs      fair value TWAP, edge net de frais, entrées/sorties, risque,
│                  résolution de fenêtre, marks
├── paper.rs       exécuteur simulé (latence → fill sur le carnet courant)
├── exec_live.rs   ordres FOK réels : montants entiers 1e6, EIP-712, POST /order
├── signer.rs      clé secp256k1, keccak EIP-712 (Order + ClobAuth), HMAC L2
├── pnl.rs         portefeuille, ledger JSONL, rapport
├── types.rs       carnet, walk buy/sell, formule de frais
└── net.rs         TLS rustls + CA additionnels + tunnel CONNECT (proxys)
```

Latence de décision interne : < 1 ms (le chemin signal→ordre est en mémoire) ;
la latence de bout en bout est dominée par le réseau et elle est mesurée et
journalisée sur chaque fill (`latency_ms`), ainsi que l'âge du carnet au
moment du signal (`book_age_ms`).

## Tests

```bash
cargo test                                   # 30 tests unitaires
python3 scripts/crosscheck_signing.py \
    target/debug/pm-latency-bot              # parité signatures avec py-clob-client
```
