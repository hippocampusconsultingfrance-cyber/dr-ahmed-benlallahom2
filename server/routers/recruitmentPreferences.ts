import { publicProcedure, router } from "../_core/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { getDb } from "../db";
import { cvApplications, recruitmentAuditLogs } from "../../drizzle/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { DEFAULT_PUBLIC_ORIGIN } from "./publicOrigin";
import { withEmailLanguage, type EmailLanguage } from "../emailLanguage";

/** The candidate's unsubscribe token (cv_applications.marketing_unsubscribe_token), as its link carries it. */
export const recruitmentUnsubscribeToken = z.string().trim().min(24).max(80);

/**
 * Where a recruitment campaign's List-Unsubscribe header points (RGPD-19): an
 * API address, as a mail client posts to it (RFC 8058) and only /api reaches
 * the server on Vercel (server/routes/recruitmentUnsubscribe.ts).
 */
export const RECRUITMENT_ONE_CLICK_UNSUBSCRIBE_PATH =
  "/api/recruitment/unsubscribe";

/**
 * The two unsubscribe addresses of a campaign email, with the same token:
 * the page of the link in the email, which asks for a confirmation, and the
 * one-click address of its List-Unsubscribe header. Both in the language of
 * the campaign (?lang=en, PUB-4): the page opens in English from an English
 * email, and so does the one-click address opened in a browser, which leads
 * to it.
 */
export function recruitmentUnsubscribeLinks(
  token: string,
  language: EmailLanguage
) {
  const query = `?token=${encodeURIComponent(token)}`;
  return {
    unsubscribeUrl: withEmailLanguage(
      `${DEFAULT_PUBLIC_ORIGIN}/recruitment/unsubscribe${query}`,
      language
    ),
    oneClickUnsubscribeUrl: withEmailLanguage(
      `${DEFAULT_PUBLIC_ORIGIN}${RECRUITMENT_ONE_CLICK_UNSUBSCRIBE_PATH}${query}`,
      language
    ),
  };
}

/**
 * Withdraws the marketing consent of the candidate whose unsubscribe token
 * this is, from the page of the link or in one click from the mail client
 * (`source`), without signing in; null when no candidate has it. The
 * withdrawal reaches every application of the address (REC-2), the email
 * compared in lower case as PostgreSQL lowers it: a candidate who applied
 * twice, for VVIP and the standard pathway or for other countries, is
 * unsubscribed from both, whichever link was used, an application sent since
 * an earlier unsubscription with the consent box ticked again included.
 * Audited each time on the application of the token, an unsubscription
 * already recorded included, and on each other application it reached.
 */
export async function unsubscribeFromRecruitmentMarketing(
  token: string,
  source: "recruitment_preferences" | "list_unsubscribe_one_click"
) {
  const db = await getDb();
  if (!db) throw new Error("Database connection failed");
  const [candidate] = await db
    .select({ id: cvApplications.id, email: cvApplications.email })
    .from(cvApplications)
    .where(eq(cvApplications.marketingUnsubscribeToken, token))
    .limit(1);
  if (!candidate) return null;
  const unsubscribed = await db
    .update(cvApplications)
    .set({
      marketingConsent: 0,
      marketingUnsubscribedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        sql`lower(${cvApplications.email}) = lower(${candidate.email})`,
        isNull(cvApplications.marketingUnsubscribedAt)
      )
    )
    .returning({ id: cvApplications.id });
  const alreadyUnsubscribed = unsubscribed.length === 0;
  await db.insert(recruitmentAuditLogs).values([
    {
      applicationId: candidate.id,
      adminOpenId: "public:unsubscribe",
      action: "unsubscribe" as const,
      metadata: JSON.stringify({ source, alreadyUnsubscribed }),
    },
    ...unsubscribed
      .filter(application => application.id !== candidate.id)
      .map(application => ({
        applicationId: application.id,
        adminOpenId: "public:unsubscribe",
        action: "unsubscribe" as const,
        metadata: JSON.stringify({
          source,
          alreadyUnsubscribed: false,
          sameAddressAs: candidate.id,
        }),
      })),
  ]);
  return { alreadyUnsubscribed };
}

export const recruitmentPreferencesRouter = router({
  unsubscribe: publicProcedure
    .input(z.object({ token: recruitmentUnsubscribeToken }))
    .mutation(async ({ input }) => {
      const result = await unsubscribeFromRecruitmentMarketing(
        input.token,
        "recruitment_preferences"
      );
      if (!result)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Lien de désinscription invalide ou expiré.",
        });
      return { success: true, alreadyUnsubscribed: result.alreadyUnsubscribed };
    }),
});
