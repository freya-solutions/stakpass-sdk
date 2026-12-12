# SDK StakPass (`@stakpass/sdk`) — fonctionnalités

Ce document liste ce que le SDK doit offrir. Il sert de cahier des charges pour la phase 7 (voir `../tasks/todo.md`).

Le SDK permet à l'organisateur d'un événement de vendre ses billets sur son propre site, avec la clé d'API de cet événement (plan PRO). Il est écrit en TypeScript, sans dépendance, et appelle l'API partenaire du gateway (`/core/partner/v1/*`).

## 1. Modes d'utilisation

Un seul package, deux modes. Le mode est déduit du préfixe de la clé.

| | Navigateur | Serveur |
|---|---|---|
| Clé | publiable `spk_pub_…` | secrète `spk_live_…` |
| `Origin` | envoyé par le navigateur, doit correspondre exactement à un site autorisé de la clé | jamais envoyé |
| `Idempotency-Key` | non | oui, généré automatiquement |
| `orders.list` | refusé (403 `API_KEY_KIND_NOT_ALLOWED`) | oui |
| Accès à une commande | `X-Order-Token` | par la clé |
| Helpers de paiement (widget) | oui | non |

Règles :
- `init` lève une erreur si une clé `spk_live_` est utilisée dans un navigateur (`typeof window !== 'undefined'`).
- `init` lève une erreur si la clé n'a aucun des deux préfixes connus.
- Environnements : navigateurs modernes, Node 18+, runtimes edge (le SDK repose sur `fetch`).

## 2. Initialisation

```ts
const sp = StakPass.init({
    publishableKey: 'spk_pub_…', // ou secretKey: 'spk_live_…'
    baseUrl: 'https://api.stakpass.com', // optionnel, valeur par défaut (le SDK ajoute /core/partner/v1)
    timeoutMs: 15_000,           // optionnel
    maxRetries: 2,               // optionnel
    orderTokenTtlMs: 2_592_000_000, // optionnel, navigateur : durée de conservation du token de commande (30 jours)
});
```

## 3. Lecture de l'événement

| Méthode | Route | Rôle |
|---|---|---|
| `event.get()` | `GET /event` | Événement lié à la clé (l'événement vient toujours de la clé) |
| `tickets.list()` | `GET /tickets` | Billets en vente |
| `packs.list()` | `GET /ticket-packs` | Packs de billets |
| `promo.validate(code)` | `GET /promo-codes/validate` | Valide un code promo : renvoie `{ code, discountType, discountValue }`. La remise est appliquée par la commande ; le panier peut l'afficher |
| `attendeeFormFields.list()` | `GET /attendee-form-fields` | Questions actives posées aux acheteurs, dans l'ordre de l'organisateur (`id`, `scope` `ORDER`/`TICKET`, `type`, `label`, `helpText`, `required`, `options`, `position`, `ticketIds`). Tableau vide sans formulaire. Plan PRO requis (403 `PLAN_FEATURE_UNAVAILABLE`), 404 `EVENT_NOT_FOUND` si l'événement n'existe plus |

## 4. Statistiques

| Méthode | Route | Rôle |
|---|---|---|
| `track.view({ referrer?, utmSource?, utmMedium?, utmCampaign? })` | `POST /view` | Compte une vue, dédupliquée par visiteur sur 30 minutes. Appelé automatiquement au chargement (désactivable). Le SDK génère le `visitorId` (64 caractères max) et lit les `utm_*` de l'URL |
| `track.share(platform)` | `POST /share` | Compte un partage, à appeler au clic de partage. `platform` : `LINK`, `WHATSAPP`, `TWITTER` ou `FACEBOOK` |

## 5. Commande

| Méthode | Route | Rôle |
|---|---|---|
| `orders.create({ buyer, tickets?, packs?, promoCode?, vendorCode?, attendeeFormAnswers?, language? })` | `POST /orders` | Crée la commande (statut `INIT`), ses billets sont réservés 15 minutes (`holdExpiresAt`), prolongés de 15 minutes à chaque `pay` dans la limite de 45 minutes après la création ; non payée, elle passe `EXPIRED`. Au plus `MAX_RESERVED_TICKETS_PER_ORDER` billets réservés (`ORDER_TOO_MANY_RESERVED_TICKETS`). En mode navigateur, attend d'abord le tour de l'acheteur dans la file d'attente de l'événement (`onWaiting`, `onPaused`, `onSoldOut`, `onEntryExpired`) jamais renvoyée une fois acceptée, après une erreur réseau ou un timeout (un refus de la file n'a rien créé et est repris, `WAITING_ROOM_BUSY` pendant 2 minutes au plus) ; `WAITING_ROOM_ORDER_IN_PROGRESS` (409) signifie un double envoi sur la même entrée. Un tour admis donne une seule commande : une fois la commande créée, une nouvelle commande demande un nouveau tour (`WAITING_ROOM_TURN_USED`, 429), modifier la sélection de la commande ouverte non ; sur `WAITING_ROOM_TURN_USED` ou `WAITING_ROOM_TURN_EXPIRED` le SDK rejoint la file avec les mêmes callbacks. Le jeton est lié à la clé publiable qui a rejoint la file : une clé publiable ne commande qu'avec ses propres jetons ; en mode serveur, passer le jeton reçu de la page (`waitingRoomToken`), obtenu par n'importe quelle clé publiable du même événement. Les jetons émis avant que la file soit toujours active sont refusés : l'acheteur rejoint la file. Renvoie `accessToken` une seule fois. `language` : `'EN'` ou `'FR'`, omis si absent. `attendeeFormAnswers` (`{ order?, tickets? }`) : `order` = réponses ORDER par id de question ; `tickets` = une entrée `{ ticketId, answers }` par billet émis visé par une question (packs développés, aucune entrée pour un billet non visé). Valeurs : chaîne (TEXT, LONG_TEXT, EMAIL, PHONE, SELECT, DATE `YYYY-MM-DD`), nombre (NUMBER), booléen (CHECKBOX, `true` si obligatoire), tableau (MULTI_SELECT). Rien à envoyer sans formulaire. 400 : `ATTENDEE_FORM_ANSWER_REQUIRED`, `_INVALID`, `_UNKNOWN_FIELD`, `_TICKETS_MISMATCH`. La commande renvoyée porte `attendeeFormAnswers` (valeurs enveloppées `{ label, type, value }`, `null` sans formulaire), aussi dans `orders.list` et `orders.get` |
| `orders.get(id)` | `GET /orders/:id` | Statut de la commande |
| `orders.tickets(id)` | `GET /orders/:id/tickets` | Billets de la commande, disponibles une fois payée |
| `orders.receipt(id)` | `GET /orders/:id/receipt` | Reçu PDF d'une commande payée, renvoyé en `Blob`. Plan PRO/CUSTOM requis (403 `PLAN_FEATURE_UNAVAILABLE`). Le 404 `ORDER_NOT_FOUND` couvre aussi « pas encore payée » et « mauvais jeton » |
| `orders.list(params?)` | `GET /orders` | Liste des commandes de l'événement. **Serveur seulement** |
| `orders.cancel(id)` | `POST /orders/:id/cancel` | Annule une commande non payée, ses billets sont remis en vente. 409 `PAYMENT_IN_PROGRESS` dès qu'un paiement a été reçu, ou tant qu'un paiement peut être en cours : jusqu'à environ 20 minutes après le lancement d'un paiement. Réessayer plus tard |
| `queue.join()` / `queue.waitForTurn(callbacks)` / `queue.rejoin()` / `queue.token()` | `POST` puis `GET /waiting-room` | File d'attente de l'événement, clé publiable seulement. `join` quand l'acheteur commence à acheter, jamais au chargement de la page ; la place est gardée tant que la page interroge, et une interrogation en échec est retentée. Une file saturée (`WAITING_ROOM_BUSY`, `WAITING_ROOM_FULL`, `WAITING_ROOM_TOO_MANY_ENTRIES`) est réinterrogée après son `Retry-After` pendant 2 minutes au plus, puis le dernier refus est levé. `rejoin()` rejoint la file après une place perdue ou un tour déjà utilisé (`WAITING_ROOM_TURN_USED`), en gardant la sélection de la page. `token()` donne le jeton à passer au serveur qui crée la commande |
| `orders.watch(id, callback, opts?)` | `GET /orders/:id` en boucle | Polling avec backoff jusqu'à un statut final (`PAID`, `REFUND`, `CANCELLED`, `EXPIRED`). Renvoie `{ stop, done }`. `waitForPayment` et `waitForTickets` en sont les raccourcis |

Acheteur (`buyer`) : obligatoire. Un compte existant est réutilisé. Un compte non vérifié est repris par code OTP.

En mode navigateur, le token de commande est stocké par commande dans `localStorage` (préfixe `stakpass:order-token:`) avec sa date d'expiration, pour que la commande reste lisible depuis un autre onglet, un lien d'e-mail ou la page de retour du paiement. Replis : `sessionStorage`, puis la mémoire. Durée : 30 jours par défaut (`orderTokenTtlMs`). Un token expiré est supprimé à la lecture, et les entrées expirées sont purgées au démarrage du client. Une entrée `sessionStorage` sans expiration (token seul) est lue aussi. Le token est envoyé en `X-Order-Token` sur `get`, `pay`, `tickets` et `watch`. Un token manquant ou faux donne un 404, comme une commande inconnue.

### Helper de panier (v1)

Objet en mémoire, sans appel réseau, pour préparer une commande avant `orders.create` (`createCart()`) :
- `createCart(initial?)`, `addTicket(id, qty)`, `addPack(id, qty)`, `setTicket`, `setPack` (0 supprime la ligne), `removeTicket`, `removePack`, `clear`, `isEmpty`.
- `totals(catalog, promo?)` : `{ subtotal, discount, total }` indicatif, frais exclus, remise `FIXED` ou `PERCENTAGE`.
- `validate(catalog)` : problèmes que le backend refuserait (`EMPTY`, `TICKET_NOT_FOUND`, `PACK_NOT_FOUND`, `SALES_CLOSED`, `INSUFFICIENT_STOCK`, `QUANTITY_TOO_HIGH` au-delà de 100, `TOO_MANY_TICKETS` au-delà de 200 billets, packs développés).
  Le stock vient de `remaining` (ou `capacity - soldCount - reservedCount` si l'API ne l'envoie pas). Un pack est borné par le stock de chacun de ses billets, et les packs du panier, dans leur ordre d'ajout, prennent leurs billets sur le stock restant avant les lignes de billets.
- `ticketCount(catalog)` : billets reçus, packs développés.
- `toOrderItems()` : `{ tickets, packs }` à étaler dans `orders.create({ buyer, ...cart.toOrderItems() })`.

Le total du panier est indicatif. Le backend reste la référence : le montant de la commande vient de `orders.create`.

## 6. Paiement

| Méthode | Route | Rôle |
|---|---|---|
| `orders.pay(id, { provider, returnUrl? })` | `POST /orders/:id/initiate-payment` | Initie le paiement chez le fournisseur |
| `orders.confirmFree(id)` | `POST /orders/:id/confirm` | Confirme une commande gratuite, sans paiement |
| `orders.confirm(id, { provider?, returnUrl? })` | `GET /orders/:id` puis `confirm` ou `initiate-payment` | Choisit selon le montant : gratuit → `confirm`, payant → `initiate-payment` |

Helpers (sous-chemin `@stakpass/sdk/browser`) :
- **kkiapay** : charge le widget, l'ouvre, puis lance `watch` jusqu'au statut final.
  Rejette quand l'acheteur ferme le widget : avec `PAYMENT_FAILED` si l'opérateur a refusé le paiement auparavant (`data.transactionId` : la transaction kkiapay refusée, si le widget la fournit), avec `PAYMENT_CLOSED` sinon. Un nouvel essai réussi dans le widget compte comme payé. Message à afficher dans ce cas, par exemple : « Paiement refusé par l'opérateur, essayez un autre moyen de paiement ».
- **Stripe** : redirige vers l'URL de paiement. `returnUrl` est obligatoire et doit correspondre aux sites autorisés de la clé.

## 7. Robustesse

- Timeout configurable, `AbortSignal` accepté sur chaque appel ; un appel ou une attente annulé rejette avec `ABORTED`.
- Retry sur erreur réseau et sur 429 (en respectant `Retry-After`).
- Pas de retry automatique sur `orders.create` en mode navigateur (pas d'idempotence côté navigateur) : une commande acceptée n'est jamais renvoyée. En mode serveur, le retry est sûr grâce à l'`Idempotency-Key`.
- Erreurs typées : `StakPassError { code, status, message }`. Les codes sont exposés en constantes, par exemple `API_KEY_ORIGIN_NOT_ALLOWED`, `API_KEY_KIND_NOT_ALLOWED`, `INVALID_API_KEY`, `RATE_LIMIT_EXCEEDED`, `ORDER_NOT_FOUND`.
- Une clé révoquée est refusée par le backend en moins de 60 s.

## 8. Sécurité

- La clé n'apparaît jamais dans les logs ni dans les messages d'erreur du SDK.
- Une clé publiable est liée aux sites autorisés : copiée ailleurs, elle est refusée par le backend (403 `API_KEY_ORIGIN_NOT_ALLOWED`). `http(s)://localhost` et `http(s)://127.0.0.1` peuvent être autorisés pour le développement local.
- Aucune lecture de données personnelles d'autres acheteurs : les commandes du navigateur ne sont lisibles qu'avec leur token.
- Compromis du `localStorage` : un script injecté dans la page partenaire peut lire les tokens stockés. Un token ne donne accès qu'à la commande pour laquelle il a été émis.

## 9. Distribution et développement

- Types complets (entrées, réponses, enums).
- Chaque requête envoie `X-StakPass-SDK-Version` : la version npm du paquet, prerelease comprise, lue dans `package.json` au build.
- Formats : ESM, CJS, types, et un build IIFE (`window.StakPass`) pour une balise `<script>` sans bundler.
- Points d'entrée : `@stakpass/sdk` (cœur, navigateur et serveur) et `@stakpass/sdk/browser` (DOM : widget kkiapay, stockage du token).
- Outillage : pnpm, tsup, Vitest, Biome.
- Tests : matrice des deux modes avec `fetch` mocké.
- README en deux parties (navigateur, serveur) et un exemple HTML de parcours complet.

## 10. Hors v1

- Composant UI de checkout prêt à l'emploi.
- Webhook sortant signé `order.paid`.
- Clés de test (sandbox).
- Clé multi-événements.
- Plugins PHP et WordPress.

## 11. Décisions prises et points restants

- URL de base du gateway en production : `https://api.stakpass.com` (option `baseUrl`). Décidé.
- Canaux de partage : ceux du backend (`LINK`, `WHATSAPP`, `TWITTER`, `FACEBOOK`). Décidé.
- Helper de panier : dans la v1. Décidé.
- Widget kkiapay sur un domaine tiers : confirmé par le propriétaire, à revérifier en phase 8.

## 12. État d'avancement (phase 7)

Fait : client HTTP (retries, timeout, annulation), ressources, mode navigateur et serveur, token de commande, panier, polling, helpers kkiapay et Stripe, build ESM + CJS + IIFE, 41 tests, README, exemple HTML, release avec bumpp.

Écarts avec le plan initial :
- Statuts de commande réels : `INIT`, `PENDING`, `PAID`, `REFUND`, `CANCELLED`, `EXPIRED` (pas de `FAILED`).
- Le corps de commande est `tickets` + `packs`, pas `items`.
- Bundler : tsdown à la place de tsup (tsup 9 ne génère pas les types avec TypeScript 7). Le build IIFE est `dist/stakpass.iife.js`.

Non vérifié : le widget kkiapay sur un domaine tiers, le parcours complet contre un vrai backend (phase 8). Le script `https://cdn.kkiapay.me/k.js` et les fonctions globales utilisées par le helper reprennent l'API du paquet `kkiapay` employé par le frontend ; à confirmer en navigateur.
