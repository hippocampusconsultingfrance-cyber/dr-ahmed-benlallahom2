import { sql } from "drizzle-orm";
import { isPublicWebmailDomain } from "../../shared/prospection/webmailDomains";
import type { ProspectionDb } from "./journal";

/**
 * Les clients connus (décision 18, design § 7.5) : un employeur qui a
 * déposé une mission sur le site (public.client_briefs) depuis moins de
 * KNOWN_CLIENT_MONTHS ne reçoit aucune séquence de prospection. Le
 * formulaire employeur ne crée aucune exclusion : le refus vient ici, à la
 * rédaction et à l'approbation. Correspondance : la même adresse, ou le
 * même domaine (celui de l'adresse du contact ou celui de l'établissement),
 * sauf une messagerie publique, où seule l'adresse exacte compte.
 */

export const KNOWN_CLIENT_MONTHS = 12;

export const KNOWN_CLIENT_MESSAGE =
  "Établissement déjà client (mission déposée depuis moins d'un an) : aucune séquence de prospection (décision 18).";

const rowsOf = <Row>(result: unknown): Row[] =>
  Array.isArray(result)
    ? (result as Row[])
    : (((result as { rows?: Row[] } | null)?.rows ?? []) as Row[]);

/** Vrai quand le contact (son adresse, son domaine ou celui de son établissement) est un client connu. */
export async function isKnownClient(
  db: ProspectionDb,
  contact: { email: string | null; primaryDomain: string | null }
): Promise<boolean> {
  const email = contact.email?.toLowerCase() ?? null;
  const domains = [
    email ? email.slice(email.lastIndexOf("@") + 1) : null,
    contact.primaryDomain?.toLowerCase() ?? null,
  ].filter(
    (domain): domain is string =>
      domain !== null && domain.length > 0 && !isPublicWebmailDomain(domain)
  );
  if (email === null && domains.length === 0) return false;
  const byDomain =
    domains.length > 0
      ? sql`lower(split_part(b.email, '@', 2)) IN (${sql.join(
          domains.map(domain => sql`${domain}`),
          sql`, `
        )})`
      : sql`FALSE`;
  const [row] = rowsOf<{ known: boolean }>(
    await db.execute(sql`
      SELECT EXISTS (SELECT 1 FROM public.client_briefs b
        WHERE b.created_at >= now() - make_interval(months => ${KNOWN_CLIENT_MONTHS})
          AND (lower(b.email) = ${email ?? ""} OR ${byDomain})) AS known`)
  );
  return row?.known === true;
}
