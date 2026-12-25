import { TRPCError } from "@trpc/server";
import { desc, eq, inArray, sql } from "drizzle-orm";
import {
  prospReconciliationAcks,
  prospReconciliationRuns,
  prospSettings,
} from "../../drizzle/prospectionSchema";
import {
  isAckableGapKind,
  type ReconciliationGap,
} from "../../shared/prospection/reconciliation";
import { adminActorRef, adminAuditInsert, type ProspectionDb } from "./journal";

/**
 * Le rapprochement avec le séquenceur, vu du site (design § 7.6.3) : les
 * derniers passages et leurs écarts, l'acquittement des écarts historiques
 * par le propriétaire, et la demande d'un nouveau passage.
 *  - Acquitter : propriétaire seul, motif d'au moins
 *    ACK_REASON_MIN_CHARS caractères, seulement les écarts acquittables
 *    (historiques, par entité) du passage cité ; tracking_on,
 *    foreign_campaigns et suppressions_missing_at_sequencer se corrigent à
 *    la source. Un lot : les acquittements et la ligne de journal
 *    reconciliation_gap_acknowledged.
 *  - Relancer : reconciliation_requested_at = maintenant, journal
 *    reconciliation_requested ; le robot passe au tick suivant. Après un
 *    passage sans écart, la fraîcheur exigée par send_allowed est
 *    satisfaite ; le propriétaire lève alors l'arrêt, avec un motif.
 */

export const ACK_REASON_MIN_CHARS = 20;
export const RUNS_LISTED = 10;

export const OWNER_ONLY_ACK_MESSAGE =
  "Seul le propriétaire acquitte un écart de rapprochement.";

const gapsOf = (value: unknown): ReconciliationGap[] =>
  Array.isArray(value)
    ? value.filter(
        (gap): gap is ReconciliationGap =>
          !!gap &&
          typeof gap === "object" &&
          typeof (gap as ReconciliationGap).gap_key === "string" &&
          typeof (gap as ReconciliationGap).kind === "string" &&
          typeof (gap as ReconciliationGap).entity_ref === "string"
      )
    : [];

/** Les derniers passages, leurs écarts (acquittés ou non) et la demande en cours. */
export async function listReconciliationRuns(db: ProspectionDb) {
  const runs = await db
    .select({
      id: prospReconciliationRuns.id,
      reference: prospReconciliationRuns.reference,
      trigger: prospReconciliationRuns.trigger,
      startedAt: prospReconciliationRuns.startedAt,
      finishedAt: prospReconciliationRuns.finishedAt,
      outcome: prospReconciliationRuns.outcome,
      counts: prospReconciliationRuns.counts,
      gaps: prospReconciliationRuns.gaps,
      acknowledgedCount: prospReconciliationRuns.acknowledgedCount,
    })
    .from(prospReconciliationRuns)
    .orderBy(desc(prospReconciliationRuns.startedAt))
    .limit(RUNS_LISTED);
  const keys = [
    ...new Set(runs.flatMap(run => gapsOf(run.gaps).map(gap => gap.gap_key))),
  ];
  const acks =
    keys.length === 0
      ? []
      : await db
          .select({
            gapKey: prospReconciliationAcks.gapKey,
            reason: prospReconciliationAcks.reason,
            acknowledgedAt: prospReconciliationAcks.acknowledgedAt,
          })
          .from(prospReconciliationAcks)
          .where(inArray(prospReconciliationAcks.gapKey, keys));
  const ackByKey = new Map(acks.map(ack => [ack.gapKey, ack]));
  const [settings] = await db
    .select({ requestedAt: prospSettings.reconciliationRequestedAt })
    .from(prospSettings)
    .where(eq(prospSettings.id, 1))
    .limit(1);
  return {
    requestedAt: settings?.requestedAt ?? null,
    runs: runs.map(run => ({
      reference: run.reference,
      trigger: run.trigger,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      outcome: run.outcome,
      counts: (run.counts ?? {}) as Record<string, number | string | null>,
      acknowledgedCount: run.acknowledgedCount,
      gaps: gapsOf(run.gaps).map(gap => ({
        kind: gap.kind,
        entityRef: gap.entity_ref,
        gapKey: gap.gap_key,
        ackable: isAckableGapKind(gap.kind),
        acknowledged: ackByKey.has(gap.gap_key),
        ackReason: ackByKey.get(gap.gap_key)?.reason ?? null,
      })),
    })),
  };
}

/** Acquitter des écarts historiques d'un passage : propriétaire seul, avec un motif. */
export async function acknowledgeGaps(
  db: ProspectionDb,
  input: {
    openId: string;
    isOwner: boolean;
    runReference: string;
    gapKeys: string[];
    reason: string;
  }
) {
  if (!input.isOwner)
    throw new TRPCError({ code: "FORBIDDEN", message: OWNER_ONLY_ACK_MESSAGE });
  const reason = input.reason.trim();
  if (reason.length < ACK_REASON_MIN_CHARS)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Motif obligatoire (${ACK_REASON_MIN_CHARS} caractères au moins).`,
    });
  const [run] = await db
    .select({
      id: prospReconciliationRuns.id,
      gaps: prospReconciliationRuns.gaps,
    })
    .from(prospReconciliationRuns)
    .where(eq(prospReconciliationRuns.reference, input.runReference))
    .limit(1);
  if (!run)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Rapprochement introuvable.",
    });
  const byKey = new Map(gapsOf(run.gaps).map(gap => [gap.gap_key, gap]));
  const keys = [...new Set(input.gapKeys)];
  const gaps: ReconciliationGap[] = [];
  for (const key of keys) {
    const gap = byKey.get(key);
    if (!gap)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Cet écart ne figure pas dans le rapprochement cité.",
      });
    if (!isAckableGapKind(gap.kind))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Cet écart ne s'acquitte pas : il se corrige à la source (suivi désactivé, campagne autorisée ou supprimée, exclusion transmise de nouveau).",
      });
    gaps.push(gap);
  }
  if (gaps.length === 0)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Aucun écart à acquitter.",
    });
  const already = await db
    .select({ gapKey: prospReconciliationAcks.gapKey })
    .from(prospReconciliationAcks)
    .where(
      inArray(
        prospReconciliationAcks.gapKey,
        gaps.map(gap => gap.gap_key)
      )
    );
  const known = new Set(already.map(row => row.gapKey));
  const fresh = gaps.filter(gap => !known.has(gap.gap_key));
  if (fresh.length === 0)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Ces écarts sont déjà acquittés.",
    });
  await db.batch([
    db.insert(prospReconciliationAcks).values(
      fresh.map(gap => ({
        gapKey: gap.gap_key,
        gapKind: gap.kind,
        entityRef: gap.entity_ref,
        runId: run.id,
        reason,
        acknowledgedBy: adminActorRef(input.openId),
      }))
    ),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "reconciliation_gap_acknowledged",
      entityType: "reconciliation",
      entityRef: input.runReference,
      metadata: { count: fresh.length, run: input.runReference },
    }),
  ]);
  return { ok: true as const, acknowledged: fresh.length };
}

/** Demander un nouveau passage au tick suivant (tout administrateur). */
export async function requestReconciliation(
  db: ProspectionDb,
  input: { openId: string }
) {
  await db.batch([
    db
      .update(prospSettings)
      .set({
        // L'horloge de la base, celle des passages du robot (started_at).
        reconciliationRequestedAt: sql`now()`,
        reconciliationRequestedBy: adminActorRef(input.openId),
      })
      .where(eq(prospSettings.id, 1)),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "reconciliation_requested",
      entityType: "reconciliation",
    }),
  ]);
  return { ok: true as const };
}
