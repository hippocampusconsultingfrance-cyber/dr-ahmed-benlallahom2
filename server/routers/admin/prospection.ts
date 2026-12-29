import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  B2B_EMAIL_REGIMES,
  COUNTRY_RULE_STATUSES,
  EVIDENCE_EXCERPT_MAX_CHARS,
  EVIDENCE_FIELDS,
  HANDOFF_REASONS,
  IMPORT_CSV_MAX_BYTES,
  IMPORT_KINDS,
  JURISDICTION_PATTERN,
  MESSAGE_BODY_MAX_CHARS,
  MESSAGE_LANGUAGES,
  MESSAGE_SUBJECT_MAX_CHARS,
  REJECTION_REASONS,
  SOURCE_KINDS,
  SUPPRESSION_SCOPES,
} from "../../../shared/prospection/constants";
import { GAP_KEY_MAX_LENGTH } from "../../../shared/prospection/reconciliation";
import { SEQUENCER_CAMPAIGN_REF_PATTERN } from "../../../shared/prospection/sequencerSettings";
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
import {
  excludeContact,
  exportExclusions,
} from "../../prospectionAdmin/exclusions";
import {
  addFact,
  decideFact,
  listFactsToVerify,
} from "../../prospectionAdmin/facts";
import {
  cancelImport,
  IMPORT_TOO_LARGE_MESSAGE,
  importsOverview,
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
  approveMessage,
  correctDraft,
  createDraft,
  listDraftCandidates,
  listQueue,
  previewMessage,
  rejectMessage,
} from "../../prospectionAdmin/queue";
import {
  ACK_REASON_MIN_CHARS,
  acknowledgeGaps,
  listReconciliationRuns,
  requestReconciliation,
} from "../../prospectionAdmin/reconciliation";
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
const sha256 = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "Empreinte du texte invalide.");
const subjectText = z
  .string()
  .trim()
  .min(1, "Objet obligatoire.")
  .max(MESSAGE_SUBJECT_MAX_CHARS);
const bodyText = z
  .string()
  .max(MESSAGE_BODY_MAX_CHARS)
  .transform(value => value.trimEnd())
  .refine(value => value.trim().length > 0, "Texte obligatoire.");
const campaignRef = z
  .string()
  .trim()
  .regex(
    new RegExp(SEQUENCER_CAMPAIGN_REF_PATTERN),
    "Référence de campagne invalide."
  )
  .nullable();
const clockTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Heure invalide.");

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
        sequencerCampaigns: z
          .object({ fr: campaignRef, en: campaignRef })
          .optional(),
        sequencerSendWindow: z
          .object({
            days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
            start: clockTime,
            end: clockTime,
          })
          .refine(
            window => window.start < window.end,
            "Fenêtre d'envoi invalide."
          )
          .optional(),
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
  /** Sans recherche RGT-… (null) : seulement quand le robot n'a jamais fonctionné sur cette base. */
  export: adminProcedure
    .input(
      z.object({
        email: emailText,
        lookupReference: reference("RGT-").nullable(),
      })
    )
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
  /** Les derniers fichiers, et l'état du robot (un fichier de données n'est déposé que s'il est en service). */
  list: adminProcedure.query(() => withProspection(importsOverview)),
  /** « Annuler le dépôt » d'un fichier encore « déposé » : texte effacé, journal import_refused. */
  cancel: adminProcedure
    .input(z.object({ reference: reference("IMP-") }))
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        cancelImport(db, { ...input, openId: ctx.user.openId })
      )
    ),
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
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          retryJob(db, { ...input, openId: ctx.user.openId })
        )
      ),
  }),
  queue: router({
    /** Les brouillons à relire et les messages approuvés ou en route (50 de chaque au plus). */
    list: adminProcedure.query(() => withProspection(listQueue)),
    /** Les contacts à qui un premier message peut être rédigé. */
    candidates: adminProcedure.query(() =>
      withProspection(listDraftCandidates)
    ),
    preview: adminProcedure
      .input(z.object({ reference: reference("MSG-") }))
      .query(({ input }) => withProspection(db => previewMessage(db, input))),
  }),
  facts: router({
    /** Les faits relevés par le robot qui attendent le validateur, avec leur preuve (100 au plus). */
    toVerify: adminProcedure.query(() => withProspection(listFactsToVerify)),
    add: adminProcedure
      .input(
        z.object({
          establishment: reference("ETAB-"),
          contact: reference("CTC-").nullable().optional(),
          field: z.enum(EVIDENCE_FIELDS),
          value: z.string().trim().min(1).max(500),
          excerpt: z.string().trim().min(1).max(EVIDENCE_EXCERPT_MAX_CHARS),
          source: reference("SRC-"),
        })
      )
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          addFact(db, { ...input, openId: ctx.user.openId })
        )
      ),
    confirm: adminProcedure
      .input(z.object({ reference: reference("EVD-") }))
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          decideFact(db, {
            ...input,
            decision: "confirm",
            openId: ctx.user.openId,
          })
        )
      ),
    reject: adminProcedure
      .input(z.object({ reference: reference("EVD-") }))
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          decideFact(db, {
            ...input,
            decision: "reject",
            openId: ctx.user.openId,
          })
        )
      ),
  }),
  drafts: router({
    create: adminProcedure
      .input(
        z.object({
          contact: reference("CTC-"),
          language: z.enum(MESSAGE_LANGUAGES),
          subject: subjectText,
          body: bodyText,
          evidence: z.array(reference("EVD-")).max(20).default([]),
          requestId: z
            .string()
            .regex(/^[A-Za-z0-9_-]{8,24}$/)
            .optional(),
        })
      )
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          createDraft(db, { ...input, openId: ctx.user.openId })
        )
      ),
    /** Corriger le texte affiché (son empreinte revient avec la correction). */
    correct: adminProcedure
      .input(
        z.object({
          reference: reference("MSG-"),
          bodySha256: sha256,
          subject: subjectText,
          body: bodyText,
          evidence: z.array(reference("EVD-")).max(20).optional(),
        })
      )
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          correctDraft(db, { ...input, openId: ctx.user.openId })
        )
      ),
  }),
  /** Approuver le texte affiché (et le pied affiché) : la base lie le destinataire et revérifie tout. */
  approve: adminProcedure
    .input(
      z.object({
        reference: reference("MSG-"),
        bodySha256: sha256,
        outgoingSha256: sha256.optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        approveMessage(db, { ...input, openId: ctx.user.openId })
      )
    ),
  reject: adminProcedure
    .input(
      z.object({
        reference: reference("MSG-"),
        reason: z.enum(REJECTION_REASONS, {
          message: "Motif de rejet obligatoire.",
        }),
      })
    )
    .mutation(({ ctx, input }) =>
      withProspection(db =>
        rejectMessage(db, { ...input, openId: ctx.user.openId })
      )
    ),
  contacts: router({
    /** « Exclure ce contact » : son adresse part scellée vers le robot ; ses brouillons sont annulés. */
    exclude: adminProcedure
      .input(
        z.object({
          contact: reference("CTC-"),
          reason: z.enum(HANDOFF_REASONS).default("manual"),
        })
      )
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          excludeContact(db, { ...input, openId: ctx.user.openId })
        )
      ),
  }),
  reconciliation: router({
    list: adminProcedure.query(() => withProspection(listReconciliationRuns)),
    /** Acquitter des écarts historiques : propriétaire seul, motif de 20 caractères au moins. */
    acknowledge: adminProcedure
      .input(
        z.object({
          runReference: reference("REC-"),
          gapKeys: z
            .array(z.string().min(1).max(GAP_KEY_MAX_LENGTH))
            .min(1)
            .max(200),
          reason: reasonText(ACK_REASON_MIN_CHARS),
        })
      )
      .mutation(({ ctx, input }) =>
        withProspection(db =>
          acknowledgeGaps(db, {
            ...input,
            openId: ctx.user.openId,
            isOwner: isOwner(ctx.user.openId),
          })
        )
      ),
    /** Un nouveau passage au tick suivant du robot. */
    rerun: adminProcedure.mutation(({ ctx }) =>
      withProspection(db =>
        requestReconciliation(db, { openId: ctx.user.openId })
      )
    ),
  }),
  oppositions: oppositionsRouter,
  rights: rightsRouter,
  sources: sourcesRouter,
  imports: importsRouter,
  exclusions: router({
    export: adminProcedure.mutation(({ ctx }) =>
      withProspection(db => exportExclusions(db, { openId: ctx.user.openId }))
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
