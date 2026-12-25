import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  prospContacts,
  prospDocuments,
  prospEstablishments,
  prospEvidence,
  prospSources,
} from "../../drizzle/prospectionSchema";
import {
  CONTACT_EVIDENCE_FIELDS,
  type EvidenceField,
} from "../../shared/prospection/constants";
import {
  adminActorRef,
  adminAuditInsert,
  changedByThisBatch,
  prospectionReference,
  type ProspectionDb,
} from "./journal";

/**
 * Les faits d'un établissement (design § 7.7, EvidenceCard) : chaque fait
 * garde sa valeur, sa citation, sa source et son statut. Le validateur
 * confirme ou rejette un fait extrait, ou ajoute un fait vérifié à la main
 * (extracteur « admin », confirmé d'emblée). Un message ne cite que des
 * faits confirmés (sendChecks) ; un fait de plus de 12 mois devient
 * « outdated » (passe quotidienne du robot, EX-M4-05) et doit être
 * revérifié. Journal fact_confirmed ou fact_rejected dans le même lot.
 */

export const FACTS_LISTED_MAX = 100;

export type FactView = {
  id: number;
  reference: string;
  field: string;
  value: string;
  excerpt: string;
  status: string;
  extractor: string;
  contactReference: string | null;
  sourceLabel: string | null;
  documentUrl: string | null;
  capturedAt: Date;
  confirmedAt: Date | null;
};

/** Les faits d'un établissement, les plus récents d'abord. */
export async function listFacts(
  db: ProspectionDb,
  input: { establishmentId: number }
): Promise<FactView[]> {
  return db
    .select({
      id: prospEvidence.id,
      reference: prospEvidence.reference,
      field: prospEvidence.field,
      value: prospEvidence.value,
      excerpt: prospEvidence.excerpt,
      status: prospEvidence.status,
      extractor: prospEvidence.extractor,
      contactReference: prospContacts.reference,
      sourceLabel: prospSources.publicLabel,
      documentUrl: prospDocuments.url,
      capturedAt: prospEvidence.capturedAt,
      confirmedAt: prospEvidence.confirmedAt,
    })
    .from(prospEvidence)
    .leftJoin(prospContacts, eq(prospContacts.id, prospEvidence.contactId))
    .leftJoin(prospSources, eq(prospSources.id, prospEvidence.sourceId))
    .leftJoin(prospDocuments, eq(prospDocuments.id, prospEvidence.documentId))
    .where(eq(prospEvidence.establishmentId, input.establishmentId))
    .orderBy(desc(prospEvidence.capturedAt), desc(prospEvidence.id))
    .limit(FACTS_LISTED_MAX);
}

/** Les faits cités par un message (evidence_ids), pour sendChecks. */
export async function factsByIds(
  db: ProspectionDb,
  ids: readonly number[]
): Promise<
  Array<{ id: number; status: string; value: string; excerpt: string }>
> {
  if (ids.length === 0) return [];
  return db
    .select({
      id: prospEvidence.id,
      status: prospEvidence.status,
      value: prospEvidence.value,
      excerpt: prospEvidence.excerpt,
    })
    .from(prospEvidence)
    .where(inArray(prospEvidence.id, [...ids]));
}

/** Ajouter un fait vérifié à la main : confirmé d'emblée, avec sa source. */
export async function addFact(
  db: ProspectionDb,
  input: {
    openId: string;
    establishment: string;
    contact?: string | null;
    field: EvidenceField;
    value: string;
    excerpt: string;
    source: string;
  }
) {
  const [target] = await db
    .select({ id: prospEstablishments.id })
    .from(prospEstablishments)
    .where(eq(prospEstablishments.reference, input.establishment))
    .limit(1);
  if (!target)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Établissement introuvable.",
    });
  let contactId: number | null = null;
  if (input.contact) {
    const [contact] = await db
      .select({ id: prospContacts.id })
      .from(prospContacts)
      .where(
        and(
          eq(prospContacts.reference, input.contact),
          eq(prospContacts.establishmentId, target.id)
        )
      )
      .limit(1);
    if (!contact)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Contact introuvable dans cet établissement.",
      });
    contactId = contact.id;
  }
  if (
    (CONTACT_EVIDENCE_FIELDS as readonly string[]).includes(input.field) &&
    contactId === null
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Un fait sur une personne se rattache à son contact.",
    });
  const [source] = await db
    .select({ id: prospSources.id })
    .from(prospSources)
    .where(eq(prospSources.reference, input.source))
    .limit(1);
  if (!source)
    throw new TRPCError({ code: "NOT_FOUND", message: "Source introuvable." });
  const reference = prospectionReference("EVD-");
  await db.batch([
    db.insert(prospEvidence).values({
      reference,
      establishmentId: target.id,
      contactId,
      field: input.field,
      value: input.value,
      excerpt: input.excerpt,
      sourceId: source.id,
      extractor: "admin",
      status: "confirmed",
      confirmedBy: adminActorRef(input.openId),
      confirmedAt: new Date(),
    }),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "fact_confirmed",
      entityType: "evidence",
      entityRef: reference,
      metadata: { field: input.field, added: true },
    }),
  ]);
  return { reference };
}

/** Confirmer ou rejeter un fait ; un fait rejeté ou périmé se confirme de nouveau après vérification. */
export async function decideFact(
  db: ProspectionDb,
  input: { openId: string; reference: string; decision: "confirm" | "reject" }
) {
  const [fact] = await db
    .select({
      id: prospEvidence.id,
      status: prospEvidence.status,
      field: prospEvidence.field,
    })
    .from(prospEvidence)
    .where(eq(prospEvidence.reference, input.reference))
    .limit(1);
  if (!fact)
    throw new TRPCError({ code: "NOT_FOUND", message: "Fait introuvable." });
  const status = input.decision === "confirm" ? "confirmed" : "rejected";
  if (fact.status === status)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        status === "confirmed" ? "Fait déjà confirmé." : "Fait déjà rejeté.",
    });
  await db.batch([
    db
      .update(prospEvidence)
      .set(
        status === "confirmed"
          ? {
              status,
              confirmedBy: adminActorRef(input.openId),
              confirmedAt: new Date(),
            }
          : { status }
      )
      .where(
        and(
          eq(prospEvidence.id, fact.id),
          sql`${prospEvidence.status} <> ${status}`
        )
      ),
    adminAuditInsert(db, {
      openId: input.openId,
      action: status === "confirmed" ? "fact_confirmed" : "fact_rejected",
      entityType: "evidence",
      entityRef: input.reference,
      metadata: { field: fact.field, from: fact.status },
      when: changedByThisBatch("prosp_evidence", fact.id),
    }),
  ]);
  return { ok: true as const, status };
}
