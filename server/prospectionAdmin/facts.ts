import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  prospAiCalls,
  prospContacts,
  prospDocuments,
  prospEstablishments,
  prospEvidence,
  prospSources,
} from "../../drizzle/prospectionSchema";
import {
  CONTACT_EVIDENCE_FIELDS,
  EVIDENCE_FIELDS,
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
 *
 * Un fait relevé par le robot (I8) porte sa preuve (EX-M4-02, EX-M10-03) :
 * la page lue (adresse et date), la citation retrouvée par le code à sa
 * position dans le texte stocké, la confiance du modèle, l'appel d'IA et la
 * version de la consigne. Il reste « extracted » tant que le validateur ne
 * l'a pas confirmé : listFactsToVerify les donne à relire, par
 * établissement, avec les champs que rien ne renseigne encore.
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
  /** La preuve d'un fait du robot ; null pour un fait ajouté à la main. */
  confidence: number | null;
  excerptStart: number | null;
  promptVersion: string | null;
  aiCallReference: string | null;
  documentFinalUrl: string | null;
  documentFetchedAt: Date | null;
};

const factColumns = {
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
  confidence: prospEvidence.confidence,
  excerptStart: prospEvidence.excerptStart,
  promptVersion: prospEvidence.promptVersion,
  aiCallReference: prospAiCalls.reference,
  documentFinalUrl: prospDocuments.finalUrl,
  documentFetchedAt: prospDocuments.fetchedAt,
};

/** Les faits d'un établissement, les plus récents d'abord. */
export async function listFacts(
  db: ProspectionDb,
  input: { establishmentId: number }
): Promise<FactView[]> {
  return db
    .select(factColumns)
    .from(prospEvidence)
    .leftJoin(prospContacts, eq(prospContacts.id, prospEvidence.contactId))
    .leftJoin(prospSources, eq(prospSources.id, prospEvidence.sourceId))
    .leftJoin(prospDocuments, eq(prospDocuments.id, prospEvidence.documentId))
    .leftJoin(prospAiCalls, eq(prospAiCalls.id, prospEvidence.aiCallId))
    .where(eq(prospEvidence.establishmentId, input.establishmentId))
    .orderBy(desc(prospEvidence.capturedAt), desc(prospEvidence.id))
    .limit(FACTS_LISTED_MAX);
}

const ADDRESS_MASK = "[adresse masquée]";
/**
 * Toute adresse, même mal formée : son « @ » écrit aussi « ＠ » (pleine
 * chasse) ou « ﹫ » (petite forme), collé ou entouré de blancs (espaces
 * insécables compris), ou déguisé contre les robots (« (at) », « [at] »,
 * « [arobase] », « arobase »), avec les points déguisés de son domaine
 * (« (dot) », « [point] ») ; elle finit sur une lettre ou un chiffre (le
 * point final d'une phrase reste).
 */
const EMAIL_LIKE =
  /[^\s<>()@\uFF20\uFE6B,;:"'`[\]{}|\\]+(?:\s*[@\uFF20\uFE6B]\s*|\s*[[({]\s*(?:at|arobase)\s*[\])}]\s*|\s+arobase\s+)[^\s<>()@\uFF20\uFE6B,;:"'`[\]{}|\\]*[\p{L}\p{N}](?:\s*[[({]\s*(?:dot|point)\s*[\])}]\s*[\p{L}\p{N}_-]+)*/giu;

/** Un fait tel que l'aperçu le montre : jamais une adresse (celle d'un fait contact_email, ni une autre dans une citation). */
export function maskedFact<
  Fact extends { field: string; value: string; excerpt: string },
>(fact: Fact): Fact {
  if (fact.field === "contact_email")
    return { ...fact, value: ADDRESS_MASK, excerpt: ADDRESS_MASK };
  return {
    ...fact,
    value: fact.value.replace(EMAIL_LIKE, ADDRESS_MASK),
    excerpt: fact.excerpt.replace(EMAIL_LIKE, ADDRESS_MASK),
  };
}

/** Les champs d'un établissement (aucun champ de personne) : ceux que le robot peut relever. */
export const ESTABLISHMENT_FIELDS: readonly EvidenceField[] =
  EVIDENCE_FIELDS.filter(
    field => !(CONTACT_EVIDENCE_FIELDS as readonly string[]).includes(field)
  );

export type FactsToVerify = Array<{
  reference: string;
  name: string;
  facts: FactView[];
  /**
   * EX-M4-04 : les champs de l'établissement qu'aucun fait ne renseigne,
   * quel que soit son statut (à vérifier, confirmé ou périmé) ou son
   * auteur ; un fait rejeté ne renseigne rien.
   */
  missingFields: EvidenceField[];
}>;

/**
 * Les faits relevés par le robot qui attendent le validateur (« extracted »),
 * les plus récents d'abord, avec leur preuve, par établissement, avec les
 * champs que rien ne renseigne ; aucune adresse, comme dans l'aperçu d'un
 * message.
 */
export async function listFactsToVerify(
  db: ProspectionDb
): Promise<FactsToVerify> {
  const rows = await db
    .select({
      ...factColumns,
      establishmentId: prospEstablishments.id,
      establishmentReference: prospEstablishments.reference,
      establishmentName: prospEstablishments.name,
    })
    .from(prospEvidence)
    .innerJoin(
      prospEstablishments,
      eq(prospEstablishments.id, prospEvidence.establishmentId)
    )
    .leftJoin(prospContacts, eq(prospContacts.id, prospEvidence.contactId))
    .leftJoin(prospSources, eq(prospSources.id, prospEvidence.sourceId))
    .leftJoin(prospDocuments, eq(prospDocuments.id, prospEvidence.documentId))
    .leftJoin(prospAiCalls, eq(prospAiCalls.id, prospEvidence.aiCallId))
    .where(
      and(
        eq(prospEvidence.extractor, "robot"),
        eq(prospEvidence.status, "extracted")
      )
    )
    .orderBy(desc(prospEvidence.capturedAt), desc(prospEvidence.id))
    .limit(FACTS_LISTED_MAX);
  const groups = new Map<number, FactsToVerify[number]>();
  for (const {
    establishmentId,
    establishmentReference,
    establishmentName,
    ...fact
  } of rows) {
    const group = groups.get(establishmentId) ?? {
      reference: establishmentReference,
      name: establishmentName,
      facts: [],
      missingFields: [],
    };
    group.facts.push(maskedFact(fact));
    groups.set(establishmentId, group);
  }
  if (groups.size === 0) return [];
  // Tous les faits de ces établissements, pas seulement ceux de la liste (bornée, et sans les faits déjà décidés).
  const present = await db
    .selectDistinct({
      establishmentId: prospEvidence.establishmentId,
      field: prospEvidence.field,
    })
    .from(prospEvidence)
    .where(
      and(
        inArray(prospEvidence.establishmentId, [...groups.keys()]),
        ne(prospEvidence.status, "rejected")
      )
    );
  for (const [id, group] of groups) {
    const known = new Set(
      present.filter(row => row.establishmentId === id).map(row => row.field)
    );
    group.missingFields = ESTABLISHMENT_FIELDS.filter(
      field => !known.has(field)
    );
  }
  return [...groups.values()];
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
