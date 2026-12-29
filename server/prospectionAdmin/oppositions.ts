import { TRPCError } from "@trpc/server";
import { desc } from "drizzle-orm";
import { prospSuppressions } from "../../drizzle/prospectionSchema";
import type {
  HandoffReason,
  SuppressionScope,
} from "../../shared/prospection/constants";
import { PATIENT_REFUSAL_PREFIX } from "../../shared/prospection/labels";
import { EXCLUSION_HANDOFF_PUBLIC_KEY } from "../exclusionHandoff";
import {
  handOffValue,
  isPatientAddress,
  prospectionHandOffInsert,
  recentHandOffs,
  sealForHandOff,
} from "./handoff";
import {
  adminActorRef,
  adminAuditInsert,
  journalReason,
  type ProspectionDb,
} from "./journal";

/**
 * « Ajouter une opposition » (design § 7.5.3, § 8.1) : l'administration
 * scelle l'adresse ou le domaine pour le robot, avec sa ligne de journal,
 * dans un lot. Une adresse connue comme patient (question santé ou
 * rendez-vous) n'est transmise que par le propriétaire, qui confirme qu'il
 * s'agit d'une adresse professionnelle avec un motif d'au moins 20
 * caractères (origine admin_override, journal opposition_override avec le
 * motif). Messages de contact et demandes RGPD ne bloquent jamais.
 */

export const OVERRIDE_REASON_MIN_CHARS = 20;

export const HANDOFF_KEY_MISSING_MESSAGE =
  "Clé de transmission du robot non inscrite dans le code : aucune opposition ne peut lui être transmise pour l'instant.";

export const PATIENT_OVERRIDE_REQUIRED_MESSAGE = `${PATIENT_REFUSAL_PREFIX} (consultation ou question santé) : seul le propriétaire peut la transmettre, en confirmant qu'il s'agit de son adresse professionnelle, avec un motif d'au moins 20 caractères.`;

export const VALUE_REFUSED_MESSAGE =
  "Adresse ou domaine invalide (une messagerie publique n'est jamais exclue en entier).";

/** La portée d'une valeur saisie : une adresse si elle contient « @ », sinon un domaine. */
export function oppositionScope(value: string): SuppressionScope {
  return value.includes("@") ? "email" : "domain";
}

/** La valeur scellée, ou une erreur claire (clé absente, valeur refusée). */
export function sealOrRefuse(
  scope: SuppressionScope,
  value: string,
  publicKey: string | null
): string {
  if (publicKey === null)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: HANDOFF_KEY_MISSING_MESSAGE,
    });
  if (handOffValue(scope, value) === null)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: VALUE_REFUSED_MESSAGE,
    });
  const sealed = sealForHandOff(scope, value, publicKey);
  if (sealed === null)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Scellement impossible : réessayez.",
    });
  return sealed;
}

export type OwnerOverride = { confirmed: true; reason: string };

/**
 * Une adresse connue comme patient : seul le propriétaire la transmet, en
 * confirmant qu'il s'agit d'une adresse professionnelle, avec un motif
 * d'au moins 20 caractères (design § 7.5.3, OD-24). Rend la confirmation.
 */
export function requireOwnerOverride(
  isOwner: boolean,
  override: OwnerOverride | undefined
): OwnerOverride {
  if (
    !isOwner ||
    override?.confirmed !== true ||
    override.reason.trim().length < OVERRIDE_REASON_MIN_CHARS
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: PATIENT_OVERRIDE_REQUIRED_MESSAGE,
    });
  return override;
}

export async function addOpposition(
  db: ProspectionDb,
  input: {
    openId: string;
    isOwner: boolean;
    value: string;
    scope?: SuppressionScope;
    reason: HandoffReason;
    override?: { confirmed: true; reason: string };
    handoffPublicKey?: string | null;
  }
) {
  const value = input.value.trim();
  const scope = input.scope ?? oppositionScope(value);
  const publicKey =
    input.handoffPublicKey === undefined
      ? EXCLUSION_HANDOFF_PUBLIC_KEY
      : input.handoffPublicKey;
  const sealed = sealOrRefuse(scope, value, publicKey);
  // La règle patient porte sur la valeur telle que le robot la recevra
  // (sealOrRefuse a refusé une valeur que handOffValue ne sait pas lire).
  const sealedValue = handOffValue(scope, value) ?? value;
  const patient =
    scope === "email" && (await isPatientAddress(db, sealedValue));
  const override = patient
    ? requireOwnerOverride(input.isOwner, input.override)
    : undefined;
  const origin = override ? "admin_override" : "admin_manual";
  await db.batch([
    prospectionHandOffInsert(db, {
      sealed,
      scope,
      reason: input.reason,
      origin,
      sourceRef: null,
      requestedBy: `admin:${adminActorRef(input.openId)}`,
    }),
    adminAuditInsert(db, {
      openId: input.openId,
      action: override ? "opposition_override" : "opposition_handed_off",
      entityType: "handoff",
      metadata: {
        scope,
        origin,
        opposition_reason: input.reason,
        ...(override ? { reason: journalReason(override.reason) } : {}),
      },
    }),
  ]);
  return { handedOff: true as const, scope, origin };
}

/** Les dernières transmissions et les dernières exclusions inscrites (empreintes, jamais une adresse). */
export async function recentOppositions(db: ProspectionDb, limit = 50) {
  const handOffs = await recentHandOffs(db, limit);
  const suppressions = await db
    .select({
      reference: prospSuppressions.reference,
      scope: prospSuppressions.scope,
      domain: prospSuppressions.domain,
      reason: prospSuppressions.reason,
      origin: prospSuppressions.origin,
      sourceRef: prospSuppressions.sourceRef,
      sequencerRequired: prospSuppressions.sequencerRequired,
      forwardedAt: prospSuppressions.forwardedAt,
      createdAt: prospSuppressions.createdAt,
    })
    .from(prospSuppressions)
    .orderBy(desc(prospSuppressions.id))
    .limit(limit);
  return { handOffs, suppressions };
}
