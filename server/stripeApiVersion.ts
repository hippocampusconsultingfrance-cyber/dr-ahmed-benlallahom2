import type Stripe from "stripe";

/**
 * Version de l'API Stripe de chaque client Stripe du serveur (sessions de paiement, remboursements,
 * reprise des créneaux retenus, vérification du webhook), écrite ici plutôt que laissée au choix
 * implicite du SDK. `satisfies` exige qu'elle reste celle du SDK installé (stripe 23.4.0, dont les
 * types ne décrivent que cette version) : un SDK qui en change fait échouer `pnpm check`, et
 * server/stripeApiVersion.test.ts, tant que la nouvelle version n'a pas été relue et reportée ici.
 * Les évènements du webhook suivent, eux, la version de l'endpoint dans Stripe, sinon celle du
 * compte, que suit l'endpoint de production (relevé du 29 décembre 2026) : docs/EXPLOITATION.md,
 * « Version de l'API Stripe et moyens de paiement ».
 */
export const STRIPE_API_VERSION =
  "2026-12-16.endive" satisfies typeof Stripe.API_VERSION;
