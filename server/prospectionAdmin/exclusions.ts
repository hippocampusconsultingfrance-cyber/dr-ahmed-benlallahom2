import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  prospContacts,
  prospMessages,
  prospSuppressions,
} from "../../drizzle/prospectionSchema";
import { csvSafeRow } from "../../shared/csvSafe";
import type { HandoffReason } from "../../shared/prospection/constants";
import { EXCLUSION_HANDOFF_PUBLIC_KEY } from "../exclusionHandoff";
import { prospectionHandOffInsert } from "./handoff";
import {
  adminActorRef,
  adminAuditInsert,
  changedByThisBatch,
  type ProspectionDb,
} from "./journal";
import { sealOrRefuse } from "./oppositions";

/**
 * La sauvegarde de la liste d'exclusion (design § 7.9, sauvegarde
 * hebdomadaire) : des empreintes et des références, jamais une adresse
 * (seul le domaine d'une exclusion de domaine est en clair). Le fichier se
 * réimporte tel quel (type « exclusion_backup ») après une perte de la
 * base : le poivre ne changeant jamais, une empreinte reste valable.
 */

/** Les en-têtes que la lecture d'une sauvegarde reconnaît (EXCLUSION_BACKUP_CSV_SPEC). */
const BACKUP_COLUMNS = [
  "référence",
  "portée",
  "empreinte",
  "domaine",
  "motif",
  "origine",
  "référence source",
];

export async function exportExclusions(
  db: ProspectionDb,
  input: { openId: string; now?: Date }
): Promise<{ filename: string; content: string; rows: number }> {
  const rows = await db
    .select({
      reference: prospSuppressions.reference,
      scope: prospSuppressions.scope,
      fingerprint: prospSuppressions.fingerprint,
      domain: prospSuppressions.domain,
      reason: prospSuppressions.reason,
      origin: prospSuppressions.origin,
      sourceRef: prospSuppressions.sourceRef,
    })
    .from(prospSuppressions)
    .orderBy(asc(prospSuppressions.id));
  const lines = [
    csvSafeRow(BACKUP_COLUMNS),
    ...rows.map(row =>
      csvSafeRow([
        row.reference,
        row.scope,
        row.fingerprint,
        row.domain,
        row.reason,
        row.origin,
        row.sourceRef,
      ])
    ),
  ];
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  // La sauvegarde quitte la base : sa ligne de journal (nombre de lignes, jamais leur contenu).
  await adminAuditInsert(db, {
    openId: input.openId,
    action: "exclusions_exported",
    entityType: "suppression",
    metadata: { rows: rows.length },
  });
  return {
    filename: `sauvegarde-exclusions-${day}.csv`,
    content: `${lines.join("\r\n")}\r\n`,
    rows: rows.length,
  };
}

/**
 * « Exclure ce contact » (file de validation) : son adresse part scellée
 * vers le robot (origine admin_exclude, référence CTC-… du contact), qui
 * l'inscrit dans la liste d'exclusion, efface le contact et transmet
 * l'exclusion au séquenceur s'il connaît l'adresse ; ses brouillons et
 * messages approuvés sont annulés dans le même lot, avec les lignes de
 * journal message_cancelled et contact_excluded. Un message déjà en file
 * ou transmis est arrêté par le robot (effacement, transmission).
 */
export async function excludeContact(
  db: ProspectionDb,
  input: {
    openId: string;
    contact: string;
    reason: HandoffReason;
    handoffPublicKey?: string | null;
  }
) {
  const [contact] = await db
    .select({
      id: prospContacts.id,
      email: prospContacts.email,
      status: prospContacts.status,
    })
    .from(prospContacts)
    .where(eq(prospContacts.reference, input.contact))
    .limit(1);
  if (!contact)
    throw new TRPCError({ code: "NOT_FOUND", message: "Contact introuvable." });
  if (contact.status === "erased" || contact.email === null)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Contact déjà effacé : son adresse est déjà exclue ou n'existe plus.",
    });
  const publicKey =
    input.handoffPublicKey === undefined
      ? EXCLUSION_HANDOFF_PUBLIC_KEY
      : input.handoffPublicKey;
  const sealed = sealOrRefuse("email", contact.email, publicKey);
  const live = await db
    .select({ id: prospMessages.id, reference: prospMessages.reference })
    .from(prospMessages)
    .where(
      and(
        eq(prospMessages.contactId, contact.id),
        inArray(prospMessages.status, ["draft", "approved"])
      )
    );
  await db.batch([
    prospectionHandOffInsert(db, {
      sealed,
      scope: "email",
      reason: input.reason,
      origin: "admin_exclude",
      sourceRef: input.contact,
      requestedBy: `admin:${adminActorRef(input.openId)}`,
    }),
    db
      .update(prospMessages)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(prospMessages.contactId, contact.id),
          inArray(prospMessages.status, ["draft", "approved"])
        )
      ),
    ...live.map(message =>
      adminAuditInsert(db, {
        openId: input.openId,
        action: "message_cancelled",
        entityType: "message",
        entityRef: message.reference,
        metadata: { cause: "contact_excluded" },
        when: changedByThisBatch("prosp_messages", message.id),
      })
    ),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "contact_excluded",
      entityType: "contact",
      entityRef: input.contact,
      metadata: { reason: input.reason, cancelled: live.length },
    }),
  ]);
  return { ok: true as const, cancelled: live.length };
}
