import { adminProcedure, PublicErrorReason, router } from "../../_core/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { getDb } from "../../db";
import {
  cvApplications,
  clientBriefs,
  clientBriefCandidates,
  type InsertClientBrief,
} from "../../../drizzle/schema";
import { eq, and, sql, desc, inArray } from "drizzle-orm";
import { secureReference } from "../../_core/secureReference";
import {
  recordWithRecruitmentAudit,
  recruitmentAuditInsert,
} from "../../recruitmentAudit";
import { isEmailAddress } from "../../../shared/publicFormFields";
import {
  emailText,
  multiLineText,
  publicEmailText,
  singleLineText,
  TEXT_INPUT_INVALID_EMAIL,
  TEXT_INPUT_REFUSAL_MESSAGES,
  TEXT_INPUT_TOO_LONG,
} from "../../../shared/textInput";
import { computeBriefCandidateMatch } from "../../clientBriefMatching";
import { postgresErrorCode } from "../../languageColumns";
import { parseAdminDate, getParisParts, pad, parisDateKey } from "../parisTime";
import {
  missionRefusal,
  verifiedRecruitmentScore,
  openShortlist,
  certificationFactsByApplication,
  languageFactsByApplication,
} from "./recruitmentShared";

/**
 * Bound of a mission's ranking (ADM-04): the compatibility of every open
 * application is computed before sorting and paging, in three queries (the
 * applications, their certifications, their languages). Beyond this many open
 * applications, only the most recent ones are ranked, with the candidates
 * already associated with the mission, and the screen says so.
 * About 2 KB a row, a few MB per request at most.
 */
export const MISSION_MATCHING_MAX_CANDIDATES = 2_000;

/** A field of a mission the admin may leave empty: stored as NULL (D1). */
const emptyAsNull = (text: string | null) => text || null;
const requiredLine = (max: number) =>
  singleLineText(z.string().min(1).max(max, TEXT_INPUT_TOO_LONG));
const optionalLine = (max: number) =>
  singleLineText(z.string().max(max, TEXT_INPUT_TOO_LONG))
    .nullable()
    .transform(emptyAsNull);
const optionalText = (max: number) =>
  multiLineText(z.string().max(max, TEXT_INPUT_TOO_LONG))
    .nullable()
    .transform(emptyAsNull);

/**
 * A mission's fields as the admin enters or edits them (D1, D2): cleaned and
 * refused like the public employer form's (INTL-05), the address by the rule
 * of the public forms, within the lengths of their columns. The four criteria
 * of the matching no public form asks for (languages, experience,
 * availability, job description) are written here only. Experience within the
 * bounds of the candidate's (0 to 70 years); 0, which the matching reads as
 * no requirement, is stored as NULL, as an empty field.
 */
const missionFields = {
  organizationName: requiredLine(180),
  contactName: requiredLine(120),
  email: publicEmailText(),
  phone: optionalLine(50),
  targetEnvironment: requiredLine(120),
  specialtyNeeded: requiredLine(160),
  country: requiredLine(100),
  requiredCertifications: optionalText(1000),
  // Free text, comma-separated, as the matching reads it.
  requiredLanguages: optionalLine(1000),
  minimumYearsExperience: z
    .number()
    .int()
    .min(0)
    .max(70)
    .nullable()
    .transform(years => years || null),
  availabilityNeeded: optionalLine(100),
  jobDescription: optionalText(10_000),
  timeline: optionalLine(100),
  notes: optionalText(3000),
};
const missionFieldsSchema = z.object(missionFields);
const MISSION_FIELDS = Object.keys(missionFields) as Array<
  keyof typeof missionFields
>;

/**
 * A mission's fields as the edit form read them when it opened, as the list
 * gave them (an empty field read as ""): compared, never written, so neither
 * cleaned nor refused, within the length of the longest column written here.
 */
const missionFieldRead = z.string().max(10_000).nullable();
const missionFieldsRead = z.object({
  ...(Object.fromEntries(
    MISSION_FIELDS.map(field => [field, missionFieldRead])
  ) as Record<keyof typeof missionFields, typeof missionFieldRead>),
  minimumYearsExperience: z.number().int().nullable(),
});

/** A value as the comparison of an edit reads it: empty and NULL alike (the public form stores its empty fields as ""). */
const comparedMissionValue = (value: string | number | null) =>
  value === "" ? null : value;

/**
 * The contact of a mission, the fields an erasure request anonymises (D5):
 * checked together. A phone or a note empty when the form opened is still
 * empty once anonymised, so only the others say the contact was erased.
 */
const MISSION_CONTACT_FIELDS: ReadonlyArray<(typeof MISSION_FIELDS)[number]> = [
  "contactName",
  "email",
  "phone",
  "notes",
];

// Employer mission briefs and their human-reviewed candidate associations.
export const adminClientBriefsRouter = router({
  list: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) return [];
    return db.select().from(clientBriefs).orderBy(desc(clientBriefs.createdAt));
  }),
  // A mission the admin enters, a partner's for instance (D2): with its audit
  // line, both or neither (DATA-01), which names its reference and none of
  // its values. Neither the contact's acknowledgement nor the owner's
  // notification of the public form.
  create: adminProcedure
    .input(missionFieldsSchema)
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      const briefId = secureReference("BRIEF", 12);
      await recordWithRecruitmentAudit(
        db,
        db.insert(clientBriefs).values({ ...input, briefId, status: "new" }),
        [
          {
            applicationId: null,
            adminOpenId: ctx.user.openId,
            action: "status_update",
            metadata: { event: "mission_created", briefReference: briefId },
          },
        ]
      );
      const [created] = await db
        .select({ id: clientBriefs.id })
        .from(clientBriefs)
        .where(eq(clientBriefs.briefId, briefId))
        .limit(1);
      return { id: created?.id ?? null, briefId };
    }),
  // A mission's fields edited by the admin (D1, D2), the only writer of its
  // four matching criteria once created. The form sends only the fields the
  // admin changed, with `expected`, the mission as it read it when it opened;
  // of those, only the ones that differ from the row are written, with an
  // audit line that names them, never their values (the contact's name,
  // address and phone, the free text: personal data, in a table no retention
  // purge reaches). A field to write that changed since the form read it (a
  // contact field: any of the contact's four), a contact anonymised after an
  // erasure request (D5) or another admin's edit, refuses the whole edit
  // with the reason mission_changed: a form opened before never writes back
  // an erased contact, nor a phone or a note onto it, nor reverts another
  // edit. Its reference, status and dates are never touched. Nothing
  // changed, nothing is written.
  update: adminProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        ...missionFieldsSchema.partial().shape,
        // Left empty only when it already is, a contact anonymised after an
        // erasure request (D5): an address is never emptied here.
        email: emailText(
          z
            .string()
            .refine(
              email => email === "" || isEmailAddress(email),
              TEXT_INPUT_INVALID_EMAIL
            )
        ).optional(),
        expected: missionFieldsRead,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      const [brief] = await db
        .select()
        .from(clientBriefs)
        .where(eq(clientBriefs.id, input.id))
        .limit(1);
      if (!brief)
        throw missionRefusal(
          "NOT_FOUND",
          "mission_not_found",
          "Cette mission n’existe plus : elle a été supprimée entre-temps."
        );
      if (input.email === "" && brief.email)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: TEXT_INPUT_REFUSAL_MESSAGES[TEXT_INPUT_INVALID_EMAIL],
          cause: new PublicErrorReason(TEXT_INPUT_INVALID_EMAIL),
        });
      const changedFields = MISSION_FIELDS.filter(
        field =>
          input[field] !== undefined &&
          comparedMissionValue(brief[field]) !==
            comparedMissionValue(input[field])
      );
      // A contact field to write: the whole contact must be as the form read
      // it, never a phone or a note written onto a contact anonymised since,
      // which no GDPR search could find again, its address being empty.
      const checkedFields = changedFields.some(field =>
        MISSION_CONTACT_FIELDS.includes(field)
      )
        ? [...new Set([...changedFields, ...MISSION_CONTACT_FIELDS])]
        : changedFields;
      if (
        checkedFields.some(
          field =>
            comparedMissionValue(brief[field]) !==
            comparedMissionValue(input.expected[field])
        )
      )
        throw missionRefusal(
          "CONFLICT",
          "mission_changed",
          "Cette mission a été modifiée entre-temps, par exemple anonymisée après une demande d’effacement : rien n’a été enregistré. Rouvrez-la pour voir son état actuel, puis refaites vos modifications."
        );
      // A contact anonymised (D5) gets a name, a phone or a note back only
      // with an address: without one, no GDPR search could find them again.
      if (
        changedFields.some(
          field =>
            field === "contactName" || field === "phone" || field === "notes"
        ) &&
        !(input.email ?? brief.email)
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: TEXT_INPUT_REFUSAL_MESSAGES[TEXT_INPUT_INVALID_EMAIL],
          cause: new PublicErrorReason(TEXT_INPUT_INVALID_EMAIL),
        });
      if (!changedFields.length) return { success: true, changed: false };
      const changes: Partial<InsertClientBrief> = Object.fromEntries(
        changedFields.map(field => [field, input[field]])
      );
      await recordWithRecruitmentAudit(
        db,
        db
          .update(clientBriefs)
          .set(changes)
          .where(eq(clientBriefs.id, brief.id)),
        [
          {
            applicationId: null,
            adminOpenId: ctx.user.openId,
            action: "status_update",
            metadata: {
              event: "mission_updated",
              briefId: brief.id,
              changedFields,
            },
          },
        ]
      );
      return { success: true, changed: true };
    }),
  updateStatus: adminProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        status: z.enum([
          "new",
          "reviewing",
          "shortlist_sent",
          "contract_signed",
          "closed",
        ]),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      const [brief] = await db
        .select({
          id: clientBriefs.id,
          status: clientBriefs.status,
          acknowledgedAt: clientBriefs.acknowledgedAt,
          shortlistSentAt: clientBriefs.shortlistSentAt,
        })
        .from(clientBriefs)
        .where(eq(clientBriefs.id, input.id))
        .limit(1);
      if (!brief)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Brief introuvable",
        });
      const now = new Date();
      // With its audit line, from the former status to the new one, both or
      // neither (DATA-01, D2).
      await recordWithRecruitmentAudit(
        db,
        db
          .update(clientBriefs)
          .set({
            status: input.status,
            // First qualification = acknowledgement; first shortlist sent is dated.
            ...(input.status !== "new" && !brief.acknowledgedAt
              ? { acknowledgedAt: now }
              : {}),
            ...(input.status === "shortlist_sent" && !brief.shortlistSentAt
              ? { shortlistSentAt: now }
              : {}),
          })
          .where(eq(clientBriefs.id, input.id)),
        [
          {
            applicationId: null,
            adminOpenId: ctx.user.openId,
            action: "status_update",
            metadata: {
              event: "mission_status",
              briefId: brief.id,
              from: brief.status,
              to: input.status,
            },
          },
        ]
      );
      return { success: true };
    }),
  candidates: adminProcedure
    .input(
      z.object({
        briefId: z.number().int().positive(),
        page: z.number().int().min(0).max(10_000).default(0),
        limit: z.number().int().min(10).max(50).default(25),
        // ADM-04 filters, applied after ranking and before paging.
        minimumMatch: z.number().int().min(0).max(100).optional(),
        shortlist: z
          .enum(["all", "shortlisted", "not_shortlisted"])
          .default("all"),
      })
    )
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db)
        return {
          brief: null,
          candidates: [],
          shortlistedCount: 0,
          consentedCount: 0,
          ranking: { eligible: 0, ranked: 0 },
          pagination: {
            page: input.page,
            limit: input.limit,
            total: 0,
            totalPages: 0,
          },
        };
      const [brief] = await db
        .select()
        .from(clientBriefs)
        .where(eq(clientBriefs.id, input.briefId))
        .limit(1);
      if (!brief)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Brief employeur introuvable",
        });
      const candidateConditions = [
        sql`${cvApplications.status} NOT IN ('rejected', 'archived')`,
      ];
      const [countResult] = await db
        .select({ total: sql<number>`COUNT(*)` })
        .from(cvApplications)
        .where(and(...candidateConditions));
      // Every open application is ranked, not one page of the AI score order (ADM-04).
      const candidateColumns = {
        id: cvApplications.id,
        trackingId: cvApplications.trackingId,
        firstName: cvApplications.firstName,
        lastName: cvApplications.lastName,
        specialty: cvApplications.specialty,
        targetCountries: cvApplications.targetCountries,
        certifications: cvApplications.certifications,
        languages: cvApplications.languages,
        yearsExperience: cvApplications.yearsExperience,
        availability: cvApplications.availability,
        mobility: cvApplications.mobility,
        aiScore: verifiedRecruitmentScore,
        status: cvApplications.status,
        // The earliest date the candidate's agreement can bear (RGPD-03).
        createdAt: cvApplications.createdAt,
      };
      const [recentApplications, associations] = await Promise.all([
        db
          .select(candidateColumns)
          .from(cvApplications)
          .where(and(...candidateConditions))
          .orderBy(desc(cvApplications.createdAt), desc(cvApplications.id))
          .limit(MISSION_MATCHING_MAX_CANDIDATES),
        db
          .select()
          .from(clientBriefCandidates)
          .where(eq(clientBriefCandidates.briefId, brief.id)),
      ]);
      // Beyond the bound, the mission's own candidates are ranked too, however
      // old: a shortlisted one stays on screen, to note their agreement or
      // remove them from the shortlist.
      const recentIds = new Set(
        recentApplications.map(application => application.id)
      );
      const associatedOutsideBound =
        recentApplications.length < MISSION_MATCHING_MAX_CANDIDATES
          ? []
          : associations
              .map(association => association.applicationId)
              .filter(id => !recentIds.has(id));
      const applications = associatedOutsideBound.length
        ? [
            ...recentApplications,
            ...(await db
              .select(candidateColumns)
              .from(cvApplications)
              .where(
                and(
                  ...candidateConditions,
                  inArray(cvApplications.id, associatedOutsideBound)
                )
              )),
          ]
        : recentApplications;
      const [certificationsByApplication, languagesByApplication] =
        await Promise.all([
          certificationFactsByApplication(db, applications),
          languageFactsByApplication(db, applications),
        ]);
      const associationByApplication = new Map(
        associations.map(association => [
          association.applicationId,
          association,
        ])
      );
      const ranked = applications
        .map(application => ({
          ...application,
          match: computeBriefCandidateMatch(brief, {
            ...application,
            certificationFacts:
              certificationsByApplication.get(application.id) ?? [],
            languageFacts: languagesByApplication.get(application.id) ?? [],
          }),
          association: associationByApplication.get(application.id) ?? null,
        }))
        // Best compatibility first, then the verified AI score with the
        // dossiers without one after every scored one, then the newest.
        .sort(
          (left, right) =>
            right.match.score - left.match.score ||
            Number(left.aiScore === null) - Number(right.aiScore === null) ||
            (right.aiScore ?? 0) - (left.aiScore ?? 0) ||
            right.id - left.id
        )
        .filter(candidate => candidate.match.score >= (input.minimumMatch ?? 0))
        .filter(
          candidate =>
            input.shortlist === "all" ||
            (candidate.association?.status === "shortlisted") ===
              (input.shortlist === "shortlisted")
        );
      const total = ranked.length;
      const totalPages = Math.ceil(total / input.limit);
      // A candidate leaving the filtered list (removed from the shortlist, a
      // confirmation withdrawn) can empty the page asked for: the last page
      // is returned instead, and pagination.page says which.
      const page = Math.min(input.page, Math.max(0, totalPages - 1));
      const candidates = ranked.slice(
        page * input.limit,
        (page + 1) * input.limit
      );
      // What the shortlist export would carry, across every page (REC-01):
      // only the candidates who agreed to be presented (RGPD-03).
      const shortlist = await openShortlist(db, brief.id);
      return {
        brief,
        candidates,
        shortlistedCount: shortlist.length,
        consentedCount: shortlist.filter(
          candidate => candidate.candidateConsentAt
        ).length,
        ranking: {
          eligible: Number(countResult?.total || 0),
          ranked: applications.length,
        },
        pagination: { page, limit: input.limit, total, totalPages },
      };
    }),
  associateCandidate: adminProcedure
    .input(
      z.object({
        briefId: z.number().int().positive(),
        applicationId: z.number().int().positive(),
        matchScore: z.number().int().min(0).max(100).optional(),
        status: z
          .enum(["suggested", "reviewing", "shortlisted", "declined"])
          .default("suggested"),
        notes: z.string().trim().max(5_000).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      // Never an association to a mission or an application that does not
      // exist (DATA-01): the table has no foreign key to refuse it.
      const [[brief], [application]] = await Promise.all([
        db
          .select({ id: clientBriefs.id })
          .from(clientBriefs)
          .where(eq(clientBriefs.id, input.briefId))
          .limit(1),
        db
          .select({ id: cvApplications.id })
          .from(cvApplications)
          .where(eq(cvApplications.id, input.applicationId))
          .limit(1),
      ]);
      if (!brief)
        throw missionRefusal(
          "NOT_FOUND",
          "association_brief_not_found",
          "Cette mission n’existe plus."
        );
      if (!application)
        throw missionRefusal(
          "NOT_FOUND",
          "association_application_not_found",
          "Cette candidature n’existe plus : elle a peut-être été effacée."
        );
      // One row per mission and candidate, even for simultaneous calls: an
      // upsert on the unique index of drizzle/pg/0004. A score or note left
      // out keeps the stored one.
      const association = {
        briefId: input.briefId,
        applicationId: input.applicationId,
        matchScore: input.matchScore ?? null,
        status: input.status,
        notes: input.notes ?? null,
      };
      const changes = {
        status: input.status,
        updatedAt: new Date(),
        ...(input.matchScore !== undefined
          ? { matchScore: input.matchScore }
          : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      };
      try {
        await db
          .insert(clientBriefCandidates)
          .values(association)
          .onConflictDoUpdate({
            target: [
              clientBriefCandidates.briefId,
              clientBriefCandidates.applicationId,
            ],
            set: changes,
          });
      } catch (error) {
        // Until 0004 is applied there is no index for the upsert (42P10):
        // the former read-then-write keeps the shortlist working meanwhile,
        // on the copy updated last, the one 0004 keeps.
        if (postgresErrorCode(error) !== "42P10") throw error;
        console.warn(
          "[Database] client_brief_candidates_pair_unique missing: apply drizzle/pg/0004_integrity_constraints.sql"
        );
        const [existing] = await db
          .select({ id: clientBriefCandidates.id })
          .from(clientBriefCandidates)
          .where(
            and(
              eq(clientBriefCandidates.briefId, input.briefId),
              eq(clientBriefCandidates.applicationId, input.applicationId)
            )
          )
          .orderBy(
            desc(clientBriefCandidates.updatedAt),
            clientBriefCandidates.id
          )
          .limit(1);
        if (existing)
          await db
            .update(clientBriefCandidates)
            .set(changes)
            .where(eq(clientBriefCandidates.id, existing.id));
        else await db.insert(clientBriefCandidates).values(association);
      }
      return { success: true };
    }),
  // Date the candidate agreed to be presented for this mission (RGPD-03),
  // by email or phone; null withdraws it. The shortlist export carries
  // only the candidates who have one.
  setCandidateConsent: adminProcedure
    .input(
      z.object({
        briefId: z.number().int().positive(),
        applicationId: z.number().int().positive(),
        consentDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .nullable(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      const consentAt =
        input.consentDate === null ? null : parseAdminDate(input.consentDate);
      if (input.consentDate !== null && !consentAt)
        throw missionRefusal(
          "BAD_REQUEST",
          "consent_date_invalid",
          "Date de l’accord invalide."
        );
      const today = getParisParts(new Date());
      if (
        input.consentDate !== null &&
        input.consentDate >
          `${today.year}-${pad(today.month)}-${pad(today.day)}`
      ) {
        throw missionRefusal(
          "BAD_REQUEST",
          "consent_date_future",
          "La date de l’accord du candidat ne peut pas être dans le futur."
        );
      }
      const [association] = await db
        .select({ id: clientBriefCandidates.id })
        .from(clientBriefCandidates)
        .where(
          and(
            eq(clientBriefCandidates.briefId, input.briefId),
            eq(clientBriefCandidates.applicationId, input.applicationId)
          )
        )
        .limit(1);
      if (!association)
        throw missionRefusal(
          "NOT_FOUND",
          "consent_not_associated",
          "Ce candidat n’est pas associé à cette mission : présélectionnez-le d’abord."
        );
      if (input.consentDate !== null) {
        // Nor before the application or the mission: the candidate agreed
        // to be presented for a mission they had applied for, once it
        // existed. The same day is accepted (days in Paris).
        const [[application], [brief]] = await Promise.all([
          db
            .select({ createdAt: cvApplications.createdAt })
            .from(cvApplications)
            .where(eq(cvApplications.id, input.applicationId))
            .limit(1),
          db
            .select({ createdAt: clientBriefs.createdAt })
            .from(clientBriefs)
            .where(eq(clientBriefs.id, input.briefId))
            .limit(1),
        ]);
        const applicationDay = application
          ? parisDateKey(application.createdAt)
          : "";
        const briefDay = brief ? parisDateKey(brief.createdAt) : "";
        // The screen words the reason in the admin's language, with this day.
        const earliest =
          briefDay > applicationDay
            ? {
                day: briefDay,
                event: "la création de la mission, le",
                reason: "consent_before_mission" as const,
              }
            : {
                day: applicationDay,
                event: "sa candidature, reçue le",
                reason: "consent_before_application" as const,
              };
        if (input.consentDate < earliest.day) {
          throw missionRefusal(
            "BAD_REQUEST",
            earliest.reason,
            `La date de l’accord du candidat ne peut pas précéder ${earliest.event} ${earliest.day.split("-").reverse().join("/")}.`,
            earliest.day
          );
        }
      }
      // The agreement and its audit line in one batch, both or neither
      // (DATA-01): when the database refuses the line, the screen says
      // nothing was changed, and the agreement is indeed not recorded.
      await db.batch([
        db
          .update(clientBriefCandidates)
          .set({ candidateConsentAt: consentAt, updatedAt: new Date() })
          .where(eq(clientBriefCandidates.id, association.id)),
        recruitmentAuditInsert(db, [
          {
            applicationId: input.applicationId,
            adminOpenId: ctx.user.openId,
            action: "status_update",
            metadata: {
              event: "mission_consent",
              briefId: input.briefId,
              consentDate: input.consentDate,
            },
          },
        ]),
      ]);
      return { success: true, candidateConsentAt: consentAt };
    }),
});
