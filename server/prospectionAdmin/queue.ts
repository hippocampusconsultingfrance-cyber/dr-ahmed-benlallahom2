import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  prospMessageApprovals,
  prospMessages,
  prospEvidence,
} from "../../drizzle/prospectionSchema";
import type {
  MessageLanguage,
  RejectionReason,
} from "../../shared/prospection/constants";
import {
  PROSPECTION_FOOTER_VERSION,
  type OutgoingMessage,
} from "../../shared/prospection/outgoingMessage";
import {
  SEND_CHECK_LABELS,
  sendChecks,
} from "../../shared/prospection/sendChecks";
import { factsByIds, listFacts } from "./facts";
import {
  adminActorRef,
  adminAuditInsert,
  changedByThisBatch,
  prospectionDatabaseError,
  prospectionReference,
  type ProspectionDb,
} from "./journal";
import { isKnownClient, KNOWN_CLIENT_MESSAGE } from "./knownClients";

/**
 * La file de validation (design § 7.7, ENF-24) : les brouillons à relire,
 * l'aperçu du message tel qu'il partira, la rédaction, la correction,
 * l'approbation et le rejet. Le site ne choisit jamais le destinataire :
 * l'approbation lie l'empreinte du contact (approvals_guard), et l'aperçu
 * n'en montre que la référence (« Destinataire : CTC-… (adresse
 * vérifiée) »). L'empreinte du texte affiché revient avec chaque geste :
 * un texte changé entre-temps donne CONFLICT, jamais l'approbation d'un
 * texte qui n'a pas été lu.
 *
 * Approuver exige : un brouillon, le texte affiché, un contact qui n'est
 * pas un client connu (décision 18), des contrôles du contenu sans écart
 * (sendChecks, pied complet compris) et le pied de la version en vigueur.
 * Un lot : l'approbation (avec ses contrôles), le statut, le journal.
 * L'approbation garde aussi l'empreinte du message tel qu'il partira, pied
 * compris (checks.outgoing_sha256) : une signature, une adresse des droits
 * ou un libellé de source changés après l'approbation font refuser la
 * transmission par le robot (push_refused:footer_changed).
 */

export const QUEUE_LISTED_MAX = 50;
export const TEXT_CHANGED_MESSAGE =
  "Le texte a changé depuis son affichage : relisez-le avant de continuer.";
export const FOOTER_CHANGED_MESSAGE =
  "Le pied du message (signature, adresse des droits ou source) a changé depuis son affichage : relisez-le avant de continuer.";

/** L'empreinte du message qui part : sha256(objet + "\n" + texte, pied compris), comme server/robot/messageHash.ts. */
function outgoingSha256(outgoing: OutgoingMessage): string {
  return createHash("sha256")
    .update(`${outgoing.subject}\n${outgoing.text}`, "utf8")
    .digest("hex");
}

const ADDRESS_MASK = "[adresse masquée]";
// Toute adresse, même mal formée ; elle finit sur une lettre ou un chiffre (le point final d'une phrase reste).
const EMAIL_LIKE =
  /[^\s<>()@,;:"'`[\]|\\]+@[^\s<>()@,;:"'`[\]|\\]*[\p{L}\p{N}]/gu;

/** Un fait tel que l'aperçu le montre : jamais une adresse (celle d'un fait contact_email, ni une autre dans une citation). */
function maskedFact<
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

const rowsOf = <Row>(result: unknown): Row[] =>
  Array.isArray(result)
    ? (result as Row[])
    : (((result as { rows?: Row[] } | null)?.rows ?? []) as Row[]);

const date = (value: unknown): Date | null =>
  value === null || value === undefined
    ? null
    : value instanceof Date
      ? value
      : new Date(String(value));

export type QueueRow = {
  reference: string;
  status: string;
  language: string;
  subject: string;
  createdAt: Date | null;
  decidedAt: Date | null;
  correctedByValidator: boolean;
  contactReference: string;
  jobTitle: string | null;
  establishmentReference: string;
  establishmentName: string;
};

type RawQueueRow = {
  reference: string;
  status: string;
  message_language: string;
  subject: string;
  created_at: unknown;
  decided_at: unknown;
  corrected_by_validator: boolean;
  contact_reference: string;
  job_title: string | null;
  establishment_reference: string;
  establishment_name: string;
};

const queueRow = (row: RawQueueRow): QueueRow => ({
  reference: row.reference,
  status: row.status,
  language: row.message_language,
  subject: row.subject,
  createdAt: date(row.created_at),
  decidedAt: date(row.decided_at),
  correctedByValidator: row.corrected_by_validator,
  contactReference: row.contact_reference,
  jobTitle: row.job_title,
  establishmentReference: row.establishment_reference,
  establishmentName: row.establishment_name,
});

/** Les brouillons (les plus anciens d'abord) et les messages approuvés ou en route. */
export async function listQueue(db: ProspectionDb) {
  const select = (
    where: ReturnType<typeof sql>,
    order: ReturnType<typeof sql>
  ) =>
    db.execute(sql`
      SELECT m.reference, m.status, m.message_language, m.subject, m.created_at, m.decided_at,
        m.corrected_by_validator, c.reference AS contact_reference, c.job_title,
        e.reference AS establishment_reference, e.name AS establishment_name
      FROM prospection.prosp_messages m
      JOIN prospection.prosp_contacts c ON c.id = m.contact_id
      JOIN prospection.prosp_establishments e ON e.id = m.establishment_id
      WHERE ${where}
      ORDER BY ${order}
      LIMIT ${QUEUE_LISTED_MAX}`);
  const [drafts, inFlight] = await Promise.all([
    select(sql`m.status = 'draft'`, sql`m.created_at, m.id`),
    select(
      sql`m.status IN ('approved', 'queued', 'pushed')`,
      sql`m.decided_at DESC NULLS LAST, m.id DESC`
    ),
  ]);
  return {
    drafts: rowsOf<RawQueueRow>(drafts).map(queueRow),
    inFlight: rowsOf<RawQueueRow>(inFlight).map(queueRow),
  };
}

/** Les contacts à qui un premier message peut être rédigé (sans message en cours, pays envoyable, établissement ni exclu ni bloqué). */
export async function listDraftCandidates(db: ProspectionDb) {
  const rows = rowsOf<{
    contact_reference: string;
    kind: string;
    job_title: string | null;
    establishment_reference: string;
    establishment_name: string;
    jurisdiction: string;
  }>(
    await db.execute(sql`
      SELECT c.reference AS contact_reference, c.kind, c.job_title, e.reference AS establishment_reference,
        e.name AS establishment_name, e.jurisdiction
      FROM prospection.prosp_contacts c
      JOIN prospection.prosp_establishments e ON e.id = c.establishment_id
      JOIN prospection.v_current_country_rules r ON r.jurisdiction = e.jurisdiction AND r.sendable
      WHERE c.status IN ('new', 'in_sequence') AND c.email_status = 'valid'
        AND e.pipeline_state NOT IN ('excluded', 'quarantine') AND e.site_access <> 'site_blocked'
        AND NOT EXISTS (SELECT 1 FROM prospection.prosp_messages m
                        WHERE m.contact_id = c.id AND m.status NOT IN ('rejected', 'cancelled', 'failed'))
      ORDER BY c.created_at, c.id
      LIMIT ${QUEUE_LISTED_MAX}`)
  );
  return rows.map(row => ({
    contactReference: row.contact_reference,
    kind: row.kind,
    jobTitle: row.job_title,
    establishmentReference: row.establishment_reference,
    establishmentName: row.establishment_name,
    jurisdiction: row.jurisdiction,
  }));
}

type MessageContext = {
  id: number;
  contact_id: number;
  reference: string;
  status: string;
  message_language: MessageLanguage;
  subject: string;
  body: string;
  body_sha256: string;
  evidence_ids: Array<number | string> | null;
  legal_footer_version: string;
  corrected_by_validator: boolean;
  country_rule_id: number;
  rejection_reason: string | null;
  failure_code: string | null;
  created_at: unknown;
  created_by: string;
  opened_for_review_at: unknown;
  decided_at: unknown;
  pushed_at: unknown;
  sent_at: unknown;
  establishment_id: number;
  contact_reference: string;
  contact_email: string | null;
  email_status: string;
  contact_status: string;
  job_title: string | null;
  establishment_reference: string;
  establishment_name: string;
  primary_domain: string | null;
  jurisdiction: string;
  rule_version: number;
  rule_current: boolean;
  source_label: string | null;
  source_reference: string | null;
  sender_signature: string | null;
  rights_contact_email: string | null;
};

async function messageContext(
  db: ProspectionDb,
  reference: string
): Promise<MessageContext> {
  const [row] = rowsOf<MessageContext>(
    await db.execute(sql`
      SELECT m.id, m.contact_id, m.reference, m.status, m.message_language, m.subject, m.body, m.body_sha256,
        m.evidence_ids, m.legal_footer_version, m.corrected_by_validator, m.country_rule_id,
        m.rejection_reason, m.failure_code, m.created_at, m.created_by, m.opened_for_review_at,
        m.decided_at, m.pushed_at, m.sent_at, m.establishment_id,
        c.reference AS contact_reference, c.email AS contact_email, c.email_status,
        c.status AS contact_status, c.job_title,
        e.reference AS establishment_reference, e.name AS establishment_name, e.primary_domain,
        e.jurisdiction, r.version AS rule_version,
        (r.id = (SELECT v.id FROM prospection.v_current_country_rules v WHERE v.jurisdiction = e.jurisdiction))
          AS rule_current,
        src.public_label AS source_label, src.reference AS source_reference,
        s.sender_signature, s.rights_contact_email
      FROM prospection.prosp_messages m
      JOIN prospection.prosp_contacts c ON c.id = m.contact_id
      JOIN prospection.prosp_establishments e ON e.id = m.establishment_id
      JOIN prospection.prosp_country_rules r ON r.id = m.country_rule_id
      LEFT JOIN prospection.prosp_sources src ON src.id = c.source_id
      CROSS JOIN prospection.prosp_settings s
      WHERE m.reference = ${reference} AND s.id = 1`)
  );
  if (!row)
    throw new TRPCError({ code: "NOT_FOUND", message: "Message introuvable." });
  return { ...row, id: Number(row.id), contact_id: Number(row.contact_id) };
}

async function checksOf(db: ProspectionDb, message: MessageContext) {
  const evidenceIds = (message.evidence_ids ?? []).map(Number);
  const cited = await factsByIds(db, evidenceIds);
  const result = sendChecks({
    subject: message.subject,
    body: message.body,
    language: message.message_language,
    evidence: cited,
    footer: {
      senderSignature: message.sender_signature,
      rightsContactEmail: message.rights_contact_email,
      sourceLabel: message.source_label,
    },
  });
  // Un fait cité qui n'existe plus compte comme non confirmé.
  if (cited.length < new Set(evidenceIds).size && result.ok)
    return {
      ...result,
      ok: false,
      codes: [...result.codes, "evidence_not_confirmed" as const],
    };
  return result;
}

/**
 * L'aperçu d'un message : le texte enregistré et son empreinte, le texte
 * tel qu'il partira (pied compris), les contrôles et leurs libellés, les
 * faits de l'établissement, la règle pays, le client connu, l'approbation
 * (pour un message approuvé ou parti : validateur, date, empreinte du
 * destinataire, règle — ENF-22). La première ouverture d'un brouillon est
 * notée (opened_for_review_at). Aucune adresse : le destinataire par sa
 * référence, les faits contact_email masqués, comme toute adresse d'une
 * citation. L'empreinte du message qui part (outgoingSha256) revient avec
 * l'approbation.
 */
export async function previewMessage(
  db: ProspectionDb,
  input: { reference: string }
) {
  const message = await messageContext(db, input.reference);
  const checks = await checksOf(db, message);
  const [facts, knownClient, approval] = await Promise.all([
    listFacts(db, { establishmentId: message.establishment_id }),
    isKnownClient(db, {
      email: message.contact_email,
      primaryDomain: message.primary_domain,
    }),
    db
      .select({
        approvedBy: prospMessageApprovals.approvedBy,
        approvedAt: prospMessageApprovals.approvedAt,
        bodySha256: prospMessageApprovals.bodySha256,
        recipientFingerprint: prospMessageApprovals.recipientFingerprint,
        countryRuleId: prospMessageApprovals.countryRuleId,
      })
      .from(prospMessageApprovals)
      .where(eq(prospMessageApprovals.messageId, message.id))
      .limit(1),
  ]);
  if (message.status === "draft" && message.opened_for_review_at === null)
    await db
      .update(prospMessages)
      .set({ openedForReviewAt: new Date() })
      .where(
        and(
          eq(prospMessages.id, message.id),
          isNull(prospMessages.openedForReviewAt)
        )
      );
  const cited = new Set((message.evidence_ids ?? []).map(Number));
  return {
    reference: message.reference,
    status: message.status,
    language: message.message_language,
    subject: message.subject,
    body: message.body,
    bodySha256: message.body_sha256,
    correctedByValidator: message.corrected_by_validator,
    rejectionReason: message.rejection_reason,
    failureCode: message.failure_code,
    createdAt: date(message.created_at),
    decidedAt: date(message.decided_at),
    pushedAt: date(message.pushed_at),
    sentAt: date(message.sent_at),
    recipient: {
      contactReference: message.contact_reference,
      jobTitle: message.job_title,
      verified: message.email_status === "valid",
      label: `Destinataire : ${message.contact_reference} (${message.email_status === "valid" ? "adresse vérifiée" : "adresse non vérifiée"})`,
      contactStatus: message.contact_status,
    },
    establishment: {
      reference: message.establishment_reference,
      name: message.establishment_name,
      jurisdiction: message.jurisdiction,
    },
    countryRule: {
      jurisdiction: message.jurisdiction,
      version: Number(message.rule_version),
      current: message.rule_current === true,
    },
    source: {
      reference: message.source_reference,
      label: message.source_label,
    },
    footerVersion: message.legal_footer_version,
    footerCurrent: message.legal_footer_version === PROSPECTION_FOOTER_VERSION,
    outgoing: checks.outgoing,
    outgoingSha256: checks.outgoing ? outgoingSha256(checks.outgoing) : null,
    checks: checks.codes.map(code => ({
      code,
      label: SEND_CHECK_LABELS[code],
    })),
    knownClient,
    facts: facts.map(fact => ({
      ...maskedFact(fact),
      cited: cited.has(Number(fact.id)),
    })),
    approval: approval[0] ?? null,
  };
}

/** Les faits cités, par leurs références : de cet établissement, et de ce contact s'ils portent sur une personne. */
async function evidenceIdsOf(
  db: ProspectionDb,
  target: { establishmentId: number; contactId: number },
  references: readonly string[]
): Promise<number[]> {
  if (references.length === 0) return [];
  const rows = await db
    .select({ id: prospEvidence.id, contactId: prospEvidence.contactId })
    .from(prospEvidence)
    .where(
      and(
        inArray(prospEvidence.reference, [...new Set(references)]),
        eq(prospEvidence.establishmentId, target.establishmentId)
      )
    );
  if (rows.length !== new Set(references).size)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Un fait cité est introuvable dans cet établissement.",
    });
  if (
    rows.some(
      row =>
        row.contactId !== null && Number(row.contactId) !== target.contactId
    )
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Un fait cité porte sur une autre personne que le destinataire de ce message.",
    });
  return rows.map(row => Number(row.id));
}

/** Rédiger un brouillon pour un contact (règle pays en vigueur, pied de la version courante). */
export async function createDraft(
  db: ProspectionDb,
  input: {
    openId: string;
    contact: string;
    language: MessageLanguage;
    subject: string;
    body: string;
    evidence: string[];
    requestId?: string;
  }
) {
  const [contact] = rowsOf<{
    id: number;
    establishment_id: number;
    status: string;
    retention_until: unknown;
    rule_id: number | null;
  }>(
    await db.execute(sql`
      SELECT c.id, c.establishment_id, c.status, c.retention_until,
        (SELECT r.id FROM prospection.v_current_country_rules r WHERE r.jurisdiction = e.jurisdiction) AS rule_id
      FROM prospection.prosp_contacts c
      JOIN prospection.prosp_establishments e ON e.id = c.establishment_id
      WHERE c.reference = ${input.contact}`)
  );
  if (!contact)
    throw new TRPCError({ code: "NOT_FOUND", message: "Contact introuvable." });
  if (contact.rule_id === null)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Aucune règle en vigueur pour le pays de cet établissement.",
    });
  const evidenceIds = await evidenceIdsOf(
    db,
    {
      establishmentId: Number(contact.establishment_id),
      contactId: Number(contact.id),
    },
    input.evidence
  );
  const reference = prospectionReference("MSG-");
  const retention = date(contact.retention_until);
  try {
    await db.batch([
      db.insert(prospMessages).values({
        reference,
        contactId: Number(contact.id),
        establishmentId: Number(contact.establishment_id),
        messageLanguage: input.language,
        subject: input.subject,
        body: input.body,
        // Recalculée par la base (messages_guard).
        bodySha256: "0".repeat(64),
        countryRuleId: Number(contact.rule_id),
        legalFooterVersion: PROSPECTION_FOOTER_VERSION,
        evidenceIds,
        idempotencyKey:
          input.requestId ?? randomBytes(12).toString("base64url"),
        createdBy: adminActorRef(input.openId),
        retentionUntil:
          retention ?? new Date(Date.now() + 3 * 365 * 86_400_000),
      }),
      adminAuditInsert(db, {
        openId: input.openId,
        action: "message_drafted",
        entityType: "message",
        entityRef: reference,
        ruleVersion: PROSPECTION_FOOTER_VERSION,
        metadata: { language: input.language, facts: evidenceIds.length },
      }),
    ]);
  } catch (error) {
    if (prospectionDatabaseError(error)?.code === "23505")
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Ce contact a déjà un message en cours (ou ce brouillon vient d'être enregistré).",
      });
    throw error;
  }
  const [created] = await db
    .select({ bodySha256: prospMessages.bodySha256 })
    .from(prospMessages)
    .where(eq(prospMessages.reference, reference))
    .limit(1);
  return { reference, bodySha256: created?.bodySha256 ?? null };
}

/** Le texte affiché n'est plus celui de la base : CONFLICT, ou le refus qui convient. */
async function staleOrClosed(
  db: ProspectionDb,
  reference: string,
  expected: string
): Promise<never> {
  const [row] = await db
    .select({
      status: prospMessages.status,
      bodySha256: prospMessages.bodySha256,
    })
    .from(prospMessages)
    .where(eq(prospMessages.reference, reference))
    .limit(1);
  if (!row)
    throw new TRPCError({ code: "NOT_FOUND", message: "Message introuvable." });
  if (row.status !== "draft")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Ce message n'est plus un brouillon.",
    });
  if (row.bodySha256 !== expected)
    throw new TRPCError({ code: "CONFLICT", message: TEXT_CHANGED_MESSAGE });
  throw new TRPCError({
    code: "CONFLICT",
    message: "Le brouillon vient de changer : rechargez-le.",
  });
}

/** Corriger un brouillon : l'empreinte affichée doit être celle de la base ; corrected_by_validator. */
export async function correctDraft(
  db: ProspectionDb,
  input: {
    openId: string;
    reference: string;
    bodySha256: string;
    subject: string;
    body: string;
    evidence?: string[];
  }
) {
  const message = await messageContext(db, input.reference);
  if (message.status !== "draft" || message.body_sha256 !== input.bodySha256)
    return staleOrClosed(db, input.reference, input.bodySha256);
  const evidenceIds =
    input.evidence === undefined
      ? undefined
      : await evidenceIdsOf(
          db,
          {
            establishmentId: message.establishment_id,
            contactId: message.contact_id,
          },
          input.evidence
        );
  const [updated] = await db.batch([
    db
      .update(prospMessages)
      .set({
        subject: input.subject,
        body: input.body,
        correctedByValidator: true,
        ...(evidenceIds === undefined ? {} : { evidenceIds }),
      })
      .where(
        and(
          eq(prospMessages.id, message.id),
          eq(prospMessages.status, "draft"),
          eq(prospMessages.bodySha256, input.bodySha256)
        )
      )
      .returning({ bodySha256: prospMessages.bodySha256 }),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "message_corrected",
      entityType: "message",
      entityRef: input.reference,
      ruleVersion: PROSPECTION_FOOTER_VERSION,
      metadata: { facts: evidenceIds?.length ?? null },
      when: changedByThisBatch("prosp_messages", message.id),
    }),
  ]);
  if (updated.length === 0)
    return staleOrClosed(db, input.reference, input.bodySha256);
  return { reference: input.reference, bodySha256: updated[0]!.bodySha256 };
}

/**
 * Approuver le texte affiché : la base lie le destinataire (empreinte du
 * contact) et revérifie l'empreinte, la règle pays et send_allowed.
 * L'empreinte du message qui part, pied compris, est gardée avec
 * l'approbation ; quand l'aperçu l'a rendue (outgoingSha256), elle doit
 * être encore la même.
 */
export async function approveMessage(
  db: ProspectionDb,
  input: {
    openId: string;
    reference: string;
    bodySha256: string;
    outgoingSha256?: string;
  }
) {
  const message = await messageContext(db, input.reference);
  if (message.status !== "draft" || message.body_sha256 !== input.bodySha256)
    return staleOrClosed(db, input.reference, input.bodySha256);
  if (
    await isKnownClient(db, {
      email: message.contact_email,
      primaryDomain: message.primary_domain,
    })
  )
    throw new TRPCError({ code: "BAD_REQUEST", message: KNOWN_CLIENT_MESSAGE });
  if (message.legal_footer_version !== PROSPECTION_FOOTER_VERSION)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Ce brouillon porte un pied d'une autre version : rédigez-le de nouveau.",
    });
  const checks = await checksOf(db, message);
  if (!checks.ok || !checks.outgoing)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Contrôles du message : ${checks.codes.map(code => SEND_CHECK_LABELS[code]).join(" ; ")}.`,
    });
  const outgoing = outgoingSha256(checks.outgoing);
  if (input.outgoingSha256 !== undefined && input.outgoingSha256 !== outgoing)
    throw new TRPCError({ code: "CONFLICT", message: FOOTER_CHANGED_MESSAGE });
  const evidenceCount = (message.evidence_ids ?? []).length;
  try {
    await db.batch([
      db.insert(prospMessageApprovals).values({
        messageId: message.id,
        approvedBy: adminActorRef(input.openId),
        bodySha256: input.bodySha256,
        countryRuleId: message.country_rule_id,
        checks: {
          send_checks: "ok",
          footer_version: PROSPECTION_FOOTER_VERSION,
          outgoing_sha256: outgoing,
          known_client: false,
          facts: evidenceCount,
          corrected: message.corrected_by_validator,
        },
      }),
      db
        .update(prospMessages)
        .set({ status: "approved" })
        .where(
          and(
            eq(prospMessages.id, message.id),
            eq(prospMessages.status, "draft")
          )
        ),
      adminAuditInsert(db, {
        openId: input.openId,
        action: "message_approved",
        entityType: "message",
        entityRef: input.reference,
        ruleVersion: PROSPECTION_FOOTER_VERSION,
        metadata: {
          country_rule: message.country_rule_id,
          facts: evidenceCount,
          corrected: message.corrected_by_validator,
        },
      }),
    ]);
  } catch (error) {
    const refusal = prospectionDatabaseError(error)?.message;
    if (refusal === "approval_text_changed")
      throw new TRPCError({ code: "CONFLICT", message: TEXT_CHANGED_MESSAGE });
    if (prospectionDatabaseError(error)?.code === "23505")
      throw new TRPCError({
        code: "CONFLICT",
        message: "Ce message vient d'être approuvé.",
      });
    throw error;
  }
  return { ok: true as const, reference: input.reference };
}

/** Rejeter un brouillon, avec un motif codé (REJECTION_REASONS). */
export async function rejectMessage(
  db: ProspectionDb,
  input: { openId: string; reference: string; reason: RejectionReason }
) {
  const [message] = await db
    .select({ id: prospMessages.id, status: prospMessages.status })
    .from(prospMessages)
    .where(eq(prospMessages.reference, input.reference))
    .limit(1);
  if (!message)
    throw new TRPCError({ code: "NOT_FOUND", message: "Message introuvable." });
  if (message.status !== "draft")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Seul un brouillon se rejette.",
    });
  const [updated] = await db.batch([
    db
      .update(prospMessages)
      .set({ status: "rejected", rejectionReason: input.reason })
      .where(
        and(eq(prospMessages.id, message.id), eq(prospMessages.status, "draft"))
      )
      .returning({ id: prospMessages.id }),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "message_rejected",
      entityType: "message",
      entityRef: input.reference,
      metadata: { reason: input.reason },
      when: changedByThisBatch("prosp_messages", message.id),
    }),
  ]);
  if (updated.length === 0)
    throw new TRPCError({
      code: "CONFLICT",
      message: "Ce brouillon vient de changer : rechargez-le.",
    });
  return { ok: true as const };
}
