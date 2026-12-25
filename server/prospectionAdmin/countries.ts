import { TRPCError } from "@trpc/server";
import { asc, desc, eq, sql } from "drizzle-orm";
import { prospCountryRules } from "../../drizzle/prospectionSchema";
import type {
  B2bEmailRegime,
  CountryRuleStatus,
} from "../../shared/prospection/constants";
import { adminActorRef, adminAuditInsert, type ProspectionDb } from "./journal";

/**
 * Les règles pays (design § 5.5.3) : une version par changement, jamais
 * modifiée ni supprimée. Une version active (ouvrir ou rouvrir un pays) est
 * réservée au propriétaire et porte la relecture juridique ; « Fermer le
 * pays » (tout administrateur) passe par close_country, qui annule les
 * messages approuvés et signale ceux déjà en file ou poussés.
 */

const rowsOf = <Row>(result: unknown): Row[] =>
  Array.isArray(result)
    ? (result as Row[])
    : (((result as { rows?: Row[] } | null)?.rows ?? []) as Row[]);

/** Toutes les versions, la plus récente de chaque pays d'abord (elle seule est en vigueur). */
export async function listCountryRules(db: ProspectionDb) {
  const rows = await db
    .select()
    .from(prospCountryRules)
    .orderBy(
      asc(prospCountryRules.jurisdiction),
      desc(prospCountryRules.version)
    );
  const seen = new Set<string>();
  return rows.map(row => {
    const current = !seen.has(row.jurisdiction);
    seen.add(row.jurisdiction);
    return { ...row, current };
  });
}

export const OWNER_ONLY_OPENING_MESSAGE =
  "Ouvrir ou rouvrir un pays (version active) est réservé au propriétaire.";

export async function addCountryRuleVersion(
  db: ProspectionDb,
  input: {
    openId: string;
    isOwner: boolean;
    jurisdiction: string;
    status: CountryRuleStatus;
    b2bEmailRegime: B2bEmailRegime;
    genericEmailAllowed: boolean;
    namesAllowed: boolean;
    legalNote: string;
  }
) {
  if (input.status === "active" && !input.isOwner)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: OWNER_ONLY_OPENING_MESSAGE,
    });
  if (input.status === "active" && input.b2bEmailRegime === "unknown_block")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Un pays ouvert exige un régime d'envoi connu.",
    });
  const [latest] = await db
    .select({ version: prospCountryRules.version })
    .from(prospCountryRules)
    .where(eq(prospCountryRules.jurisdiction, input.jurisdiction))
    .orderBy(desc(prospCountryRules.version))
    .limit(1);
  const version = (latest?.version ?? 0) + 1;
  const reviewer = `admin:${adminActorRef(input.openId)}`;
  const reviewed = input.status === "active";
  await db.batch([
    db.insert(prospCountryRules).values({
      jurisdiction: input.jurisdiction,
      version,
      status: input.status,
      b2bEmailRegime: input.b2bEmailRegime,
      genericEmailAllowed: input.genericEmailAllowed,
      namesAllowed: input.namesAllowed,
      legalNote: input.legalNote.trim(),
      reviewedBy: reviewed ? reviewer : null,
      reviewedAt: reviewed ? new Date() : null,
      createdBy: reviewer,
    }),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "country_rule_added",
      entityType: "country_rule",
      entityRef: input.jurisdiction,
      ruleVersion: `${input.jurisdiction}:v${version}`,
      metadata: {
        version,
        status: input.status,
        regime: input.b2bEmailRegime,
        names_allowed: input.namesAllowed,
        generic_allowed: input.genericEmailAllowed,
      },
    }),
  ]);
  return { version };
}

/** « Fermer le pays » : une version bloquée, journalisée par close_country dans la même instruction. */
export async function closeCountry(
  db: ProspectionDb,
  input: { openId: string; jurisdiction: string; reason: string }
) {
  const [row] = rowsOf<{ id: number }>(
    await db.execute(
      sql`SELECT prospection.close_country(${input.jurisdiction}, ${adminActorRef(input.openId)}, ${input.reason.trim()}) AS id`
    )
  );
  return { id: Number(row?.id) };
}
