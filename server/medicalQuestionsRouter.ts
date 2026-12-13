import { randomInt, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { z } from "zod";
import { medicalQuestionAuditLogs, medicalQuestions } from "../drizzle/schema";
import {
  adminProcedure,
  PublicErrorReason,
  publicProcedure,
  router,
} from "./_core/trpc";
import { getDb } from "./db";
import { mutationRowCount } from "./dbMutation";
import {
  enforcePersistentRateLimit,
  hashSecurityValue,
  logSecurityEvent,
  requestIpHash,
  securityEventInsert,
} from "./candidateSecurity";
import { verifyCandidateTurnstile } from "./candidateTurnstile";
import {
  countPublicFormDailyVolume,
  enforcePublicEmailIpRateLimit,
  releasePublicEmailIpRateLimit,
} from "./publicFormRateLimit";
import { isAdminMfaVerified } from "./adminMfa";
import { improveMedicalAnswerDraft } from "./medicalQuestionAssistant";
import { notifyOwner } from "./_core/notification";
import {
  buildMedicalQuestionOwnerNotification,
  sendMedicalQuestionAcknowledgementEmail,
  sendMedicalQuestionResponseEmail,
} from "./medicalQuestionEmails";
import { adminSearchCondition, adminSearchInput } from "./adminSearch";
import { adminLink } from "./adminLinks";
import {
  multiLineText,
  publicEmailText,
  singleLineText,
} from "../shared/textInput";
import { PARIS_TIME_ZONE } from "../shared/parisTime";
import {
  MEDICAL_QUESTION_MAX_LENGTH,
  medicalQuestionLength,
  medicalQuestionMinLength,
} from "../shared/publicFormFields";
import { DAILY_LIMIT_REASON } from "../shared/publicFormRefusalReasons";

const privateQuestionInput = z
  .object({
    // INTL-05: no control character nor reversal of the text's direction.
    firstName: singleLineText(z.string().min(1).max(120)),
    lastName: singleLineText(z.string().min(1).max(120)),
    // PUB-2: the page's rule, refused with the reason invalid_email that the page reads as its email field.
    email: publicEmailText(),
    phone: singleLineText(z.string().min(5).max(50)),
    question: multiLineText(z.string().max(MEDICAL_QUESTION_MAX_LENGTH)),
    language: z.enum(["fr", "en", "de", "zh"]).default("fr"),
    privacyConsent: z.literal(true),
    // Separate and optional: answering never depends on accepting publication.
    publicationConsent: z.boolean().default(false),
    urgencyAcknowledged: z.literal(true),
    turnstileToken: z.string().min(20).max(4096),
    website: z.string().max(200).optional().default(""),
  })
  // RUN-4: the minimum of the page's language, the one the page shows under the field (shared/publicFormFields.ts).
  .refine(
    input =>
      medicalQuestionLength(input.question) >=
      medicalQuestionMinLength(input.language),
    { message: "La question est trop courte.", path: ["question"] }
  );

const publicQuestionInput = z
  .object({ limit: z.number().int().min(1).max(50).default(12) })
  .optional();
const medicalQuestionStatus = z.enum([
  "submitted",
  "drafting",
  "answered",
  "published",
  "rejected",
]);
const questionIdInput = z.object({ id: z.number().int().positive() });

const TRACKING_ID_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function randomTrackingSegment(length: number) {
  let segment = "";
  for (let index = 0; index < length; index += 1)
    segment += TRACKING_ID_ALPHABET[randomInt(TRACKING_ID_ALPHABET.length)];
  return segment;
}

/** QMED-XXXXXXXX-XXXXX : 13 caractères tirés par le générateur cryptographique (≈ 67 bits), 19 caractères pour une colonne varchar(32). */
export function medicalQuestionTrackingId() {
  return `QMED-${randomTrackingSegment(8)}-${randomTrackingSegment(5)}`;
}

async function requireDb() {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Service temporairement indisponible.",
    });
  return db;
}

type QuestionAudit = {
  questionId: number;
  actorOpenId?: string | null;
  action: string;
  metadata?: Record<string, unknown>;
};

function questionAuditInsert(
  db: Awaited<ReturnType<typeof requireDb>>,
  input: QuestionAudit
) {
  return db.insert(medicalQuestionAuditLogs).values({
    medicalQuestionId: input.questionId,
    actorOpenId: input.actorOpenId ?? null,
    action: input.action,
    metadata: input.metadata ? JSON.stringify(input.metadata) : null,
  });
}

async function auditQuestion(input: QuestionAudit) {
  await questionAuditInsert(await requireDb(), input);
}

/**
 * A change to a question and its journal entry in one batch, both or neither
 * (DATA-01): when the database refuses the entry, the change is not recorded
 * either, and the screen rightly says that nothing was changed. The batch's
 * results, the change's first.
 */
function recordWithQuestionAudit(
  db: Awaited<ReturnType<typeof requireDb>>,
  change: BatchItem<"pg">,
  audit: QuestionAudit
) {
  return db.batch([change, questionAuditInsert(db, audit)]);
}

/**
 * Resend keeps an idempotency key 24 hours: an unconfirmed attempt younger
 * than this is tried again under its key (no second email), an older one is
 * not tried again at all.
 */
export const MEDICAL_RESPONSE_KEY_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

function auditMetadata(metadata: string | null): {
  idempotencyKey?: unknown;
  attempt?: unknown;
  reason?: unknown;
} {
  try {
    return metadata ? JSON.parse(metadata) : {};
  } catch {
    return {};
  }
}

/**
 * When the first attempt to send the email of this key began, if one began
 * and none of them ended: neither recorded as sent (which moves the question
 * to the next key) nor refused by the email service.
 */
async function unconfirmedResponseAttemptAt(
  db: Awaited<ReturnType<typeof requireDb>>,
  questionId: number,
  idempotencyKey: string
): Promise<Date | null> {
  const entries = await db
    .select({
      action: medicalQuestionAuditLogs.action,
      metadata: medicalQuestionAuditLogs.metadata,
      createdAt: medicalQuestionAuditLogs.createdAt,
    })
    .from(medicalQuestionAuditLogs)
    .where(
      and(
        eq(medicalQuestionAuditLogs.medicalQuestionId, questionId),
        inArray(medicalQuestionAuditLogs.action, [
          "response_send_started",
          "response_send_failed",
        ])
      )
    )
    .orderBy(
      asc(medicalQuestionAuditLogs.createdAt),
      asc(medicalQuestionAuditLogs.id)
    );
  const failed = new Set(
    entries
      .filter(entry => entry.action === "response_send_failed")
      .map(entry => auditMetadata(entry.metadata).attempt)
  );
  const started = entries.find(entry => {
    const metadata = auditMetadata(entry.metadata);
    return (
      entry.action === "response_send_started" &&
      metadata.idempotencyKey === idempotencyKey &&
      !failed.has(metadata.attempt)
    );
  });
  return started?.createdAt ?? null;
}

async function requireMfa(ctx: {
  req: Parameters<typeof isAdminMfaVerified>[0];
  user: { openId: string };
}) {
  if (!(await isAdminMfaVerified(ctx.req, ctx.user.openId)))
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Double authentification administrateur requise.",
    });
}

// ADM-23: a draft of any length is kept (not an empty one); the 20 characters are asked of the answer sent.
const draftInput = z.object({
  id: z.number().int().positive(),
  adminResponse: z.string().trim().min(1).max(5000),
  publicQuestion: z.string().trim().max(1000).optional().default(""),
  publicResponse: z.string().trim().max(5000).optional().default(""),
});
const responseInput = draftInput.extend({
  adminResponse: z.string().trim().min(20).max(5000),
  publish: z.boolean().default(false),
  resend: z.boolean().default(false),
});
/** Why a question is filed away (ADM-23), written in its journal only: the patient is not emailed. */
const rejectionReason = z.enum([
  "hors_champ",
  "urgence_redirigee",
  "doublon",
  "abusif",
  "autre",
]);

/** The reason given the last time the question was filed away, read back from its journal (ADM-23). */
async function lastRejectionReason(
  db: Awaited<ReturnType<typeof requireDb>>,
  questionId: number
) {
  const [entry] = await db
    .select({ metadata: medicalQuestionAuditLogs.metadata })
    .from(medicalQuestionAuditLogs)
    .where(
      and(
        eq(medicalQuestionAuditLogs.medicalQuestionId, questionId),
        eq(medicalQuestionAuditLogs.action, "rejected")
      )
    )
    .orderBy(
      desc(medicalQuestionAuditLogs.createdAt),
      desc(medicalQuestionAuditLogs.id)
    )
    .limit(1);
  const reason = rejectionReason.safeParse(
    auditMetadata(entry?.metadata ?? null).reason
  );
  return reason.success ? reason.data : null;
}

export const medicalQuestionsRouter = router({
  submit: publicProcedure
    .input(privateQuestionInput)
    .mutation(async ({ input, ctx }) => {
      if (input.website.trim())
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "La demande n’a pas pu être traitée.",
        });
      const ipHash = requestIpHash(ctx.req.headers);
      const ipSubject = ipHash ?? hashSecurityValue(ctx.req.ip || "unknown");
      // PUB-1: three submissions a day from a connection with one address, counted before
      // the anti-bot check so that a blocked sender never reaches Cloudflare; beyond, a
      // refusal of its own, with the reason the page translates, not a check to renew.
      try {
        await enforcePersistentRateLimit({
          action: "public_medical_question_submit",
          subject: `${ipSubject}:${input.email}`,
          maxAttempts: 3,
          windowMs: 24 * 60 * 60 * 1000,
          blockMs: 24 * 60 * 60 * 1000,
        });
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            error.message === "candidate_security_rate_limited"
          )
        )
          throw error;
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(input.email),
          category: "public_medical_question_protection",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message:
            "Trop d’envois avec cette adresse email depuis cette connexion. Réessayez dans 24 heures.",
          cause: new PublicErrorReason(DAILY_LIMIT_REASON),
        });
      }
      try {
        await verifyCandidateTurnstile({
          token: input.turnstileToken,
          remoteIp: ctx.req.ip,
        });
      } catch {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(input.email),
          category: "public_medical_question_protection",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "La vérification de sécurité doit être renouvelée avant l’envoi.",
        });
      }
      const db = await requireDb();
      // MAIL-01: only a question that passed the anti-bot check counts towards the
      // per-IP cap, and is given back if it cannot be recorded. Its refusal has its
      // own code, so the page does not point at the security check.
      const emailIpHash =
        ipHash ?? (ctx.req.ip ? hashSecurityValue(ctx.req.ip) : null);
      try {
        await enforcePublicEmailIpRateLimit("medicalQuestion", emailIpHash);
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            error.message === "candidate_security_rate_limited"
          )
        )
          throw error;
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(input.email),
          category: "public_medical_question_protection",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message:
            "Trop d’envois depuis cette connexion. Réessayez dans une heure.",
        });
      }
      const trackingId = medicalQuestionTrackingId();
      let questionId: number;
      try {
        const result = await db
          .insert(medicalQuestions)
          .values({
            trackingId,
            firstName: input.firstName,
            lastName: input.lastName,
            email: input.email,
            phone: input.phone,
            question: input.question,
            language: input.language,
            privacyConsent: 1,
            publicationConsent: input.publicationConsent ? 1 : 0,
            urgencyAcknowledged: 1,
          })
          .returning({ id: medicalQuestions.id });
        questionId = Number(result[0].id);
      } catch (error) {
        // Nothing was recorded: the attempt is given back. Once the row exists it stays counted.
        await releasePublicEmailIpRateLimit(
          "medicalQuestion",
          emailIpHash
        ).catch(() => undefined);
        throw error;
      }
      await auditQuestion({
        questionId,
        action: "submitted",
        metadata: {
          publicationConsent: input.publicationConsent,
          language: input.language,
        },
      });
      await logSecurityEvent({
        actorKind: "anonymous",
        actorReference: hashSecurityValue(input.email),
        category: "public_medical_question_submitted",
        outcome: "allowed",
        severity: "info",
        ipHash,
      });
      // PUB-FORM-01: the owner is told (no health content), the person gets an
      // acknowledgement with the reference. Neither failure loses the question.
      // ABUS-01: beyond the day's volume the question is kept without either email.
      if (!(await countPublicFormDailyVolume("medicalQuestion"))) {
        await auditQuestion({
          questionId,
          action: "acknowledgement_skipped_daily_volume",
        }).catch(() => undefined);
        return { trackingId, acknowledgementSent: false };
      }
      const [ownerNotified, acknowledged] = await Promise.all([
        notifyOwner(
          buildMedicalQuestionOwnerNotification({
            trackingId,
            language: input.language,
            publicationConsent: input.publicationConsent,
            adminUrl: adminLink("medicalQuestions", trackingId),
          })
        ).catch(() => false),
        sendMedicalQuestionAcknowledgementEmail({
          email: input.email,
          firstName: input.firstName,
          trackingId,
          language: input.language,
        }).then(
          () => true,
          () => false
        ),
      ]);
      await auditQuestion({
        questionId,
        action: acknowledged
          ? "acknowledgement_sent"
          : "acknowledgement_failed",
        metadata: { ownerNotified },
      }).catch(() => undefined);
      return { trackingId, acknowledgementSent: acknowledged };
    }),

  published: publicProcedure
    .input(publicQuestionInput)
    .query(async ({ input }) => {
      const db = await requireDb();
      return db
        .select({
          id: medicalQuestions.id,
          question: medicalQuestions.publicQuestion,
          response: medicalQuestions.publicResponse,
          language: medicalQuestions.language,
          publishedAt: medicalQuestions.publishedAt,
        })
        .from(medicalQuestions)
        .where(
          and(
            eq(medicalQuestions.status, "published"),
            eq(medicalQuestions.publicationConsent, 1)
          )
        )
        .orderBy(desc(medicalQuestions.publishedAt))
        .limit(input?.limit ?? 12);
    }),

  admin: router({
    /**
     * ADM-01: one page of the questions in the given statuses, with their total.
     * The tab opens on the questions to answer, oldest first, so that none
     * waits out of sight behind the newer ones.
     */
    list: adminProcedure
      .input(
        z
          .object({
            statuses: z
              .array(medicalQuestionStatus)
              .min(1)
              .max(medicalQuestionStatus.options.length)
              .optional(),
            order: z.enum(["oldest", "newest"]).default("newest"),
            limit: z.number().int().min(1).max(100).default(50),
            offset: z.number().int().min(0).default(0),
            /** Patient name, email or the QMED-… reference of the notification email (ADM-02). */
            search: adminSearchInput,
          })
          .optional()
      )
      .query(async ({ input, ctx }) => {
        await requireMfa(ctx);
        const db = await requireDb();
        const whereClause = and(
          input?.statuses
            ? inArray(medicalQuestions.status, input.statuses)
            : undefined,
          adminSearchCondition(
            input?.search,
            [
              medicalQuestions.firstName,
              medicalQuestions.lastName,
              medicalQuestions.email,
              medicalQuestions.trackingId,
            ],
            {
              firstName: medicalQuestions.firstName,
              lastName: medicalQuestions.lastName,
            }
          )
        );
        const createdAt =
          input?.order === "oldest"
            ? asc(medicalQuestions.createdAt)
            : desc(medicalQuestions.createdAt);
        const items = await db
          .select()
          .from(medicalQuestions)
          .where(whereClause)
          .orderBy(
            createdAt,
            input?.order === "oldest"
              ? asc(medicalQuestions.id)
              : desc(medicalQuestions.id)
          )
          .limit(input?.limit ?? 50)
          .offset(input?.offset ?? 0);
        const [count] = await db
          .select({ count: sql<number>`COUNT(*)` })
          .from(medicalQuestions)
          .where(whereClause);
        return { items, total: Number(count?.count ?? 0) };
      }),
    get: adminProcedure.input(questionIdInput).query(async ({ input, ctx }) => {
      await requireMfa(ctx);
      const db = await requireDb();
      const [question] = await db
        .select()
        .from(medicalQuestions)
        .where(eq(medicalQuestions.id, input.id))
        .limit(1);
      if (!question)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Question introuvable.",
        });
      return {
        ...question,
        rejectionReason:
          question.status === "rejected"
            ? await lastRejectionReason(db, question.id)
            : null,
      };
    }),
    saveDraft: adminProcedure
      .input(draftInput)
      .mutation(async ({ input, ctx }) => {
        await requireMfa(ctx);
        const db = await requireDb();
        const [question] = await db
          .select()
          .from(medicalQuestions)
          .where(eq(medicalQuestions.id, input.id))
          .limit(1);
        if (!question)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Question introuvable.",
          });
        // SEC-2: once the answer is sent, a draft would put the question back in the queue,
        // take it off the public library and replace the only copy of the text the patient
        // received. A deliberate resend replaces it with the text then sent.
        const alreadySent = (sentAt: Date) =>
          new TRPCError({
            code: "CONFLICT",
            message: `La réponse a déjà été envoyée le ${sentAt.toLocaleString("fr-FR", { timeZone: PARIS_TIME_ZONE })} : le brouillon n’est pas enregistré, pour garder le texte que la personne a reçu. Utilisez « Renvoyer la réponse » pour un nouvel envoi volontaire, ou « Mettre à jour la publication ».`,
          });
        if (question.responseSentAt) throw alreadySent(question.responseSentAt);
        // The update only matches a question still without a sent answer: an answer recorded
        // between the read and this write is never overwritten (SEC-2, as « Classer sans suite »).
        const result = await db
          .update(medicalQuestions)
          .set({
            adminResponse: input.adminResponse,
            publicQuestion: input.publicQuestion || null,
            publicResponse: input.publicResponse || null,
            status: "drafting",
            respondedByOpenId: ctx.user.openId,
          })
          .where(
            and(
              eq(medicalQuestions.id, input.id),
              isNull(medicalQuestions.responseSentAt)
            )
          );
        if (mutationRowCount(result) === 0) {
          const [current] = await db
            .select({ responseSentAt: medicalQuestions.responseSentAt })
            .from(medicalQuestions)
            .where(eq(medicalQuestions.id, input.id))
            .limit(1);
          throw current?.responseSentAt
            ? alreadySent(current.responseSentAt)
            : new TRPCError({
                code: "NOT_FOUND",
                message: "Question introuvable.",
              });
        }
        // The entry is written only once the draft is recorded (a batch would write it for
        // an answer sent in between): when the database refuses it, the question is put back
        // as it was read, unless it changed since, so that nothing was changed, as the
        // screen then says (DATA-01).
        await auditQuestion({
          questionId: input.id,
          actorOpenId: ctx.user.openId,
          action: "draft_saved",
        }).catch(async (error: unknown) => {
          await db
            .update(medicalQuestions)
            .set({
              adminResponse: question.adminResponse,
              publicQuestion: question.publicQuestion,
              publicResponse: question.publicResponse,
              status: question.status,
              respondedByOpenId: question.respondedByOpenId,
            })
            .where(
              and(
                eq(medicalQuestions.id, input.id),
                eq(medicalQuestions.status, "drafting"),
                eq(medicalQuestions.adminResponse, input.adminResponse),
                isNull(medicalQuestions.responseSentAt)
              )
            );
          throw error;
        });
        return { success: true };
      }),
    improveDraft: adminProcedure
      .input(z.object({ adminResponse: z.string().trim().min(20).max(5000) }))
      .mutation(async ({ input, ctx }) => {
        await requireMfa(ctx);
        try {
          const result = await improveMedicalAnswerDraft(input.adminResponse);
          return result;
        } catch {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message:
              "La proposition de reformulation est temporairement indisponible.",
          });
        }
      }),
    sendValidatedResponse: adminProcedure
      .input(responseInput)
      .mutation(async ({ input, ctx }) => {
        await requireMfa(ctx);
        const db = await requireDb();
        const [question] = await db
          .select()
          .from(medicalQuestions)
          .where(eq(medicalQuestions.id, input.id))
          .limit(1);
        if (!question)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Question introuvable.",
          });
        if (question.responseSentAt && !input.resend) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `La réponse a déjà été envoyée le ${question.responseSentAt.toLocaleString("fr-FR", { timeZone: PARIS_TIME_ZONE })}. Utilisez « Renvoyer la réponse » pour un nouvel envoi volontaire, ou « Mettre à jour la publication ».`,
          });
        }
        if (input.resend && !question.responseSentAt)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Aucune réponse n’a encore été envoyée pour cette question.",
          });
        if (!input.resend && input.publish && question.publicationConsent !== 1)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "La publication exige l’accord explicite de la personne.",
          });
        if (
          !input.resend &&
          input.publish &&
          (!input.publicQuestion || !input.publicResponse)
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Une question et une réponse anonymisées sont requises pour publier.",
          });
        // Same key for a double click (Resend keeps the first email); a
        // deliberate resend is keyed on the previous sending time.
        const idempotencyKey = question.responseSentAt
          ? `medical-question-response/${question.id}/after-${question.responseSentAt.getTime()}`
          : `medical-question-response/${question.id}/first`;
        const published = input.resend
          ? question.status === "published"
          : input.publish;
        // The sending is recorded with the answer and its journal entry in one batch.
        const recordSending = (
          sentAt: Date,
          adminResponse: string,
          action: string,
          metadata: Record<string, unknown>
        ) =>
          db.batch([
            db
              .update(medicalQuestions)
              .set(
                input.resend
                  ? {
                      adminResponse,
                      respondedByOpenId: ctx.user.openId,
                      responseSentAt: sentAt,
                    }
                  : {
                      adminResponse,
                      publicQuestion: input.publish
                        ? input.publicQuestion
                        : null,
                      publicResponse: input.publish
                        ? input.publicResponse
                        : null,
                      status: input.publish ? "published" : "answered",
                      respondedByOpenId: ctx.user.openId,
                      responseSentAt: sentAt,
                      publishedAt: input.publish ? sentAt : null,
                    }
              )
              .where(eq(medicalQuestions.id, input.id)),
            db.insert(medicalQuestionAuditLogs).values({
              medicalQuestionId: input.id,
              actorOpenId: ctx.user.openId,
              action,
              metadata: JSON.stringify(metadata),
            }),
          ]);
        // DATA-02: an earlier attempt may have sent this email without recording
        // it (stopped between the two). Past Resend's memory of the key, the
        // email is not sent again: it is recorded as sent when it was tried.
        const unconfirmedAt = await unconfirmedResponseAttemptAt(
          db,
          question.id,
          idempotencyKey
        );
        if (
          unconfirmedAt &&
          Date.now() - unconfirmedAt.getTime() >=
            MEDICAL_RESPONSE_KEY_RETRY_WINDOW_MS
        ) {
          await recordSending(
            unconfirmedAt,
            question.adminResponse ?? input.adminResponse,
            "response_send_unconfirmed",
            { published, resend: input.resend }
          );
          return {
            success: true,
            published,
            resent: input.resend,
            unconfirmedSentAt: unconfirmedAt,
          };
        }
        // The answer and the attempt are recorded before the email leaves.
        const attempt = randomUUID();
        await db.batch([
          db
            .update(medicalQuestions)
            .set(
              input.resend
                ? {
                    adminResponse: input.adminResponse,
                    respondedByOpenId: ctx.user.openId,
                  }
                : {
                    adminResponse: input.adminResponse,
                    publicQuestion: input.publicQuestion || null,
                    publicResponse: input.publicResponse || null,
                    status: "drafting",
                    respondedByOpenId: ctx.user.openId,
                  }
            )
            .where(eq(medicalQuestions.id, input.id)),
          db.insert(medicalQuestionAuditLogs).values({
            medicalQuestionId: input.id,
            actorOpenId: ctx.user.openId,
            action: "response_send_started",
            metadata: JSON.stringify({ idempotencyKey, attempt }),
          }),
        ]);
        try {
          await sendMedicalQuestionResponseEmail(
            {
              email: question.email,
              firstName: question.firstName,
              trackingId: question.trackingId,
              response: input.adminResponse,
              language: question.language,
            },
            { idempotencyKey }
          );
        } catch {
          // Nothing left: the question is put back as it was read, so the answer
          // on record stays the one the person received (after a resend, or an
          // earlier attempt still unconfirmed), unless another attempt wrote since.
          await db
            .batch([
              db
                .update(medicalQuestions)
                .set(
                  input.resend
                    ? {
                        adminResponse: question.adminResponse,
                        respondedByOpenId: question.respondedByOpenId,
                      }
                    : {
                        adminResponse: question.adminResponse,
                        publicQuestion: question.publicQuestion,
                        publicResponse: question.publicResponse,
                        status: question.status,
                        respondedByOpenId: question.respondedByOpenId,
                      }
                )
                .where(
                  and(
                    eq(medicalQuestions.id, input.id),
                    eq(medicalQuestions.adminResponse, input.adminResponse),
                    question.responseSentAt
                      ? eq(
                          medicalQuestions.responseSentAt,
                          question.responseSentAt
                        )
                      : isNull(medicalQuestions.responseSentAt)
                  )
                ),
              db.insert(medicalQuestionAuditLogs).values({
                medicalQuestionId: input.id,
                actorOpenId: ctx.user.openId,
                action: "response_send_failed",
                metadata: JSON.stringify({ attempt }),
              }),
            ])
            .catch(() => undefined);
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message:
              "L’email n’a pas pu être envoyé. La réponse n’a pas été publiée.",
          });
        }
        try {
          await recordSending(
            new Date(),
            input.adminResponse,
            input.resend
              ? "response_resent"
              : input.publish
                ? "response_sent_and_published"
                : "response_sent",
            { published, attempt }
          );
        } catch (error) {
          console.error(
            "[MedicalQuestions] Response email sent but its recording failed",
            {
              questionId: input.id,
              error: error instanceof Error ? error.name : "UnknownError",
            }
          );
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message:
              "L’email est parti, mais son enregistrement a échoué. Relancez le même envoi, sans modifier le texte : il sera enregistré sans second email.",
          });
        }
        return {
          success: true,
          published,
          resent: input.resend,
          unconfirmedSentAt: null,
        };
      }),
    /** Publishes or updates the anonymised version of an answered question, without emailing anyone. */
    updatePublication: adminProcedure
      .input(
        z.object({
          id: z.number().int().positive(),
          publicQuestion: z.string().trim().min(1).max(1000),
          publicResponse: z.string().trim().min(1).max(5000),
        })
      )
      .mutation(async ({ input, ctx }) => {
        await requireMfa(ctx);
        const db = await requireDb();
        const [question] = await db
          .select()
          .from(medicalQuestions)
          .where(eq(medicalQuestions.id, input.id))
          .limit(1);
        if (!question)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Question introuvable.",
          });
        if (!question.responseSentAt)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Envoyez d’abord la réponse privée avant de publier.",
          });
        if (question.publicationConsent !== 1)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "La publication exige l’accord explicite de la personne.",
          });
        const now = new Date();
        await recordWithQuestionAudit(
          db,
          db
            .update(medicalQuestions)
            .set({
              publicQuestion: input.publicQuestion,
              publicResponse: input.publicResponse,
              status: "published",
              publishedAt: question.publishedAt ?? now,
            })
            .where(eq(medicalQuestions.id, input.id)),
          {
            questionId: input.id,
            actorOpenId: ctx.user.openId,
            action:
              question.status === "published"
                ? "publication_updated"
                : "published",
          }
        );
        return { success: true };
      }),
    unpublish: adminProcedure
      .input(questionIdInput)
      .mutation(async ({ input, ctx }) => {
        await requireMfa(ctx);
        const db = await requireDb();
        const [question] = await db
          .select()
          .from(medicalQuestions)
          .where(eq(medicalQuestions.id, input.id))
          .limit(1);
        if (!question)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Question introuvable.",
          });
        if (question.status !== "published")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Cette question n’est pas publiée.",
          });

        await recordWithQuestionAudit(
          db,
          db
            .update(medicalQuestions)
            .set({
              status: "answered",
              publicQuestion: null,
              publicResponse: null,
              publishedAt: null,
            })
            .where(eq(medicalQuestions.id, input.id)),
          {
            questionId: input.id,
            actorOpenId: ctx.user.openId,
            action: "unpublished",
            metadata: { retainedPrivateRecord: true },
          }
        );
        return { success: true };
      }),
    /**
     * « Classer sans suite » (ADM-01): a question that will not be answered
     * leaves the queue; the private record and its journal are kept, and
     * saving a draft puts it back in the queue. The update only matches a
     * question still without reply: a reply sent meanwhile is never filed
     * away, and filing twice writes a single journal entry. The optional
     * reason (ADM-23) goes in that entry; no email is sent to the patient.
     */
    reject: adminProcedure
      .input(questionIdInput.extend({ reason: rejectionReason.optional() }))
      .mutation(async ({ input, ctx }) => {
        await requireMfa(ctx);
        const db = await requireDb();
        const alreadyAnswered =
          "Cette question a déjà reçu une réponse : elle ne peut plus être classée sans suite.";
        const [question] = await db
          .select()
          .from(medicalQuestions)
          .where(eq(medicalQuestions.id, input.id))
          .limit(1);
        if (!question)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Question introuvable.",
          });
        if (question.responseSentAt)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: alreadyAnswered,
          });
        const result = await db
          .update(medicalQuestions)
          .set({ status: "rejected" })
          .where(
            and(
              eq(medicalQuestions.id, input.id),
              isNull(medicalQuestions.responseSentAt),
              ne(medicalQuestions.status, "rejected")
            )
          );
        if (mutationRowCount(result) === 0) {
          const [current] = await db
            .select({ responseSentAt: medicalQuestions.responseSentAt })
            .from(medicalQuestions)
            .where(eq(medicalQuestions.id, input.id))
            .limit(1);
          if (current?.responseSentAt)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: alreadyAnswered,
            });
          return { success: true };
        }
        // The entry is written only once the question is filed (a batch would
        // write it for a question answered in between): when the database
        // refuses it, the question is put back as it was read, so that nothing
        // was changed, as the screen then says (DATA-01).
        await auditQuestion({
          questionId: input.id,
          actorOpenId: ctx.user.openId,
          action: "rejected",
          metadata: {
            previousStatus: question.status,
            ...(input.reason ? { reason: input.reason } : {}),
          },
        }).catch(async (error: unknown) => {
          await db
            .update(medicalQuestions)
            .set({ status: question.status })
            .where(
              and(
                eq(medicalQuestions.id, input.id),
                eq(medicalQuestions.status, "rejected"),
                isNull(medicalQuestions.responseSentAt)
              )
            );
          throw error;
        });
        return { success: true };
      }),
    /**
     * « Supprimer » (RGPD-12): erasure request or withdrawn consent. The
     * question, its public version and its journal are deleted; the security
     * journal keeps a trace that names no one.
     */
    delete: adminProcedure
      .input(questionIdInput)
      .mutation(async ({ input, ctx }) => {
        await requireMfa(ctx);
        const db = await requireDb();
        const notFound = () =>
          new TRPCError({
            code: "NOT_FOUND",
            message:
              "Question introuvable : elle a peut-être déjà été supprimée.",
          });
        const [question] = await db
          .select({ id: medicalQuestions.id })
          .from(medicalQuestions)
          .where(eq(medicalQuestions.id, input.id))
          .limit(1);
        if (!question) throw notFound();
        // Deleted with its trace, both or neither (DATA-01).
        const [, deletion] = await db.batch([
          db
            .delete(medicalQuestionAuditLogs)
            .where(eq(medicalQuestionAuditLogs.medicalQuestionId, input.id)),
          db.delete(medicalQuestions).where(eq(medicalQuestions.id, input.id)),
          securityEventInsert(db, {
            actorKind: "admin",
            actorReference: ctx.user.openId,
            category: "admin_medical_question_deleted",
            outcome: "allowed",
            metadata: { deleted: 1 },
          }),
        ]);
        if (mutationRowCount(deletion) === 0) throw notFound();
        return { success: true };
      }),
  }),
});
