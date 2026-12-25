import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  B2B_EMAIL_REGIMES,
  COUNTRY_RULE_STATUSES,
  HANDOFF_REASONS,
  IMPORT_CSV_MAX_BYTES,
  IMPORT_KINDS,
  JURISDICTION_PATTERN,
  SOURCE_KINDS,
  SUPPRESSION_SCOPES,
} from "../../../shared/prospection/constants";
import { isConfiguredAdminOpenId } from "../../_core/env";
import { adminProcedure, router } from "../../_core/trpc";
import { readProspectionAttention } from "../../prospectionAdmin/attention";
import {
  liftProspectionStop,
  listQuarantinedJobs,
  resolveAlert,
  retryJob,
  setProspectionCaps,
  setProspectionSettings,
  stopProspection,
} from "../../prospectionAdmin/control";
import {
  addCountryRuleVersion,
  closeCountry,
  listCountryRules,
} from "../../prospectionAdmin/countries";
import { exportExclusions } from "../../prospectionAdmin/exclusions";
import {
  IMPORT_TOO_LARGE_MESSAGE,
  listImports,
  uploadImport,
} from "../../prospectionAdmin/imports";
import {
  exportJournal,
  prospectionDatabaseError,
  requireProspectionDb,
  withProspection,
} from "../../prospectionAdmin/journal";
import {
  addOpposition,
  OVERRIDE_REASON_MIN_CHARS,
  recentOppositions,
} from "../../prospectionAdmin/oppositions";
import {
  eraseRights,
  exportRights,
  findRights,
  rightsLookupResult,
} from "../../prospectionAdmin/rights";
import {
  handOffContactMessage,
  handOffGdprRequest,
  pendingSiteOppositions,
} from "../../prospectionAdmin/siteOppositions";
import {
  addSource,
  listSources,
  reviewSourceTerms,
} from "../../prospectionAdmin/sources";
import { readProspectionStatus } from "../../prospectionAdmin/status";

/**
 * L'onglet « Prospection » de l'administration (design § 8.1) : toutes les
 * commandes passent par adminProcedure (administrateur, sécurité
 * vérifiée) ; lever l'arrêt, ouvrir un pays et transmettre une adresse
 * connue comme patient (ajout, demande du site, effacement, fichier
 * d'oppositions) sont en plus réservés au propriétaire. Chaque
 * changement part avec sa ligne de journal dans le même lot (ou dans la
 * même instruction, pour les fonctions de la base qui l'écrivent).
 */

const OWNER_ONLY_LIFT_MESSAGE = "Seul le propriétaire lève l'arrêt général.";

const reference = (prefix: string) =>
  z
    .string()
    .trim()
    .regex(new RegExp(`^${prefix}[A-HJ-NP-Z2-9]{12}$`), "Référence invalide.");
const siteReference = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{1,40}$/, "Référence invalide.");
const reasonText = (min: number, max = 500) =>
  z
    .string()
    .trim()
    .min(min, `Motif obligatoire (${min} caractères au moins).`)
    .max(max);
const cents = z.number().int().min(0).max(100_000_000);
/** La confirmation du propriétaire pour une adresse connue comme patient (design § 7.5.3). */
const ownerOverride = z.object({
  confirmed: z.literal(true),
  reason: reasonText(OVERRIDE_REASON_MIN_CHARS),
});
const emailText = z.string().trim().min(3).max(320);

const isOwner = (openId: string) => isConfiguredAdminOpenId(openId);

const controlRouter = router({
  stop: adminProcedure
    .input(z.object({ reason: reasonText(3) }))
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        stopProspection(db, { openId: ctx.user.openId, reason: input.reason })
      )
    ),
  /** Double geste : la case de confirmation, puis le motif ; propriétaire seul. */
  lift: adminProcedure
    .input(z.object({ reason: reasonText(10), confirmed: z.literal(true) }))
    .mutation(({ ctx, input }) => {
      if (!isOwner(ctx.user.openId))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: OWNER_ONLY_LIFT_MESSAGE,
        });
      return withProspection(db =>
        liftProspectionStop(db, {
          openId: ctx.user.openId,
          reason: input.reason,
        })
      );
    }),
  setCaps: adminProcedure
    .input(
      z.object({
        monthlyCapCents: cents,
        dailyCapCents: cents,
        establishmentCapCents: cents,
        softCapPercent: z.number().int().min(50).max(100),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        setProspectionCaps(db, { ...input, openId: ctx.user.openId })
      )
    ),
  setSettings: adminProcedure
    .input(
      z.object({
        infoDeadlineDays: z.number().int().min(1).max(30).optional(),
        day28WritesSuppression: z.boolean().optional(),
        maxPagesPerEstablishment: z.number().int().min(1).max(10).optional(),
        dailyPushCap: z.number().int().min(0).max(200).optional(),
        silenceMarginMinutes: z.number().int().min(30).max(2880).optional(),
        extractionMinFillPercent: z.number().int().min(0).max(100).optional(),
        senderSignature: z.string().trim().max(500).nullable().optional(),
        rightsContactEmail: z.string().trim().max(320).nullable().optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        setProspectionSettings(db, { ...input, openId: ctx.user.openId })
      )
    ),
});

const countriesRouter = router({
  list: adminProcedure.query(() => withProspection(listCountryRules)),
  addVersion: adminProcedure
    .input(
      z.object({
        jurisdiction: z
          .string()
          .trim()
          .regex(new RegExp(JURISDICTION_PATTERN), "Pays invalide."),
        status: z.enum(COUNTRY_RULE_STATUSES),
        b2bEmailRegime: z.enum(B2B_EMAIL_REGIMES),
        genericEmailAllowed: z.boolean(),
        namesAllowed: z.boolean(),
        legalNote: z.string().trim().min(10).max(1000),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        addCountryRuleVersion(db, {
          ...input,
          openId: ctx.user.openId,
          isOwner: isOwner(ctx.user.openId),
        })
      )
    ),
  close: adminProcedure
    .input(
      z.object({
        jurisdiction: z
          .string()
          .trim()
          .regex(new RegExp(JURISDICTION_PATTERN), "Pays invalide."),
        reason: reasonText(10, 1000),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        closeCountry(db, { ...input, openId: ctx.user.openId })
      )
    ),
});

const oppositionsRouter = router({
  add: adminProcedure
    .input(
      z.object({
        value: z.string().trim().min(3).max(320),
        scope: z.enum(SUPPRESSION_SCOPES).optional(),
        reason: z.enum(HANDOFF_REASONS),
        override: ownerOverride.optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        addOpposition(db, {
          ...input,
          openId: ctx.user.openId,
          isOwner: isOwner(ctx.user.openId),
        })
      )
    ),
  /** Une adresse connue comme patient : le propriétaire seul, avec la confirmation (design § 7.5.3). */
  fromGdprRequest: adminProcedure
    .input(
      z.object({
        trackingId: siteReference,
        override: ownerOverride.optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        handOffGdprRequest(db, {
          ...input,
          openId: ctx.user.openId,
          isOwner: isOwner(ctx.user.openId),
        })
      )
    ),
  fromContactMessage: adminProcedure
    .input(
      z.object({
        trackingId: siteReference,
        override: ownerOverride.optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        handOffContactMessage(db, {
          ...input,
          openId: ctx.user.openId,
          isOwner: isOwner(ctx.user.openId),
        })
      )
    ),
  pendingFromSite: adminProcedure.query(() =>
    withProspection(db => pendingSiteOppositions(db))
  ),
  recent: adminProcedure.query(() =>
    withProspection(db => recentOppositions(db))
  ),
});

const rightsRouter = router({
  find: adminProcedure
    .input(z.object({ email: emailText }))
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        findRights(db, { openId: ctx.user.openId, email: input.email })
      )
    ),
  lookupResult: adminProcedure
    .input(z.object({ lookupReference: reference("RGT-") }))
    .query(({ input }) => withProspection(db => rightsLookupResult(db, input))),
  export: adminProcedure
    .input(z.object({ email: emailText, lookupReference: reference("RGT-") }))
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        exportRights(db, { ...input, openId: ctx.user.openId })
      )
    ),
  erase: adminProcedure
    .input(
      z.object({
        email: emailText,
        gdprRequestReference: siteReference.nullable().optional(),
        override: ownerOverride.optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        eraseRights(db, {
          ...input,
          openId: ctx.user.openId,
          isOwner: isOwner(ctx.user.openId),
        })
      )
    ),
});

const sourcesRouter = router({
  list: adminProcedure.query(() => withProspection(listSources)),
  add: adminProcedure
    .input(
      z.object({
        name: z.string().trim().min(2).max(120),
        kind: z.enum(SOURCE_KINDS),
        publicLabel: z.string().trim().min(2).max(200),
        licenseTerms: z.string().trim().min(2).max(2000),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        addSource(db, { ...input, openId: ctx.user.openId })
      )
    ),
  verifyTerms: adminProcedure
    .input(
      z.object({
        reference: reference("SRC-"),
        termsOk: z.boolean(),
        licenseTerms: z.string().trim().min(2).max(2000).optional(),
        publicLabel: z.string().trim().min(2).max(200).optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        reviewSourceTerms(db, { ...input, openId: ctx.user.openId })
      )
    ),
});

const importsRouter = router({
  upload: adminProcedure
    .input(
      z.object({
        kind: z.enum(IMPORT_KINDS),
        sourceReference: reference("SRC-").nullable().optional(),
        // Le compte exact, en octets, est fait par uploadImport.
        csvText: z
          .string()
          .min(1)
          .max(IMPORT_CSV_MAX_BYTES, IMPORT_TOO_LARGE_MESSAGE),
        /** Un fichier d'oppositions portant une adresse connue comme patient : le propriétaire seul. */
        override: ownerOverride.optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        uploadImport(db, {
          ...input,
          openId: ctx.user.openId,
          isOwner: isOwner(ctx.user.openId),
        })
      )
    ),
  list: adminProcedure.query(() => withProspection(db => listImports(db))),
});

export const adminProspectionRouter = router({
  /** L'état de la prospection ; { installed: false } quand le module n'est pas installé. */
  status: adminProcedure.query(async ({ ctx }) => {
    const db = await requireProspectionDb();
    try {
      return await readProspectionStatus(db, {
        isOwner: isOwner(ctx.user.openId),
      });
    } catch (error) {
      if (prospectionDatabaseError(error)?.code === "42P01")
        return { installed: false as const };
      throw error;
    }
  }),
  attention: adminProcedure.query(async () =>
    readProspectionAttention(await requireProspectionDb())
  ),
  control: controlRouter,
  countries: countriesRouter,
  alerts: router({
    resolve: adminProcedure
      .input(z.object({ reference: reference("ALR-") }))
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          resolveAlert(db, { ...input, openId: ctx.user.openId })
        )
      ),
  }),
  jobs: router({
    quarantined: adminProcedure.query(() =>
      withProspection(db => listQuarantinedJobs(db))
    ),
    retry: adminProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(({ input }) => withProspection(db => retryJob(db, input))),
  }),
  oppositions: oppositionsRouter,
  rights: rightsRouter,
  sources: sourcesRouter,
  imports: importsRouter,
  exclusions: router({
    export: adminProcedure.mutation(() =>
      withProspection(db => exportExclusions(db))
    ),
  }),
  journal: router({
    /** Le journal jusqu'à sa tête ; au-delà de 5 000 lignes, par parties (`fromSeq` : le dernier rang déjà exporté). */
    export: adminProcedure
      .input(
        z.object({ fromSeq: z.number().int().min(0).optional() }).optional()
      )
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          exportJournal(db, {
            openId: ctx.user.openId,
            fromSeq: input?.fromSeq,
          })
        )
      ),
  }),
});
