import { TRPCError } from "@trpc/server";
import { asc, eq } from "drizzle-orm";
import { prospSources } from "../../drizzle/prospectionSchema";
import type { SourceKind } from "../../shared/prospection/constants";
import { isForbiddenSourceName } from "../../shared/prospection/csv";
import { isRefusedFooterText } from "../../shared/prospection/sendChecks";
import {
  adminActorRef,
  adminAuditInsert,
  prospectionReference,
  type ProspectionDb,
} from "./journal";

/**
 * Le registre des sources (EX-M2-01, décision 18) : chaque fichier importé
 * nomme sa source ; une source n'est utilisable qu'une fois ses conditions
 * vérifiées (« conditions vérifiées », terms_ok), et aucune source ne
 * s'appelle comme une banque de CV, de candidats ou LinkedIn (CHECK de la
 * base, vérifié ici pour un refus clair). Le libellé public part dans le
 * pied de chaque message : il passe les contrôles du contenu d'un message
 * (isRefusedFooterText).
 */

export const FORBIDDEN_SOURCE_MESSAGE =
  "Nom de source refusé : aucune source de candidats, de CV ou LinkedIn.";
export const REFUSED_PUBLIC_LABEL_MESSAGE =
  "Libellé public refusé : il part dans le pied de chaque message, en texte brut, sans lien, balise, gabarit, caractère invisible ni terme interdit.";

export async function listSources(db: ProspectionDb) {
  return db.select().from(prospSources).orderBy(asc(prospSources.name));
}

export async function addSource(
  db: ProspectionDb,
  input: {
    openId: string;
    name: string;
    kind: SourceKind;
    publicLabel: string;
    licenseTerms: string;
  }
) {
  const name = input.name.trim();
  if (isForbiddenSourceName(name) || isForbiddenSourceName(input.publicLabel))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: FORBIDDEN_SOURCE_MESSAGE,
    });
  if (isRefusedFooterText(input.publicLabel))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: REFUSED_PUBLIC_LABEL_MESSAGE,
    });
  const reference = prospectionReference("SRC-");
  await db.batch([
    db.insert(prospSources).values({
      reference,
      name,
      kind: input.kind,
      publicLabel: input.publicLabel.trim(),
      licenseTerms: input.licenseTerms.trim(),
      createdBy: `admin:${adminActorRef(input.openId)}`,
    }),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "source_created",
      entityType: "source",
      entityRef: reference,
      metadata: { kind: input.kind },
    }),
  ]);
  return { reference };
}

/** « Conditions vérifiées » (ou retirées) après lecture des conditions de la source. */
export async function reviewSourceTerms(
  db: ProspectionDb,
  input: {
    openId: string;
    reference: string;
    termsOk: boolean;
    licenseTerms?: string;
    publicLabel?: string;
  }
) {
  if (
    input.publicLabel !== undefined &&
    isForbiddenSourceName(input.publicLabel)
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: FORBIDDEN_SOURCE_MESSAGE,
    });
  if (input.publicLabel !== undefined && isRefusedFooterText(input.publicLabel))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: REFUSED_PUBLIC_LABEL_MESSAGE,
    });
  const [source] = await db
    .select({ id: prospSources.id })
    .from(prospSources)
    .where(eq(prospSources.reference, input.reference))
    .limit(1);
  if (!source)
    throw new TRPCError({ code: "NOT_FOUND", message: "Source introuvable." });
  await db.batch([
    db
      .update(prospSources)
      .set({
        termsOk: input.termsOk,
        termsReviewedBy: `admin:${adminActorRef(input.openId)}`,
        termsReviewedAt: new Date(),
        ...(input.licenseTerms !== undefined
          ? { licenseTerms: input.licenseTerms.trim() }
          : {}),
        ...(input.publicLabel !== undefined
          ? { publicLabel: input.publicLabel.trim() }
          : {}),
      })
      .where(eq(prospSources.id, source.id)),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "source_terms_reviewed",
      entityType: "source",
      entityRef: input.reference,
      metadata: { terms_ok: input.termsOk },
    }),
  ]);
  return { ok: true as const };
}
