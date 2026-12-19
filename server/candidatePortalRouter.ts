import { parse as parseCookie } from "cookie";
import { and, desc, eq, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { singleLineText } from "../shared/textInput";
import {
  candidateAccounts,
  candidateDocumentAuditLogs,
  candidateDocuments,
  candidateSessions,
  cvApplications,
  recruitmentEmailEvents,
} from "../drizzle/schema";
import { getDb } from "./db";
import {
  CANDIDATE_SESSION_COOKIE,
  CANDIDATE_SESSION_MAX_AGE_SECONDS,
  CANDIDATE_TOKEN_MAX_AGE_MS,
  candidateSessionCookieOptions,
  createCandidateToken,
  createUnsetCandidatePasswordHash,
  inspectCandidateInvitationToken,
  hashCandidatePassword,
  hashCandidateToken,
  normalizeCandidateEmail,
  normalizeCandidatePassword,
  validateCandidatePassword,
  verifyCandidatePasswordInConstantTime,
  waitForCandidateResponseFloor,
} from "./candidateAuth";
import {
  buildCandidatePortalAccessIdempotencyKey,
  candidatePortalAccessEmailFailureCode,
  sendCandidatePortalAccessEmail,
  type ResendDeliveryFailureCode,
} from "./_core/notifications";
import { logError } from "./_core/logError";
import { PublicErrorReason, publicProcedure, router } from "./_core/trpc";
import {
  candidateRequestIp,
  verifyCandidateTurnstile,
} from "./candidateTurnstile";
import {
  candidateDeviceLabel,
  readableCandidateDeviceLabel,
} from "./candidateDeviceLabel";
import {
  clearPersistentRateLimit,
  enforcePersistentRateLimit,
  hashSecurityValue,
  isCompromisedPassword,
  logSecurityEvent,
  recordPersistentRateLimitAttempt,
  requestIpHash,
} from "./candidateSecurity";
import { buildCandidatePortalActivationEmailEvent } from "./recruitmentEmailTrace";
import { enforcePublicEmailIpRateLimit } from "./publicFormRateLimit";
import { emailLanguageFor, SITE_LANGUAGES } from "./emailLanguage";
import type { CandidateAccessReason } from "../shared/candidateAccessReasons";

type CandidateSession = typeof candidateAccounts.$inferSelect;

/** A refusal whose stable reason lets the page show its own translation (EN-06); the French message is kept. */
function candidateRefusal(
  code: TRPCError["code"],
  message: string,
  reason: CandidateAccessReason
) {
  return new TRPCError({ code, message, cause: new PublicErrorReason(reason) });
}

/** Language shown by the access page; optional for older clients (EN-02). */
const pageLanguageInput = z.enum(SITE_LANGUAGES).optional();

const MINUTE_MS = 60 * 1000;

/** Sign-in throttling settings, in one place (see the login procedure). */
export const CANDIDATE_LOGIN_POLICY = {
  network: {
    action: "candidate_login_ip",
    maxAttempts: 60,
    windowMs: 15 * MINUTE_MS,
    blockMs: 15 * MINUTE_MS,
  },
  emailNetwork: {
    action: "candidate_login",
    maxAttempts: 5,
    windowMs: 15 * MINUTE_MS,
    blockMs: 15 * MINUTE_MS,
  },
  email: {
    action: "candidate_login_email",
    maxAttempts: 10,
    windowMs: 60 * MINUTE_MS,
    blockMs: 60 * MINUTE_MS,
  },
} as const;

const genericAccessMessage =
  "Si vos informations sont valides, vous recevrez les instructions nécessaires par email. Pensez à vérifier votre dossier Spam ou Courriers indésirables si le message n’apparaît pas dans votre boîte de réception.";

function getRequestProtocol(req: {
  protocol?: string;
  headers: Record<string, unknown>;
}): boolean {
  const forwarded = req.headers["x-forwarded-proto"];
  const forwardedText = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return req.protocol === "https" || forwardedText === "https";
}

function portalOrigin(): string {
  return process.env.PUBLIC_APP_ORIGIN || "https://drahmedbenlallahom.com";
}

function databaseOrThrow(db: Awaited<ReturnType<typeof getDb>>) {
  if (!db)
    throw candidateRefusal(
      "INTERNAL_SERVER_ERROR",
      "Le service candidat est temporairement indisponible.",
      "candidate_service_unavailable"
    );
  return db;
}

async function candidateDatabaseOperation<T>(
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    logError("candidate_database_operation_failed", error);
    throw candidateRefusal(
      "INTERNAL_SERVER_ERROR",
      "Le service candidat est temporairement indisponible. Veuillez réessayer dans quelques instants.",
      "candidate_service_unavailable"
    );
  }
}

function candidateCookieToken(req: {
  headers: Record<string, unknown>;
}): string | null {
  const cookieHeader = req.headers.cookie;
  const source = Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader;
  return typeof source === "string"
    ? (parseCookie(source)[CANDIDATE_SESSION_COOKIE] ?? null)
    : null;
}

/** How often a session's last activity is written while the candidate uses the portal (REC-5): not at every request. */
const CANDIDATE_SESSION_LAST_SEEN_INTERVAL_MS = 10 * 60 * 1000;

export async function getCandidateSession(req: {
  headers: Record<string, unknown>;
}): Promise<CandidateSession | null> {
  const token = candidateCookieToken(req);
  if (!token) return null;
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select({
      candidate: candidateAccounts,
      sessionId: candidateSessions.id,
      lastSeenAt: candidateSessions.lastSeenAt,
    })
    .from(candidateSessions)
    .innerJoin(
      candidateAccounts,
      eq(candidateSessions.candidateId, candidateAccounts.id)
    )
    .where(
      and(
        eq(candidateSessions.tokenHash, hashCandidateToken(token, "session")),
        gt(candidateSessions.expiresAt, new Date()),
        isNull(candidateSessions.revokedAt),
        eq(candidateAccounts.status, "active"),
        // A session never authenticates an account whose email ownership is unproven (SEC-02).
        isNotNull(candidateAccounts.emailVerifiedAt)
      )
    )
    .limit(1);
  const session = rows[0];
  if (!session) return null;
  // REC-5: « Dernière activité » of the active sessions, and the retention counted from it,
  // follow the use of the portal, not only the sign-in. Written at most every 10 minutes.
  const seenBefore = new Date(
    Date.now() - CANDIDATE_SESSION_LAST_SEEN_INTERVAL_MS
  );
  if (session.lastSeenAt.getTime() <= seenBefore.getTime()) {
    try {
      await db
        .update(candidateSessions)
        .set({ lastSeenAt: new Date() })
        .where(
          and(
            eq(candidateSessions.id, session.sessionId),
            lte(candidateSessions.lastSeenAt, seenBefore)
          )
        );
    } catch (error) {
      // The session still authenticates: only the date shown to the candidate waits for the next request.
      logError("candidate_session_last_seen_update_failed", error);
    }
  }
  return session.candidate;
}

export async function requireCandidateSession(req: {
  headers: Record<string, unknown>;
}): Promise<CandidateSession> {
  const candidate = await getCandidateSession(req);
  if (!candidate)
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Votre session a expiré. Veuillez vous reconnecter.",
    });
  return candidate;
}

async function logCandidateAudit(input: {
  candidateId: number;
  documentId?: number | null;
  action:
    | "upload"
    | "download"
    | "view"
    | "analysis_requested"
    | "analysis_completed"
    | "reviewed"
    | "erased"
    | "login"
    | "logout";
  actorType?: "candidate" | "admin" | "system";
  actorReference?: string | null;
  metadata?: Record<string, unknown>;
}) {
  const db = await getDb();
  if (!db) return;
  await db.insert(candidateDocumentAuditLogs).values({
    candidateId: input.candidateId,
    documentId: input.documentId ?? null,
    actorType: input.actorType ?? "candidate",
    actorReference: input.actorReference ?? null,
    action: input.action,
    metadata: input.metadata ? JSON.stringify(input.metadata) : null,
  });
}

async function createCandidateSession(
  candidateId: number,
  req: { protocol?: string; headers: Record<string, unknown> },
  res: {
    cookie: (
      name: string,
      value: string,
      options: ReturnType<typeof candidateSessionCookieOptions>
    ) => unknown;
  }
) {
  const db = databaseOrThrow(await getDb());
  const token = createCandidateToken();
  const expiresAt = new Date(
    Date.now() + CANDIDATE_SESSION_MAX_AGE_SECONDS * 1000
  );
  await db.insert(candidateSessions).values({
    candidateId,
    tokenHash: hashCandidateToken(token, "session"),
    deviceLabel: candidateDeviceLabel(req.headers["user-agent"]),
    ipHash: requestIpHash(req.headers),
    expiresAt,
  });
  res.cookie(
    CANDIDATE_SESSION_COOKIE,
    token,
    candidateSessionCookieOptions(getRequestProtocol(req))
  );
}

const passwordInput = z.string().min(1).max(128);
const genericAuthInput = z.object({
  email: z.string().email().max(320),
  password: passwordInput,
});
const turnstileInput = z.object({
  turnstileToken: z.string().min(20).max(4096),
});

async function logCandidateEmailDelivery(input: {
  candidateId: number;
  category:
    | "candidate_verification_delivery"
    | "candidate_password_reset_delivery";
  outcome: "allowed" | "failed";
  ipHash: string | null;
  providerMessageId?: string;
  failureCode?: ResendDeliveryFailureCode;
}) {
  const deliveryUncertain = input.failureCode === "delivery_exception";
  await logSecurityEvent({
    actorKind: "candidate",
    actorReference: String(input.candidateId),
    category: input.category,
    outcome: deliveryUncertain ? "allowed" : input.outcome,
    severity: deliveryUncertain
      ? "info"
      : input.outcome === "failed"
        ? "warning"
        : "info",
    ipHash: input.ipHash,
    metadata: input.providerMessageId
      ? { providerMessageId: input.providerMessageId }
      : deliveryUncertain
        ? { deliveryStatus: "unknown" }
        : undefined,
  }).catch((error: unknown) => {
    logError("candidate_email_delivery_audit_failed", error);
  });
}

async function recordCandidateActivationDelivery(
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>,
  application: { id: number; trackingId: string } | null | undefined,
  candidateEmail: string,
  delivery: {
    status: "sent" | "failed";
    providerEmailId: string | null;
    failureCode: ResendDeliveryFailureCode | null;
  }
) {
  if (!application) return;
  await db
    .insert(recruitmentEmailEvents)
    .values(
      buildCandidatePortalActivationEmailEvent(
        {
          applicationId: application.id,
          candidateEmail,
          trackingId: application.trackingId,
        },
        delivery
      )
    )
    .catch((error: unknown) => {
      logError("candidate_activation_delivery_trace_failed", error);
    });
}

async function assertAcceptableNewPassword(password: string) {
  const passwordError = validateCandidatePassword(password);
  if (passwordError)
    throw candidateRefusal(
      "BAD_REQUEST",
      "Choisissez un mot de passe d’au moins 15 caractères.",
      "candidate_password_too_short"
    );
  // INTL-12: the hash is computed on the NFKC form, which then opens the account
  // for every form NFKC folds to (a full-width copy of a breached password opens
  // it with the ASCII one): that form is checked, and the typed one when it differs.
  const hashedForm = normalizeCandidatePassword(password);
  const checkedForms =
    hashedForm === password ? [password] : [hashedForm, password];
  try {
    for (const form of checkedForms) {
      if (await isCompromisedPassword(form))
        throw candidateRefusal(
          "BAD_REQUEST",
          "Ce mot de passe a déjà été compromis. Choisissez-en un autre, long et unique.",
          "candidate_password_compromised"
        );
    }
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw candidateRefusal(
      "SERVICE_UNAVAILABLE",
      "Le contrôle de sécurité du mot de passe est temporairement indisponible.",
      "candidate_password_check_unavailable"
    );
  }
}

/** Whether the NFKC form of a password, which a new hash would open the account with, is known to be absent from the breach list. */
async function isSafeToRehash(password: string) {
  try {
    return !(await isCompromisedPassword(normalizeCandidatePassword(password)));
  } catch {
    console.error("candidate_password_rehash_breach_check_unavailable");
    return false;
  }
}

const activationLinkInput = z.object({
  email: z.string().email().max(320),
  token: z.string().min(20).max(200),
});
const invalidActivationLinkMessage =
  "Ce lien d’activation est invalide ou expiré. Demandez un nouveau lien depuis l’espace candidat.";
const invalidActivationLink = () =>
  candidateRefusal(
    "BAD_REQUEST",
    invalidActivationLinkMessage,
    "candidate_activation_link_invalid"
  );
const tooManyRequests = (message: string) =>
  candidateRefusal("TOO_MANY_REQUESTS", message, "candidate_rate_limited");
const securityCheckRequired = (message: string) =>
  candidateRefusal("BAD_REQUEST", message, "candidate_security_check_required");

/** Looks up the unverified, active account that an emailed activation link designates. */
async function findPendingActivation(
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>,
  input: { email: string; token: string }
) {
  return (
    (
      await db
        .select()
        .from(candidateAccounts)
        .where(
          and(
            eq(candidateAccounts.email, normalizeCandidateEmail(input.email)),
            eq(
              candidateAccounts.verificationTokenHash,
              hashCandidateToken(input.token, "verification")
            ),
            gt(candidateAccounts.verificationExpiresAt, new Date()),
            eq(candidateAccounts.status, "active"),
            isNull(candidateAccounts.emailVerifiedAt)
          )
        )
        .limit(1)
    )[0] ?? null
  );
}

export const candidatePortalRouter = router({
  /**
   * Registration only records identity and consents. No password is accepted
   * here: the password is chosen on the page opened by the emailed activation
   * link, in the same step that proves ownership of the address (SEC-02). A
   * password sent by an outdated client is dropped by the input schema.
   */
  register: publicProcedure
    .input(
      z
        .object({
          email: z.string().email().max(320),
          // INTL-05: no control character nor reversal of the text's direction.
          firstName: singleLineText(z.string().min(1).max(120)),
          lastName: singleLineText(z.string().min(1).max(120)),
          termsAccepted: z
            .boolean()
            .refine(
              value => value,
              "L’acceptation des conditions est requise."
            ),
          documentConsent: z
            .boolean()
            .refine(
              value => value,
              "Le consentement au traitement documentaire est requis."
            ),
          invitationToken: z.string().min(24).max(600).optional(),
          language: pageLanguageInput,
        })
        .merge(turnstileInput)
    )
    .mutation(async ({ input, ctx }) => {
      const startedAt = Date.now();
      const email = normalizeCandidateEmail(input.email);
      const ipHash = requestIpHash(ctx.req.headers);
      try {
        await enforcePersistentRateLimit({
          action: "candidate_register",
          subject: `${email}:${ipHash ?? "unknown"}`,
          maxAttempts: 5,
          windowMs: 60 * 60 * 1000,
          blockMs: 60 * 60 * 1000,
        });
      } catch {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(email),
          category: "candidate_register_rate_limited",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw tooManyRequests(
          "Trop de tentatives. Veuillez réessayer plus tard."
        );
      }
      try {
        await verifyCandidateTurnstile({
          token: input.turnstileToken,
          remoteIp: candidateRequestIp(ctx.req.headers),
        });
      } catch {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(email),
          category: "candidate_register_turnstile",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw securityCheckRequired(
          "La vérification anti-bot doit être renouvelée avant de créer votre accès."
        );
      }
      const db = databaseOrThrow(await getDb());
      const now = new Date();
      const verificationToken = createCandidateToken();
      const verificationTokenHash = hashCandidateToken(
        verificationToken,
        "verification"
      );
      const verificationExpiresAt = new Date(
        now.getTime() + CANDIDATE_TOKEN_MAX_AGE_MS
      );
      const invitationCheck = input.invitationToken
        ? inspectCandidateInvitationToken(input.invitationToken)
        : null;
      if (input.invitationToken && !invitationCheck)
        throw candidateRefusal(
          "BAD_REQUEST",
          "Cette invitation est invalide ou expirée. Demandez un nouveau lien à notre équipe.",
          "candidate_invitation_invalid"
        );
      // An authentic but expired invitation falls back to the normal sign-up (CAND-11):
      // the account is still linked to the application of the same email below.
      const invitation =
        invitationCheck && !invitationCheck.expired ? invitationCheck : null;
      const invitedApplication = invitation
        ? (
            await candidateDatabaseOperation(() =>
              db
                .select({
                  id: cvApplications.id,
                  email: cvApplications.email,
                  trackingId: cvApplications.trackingId,
                  language: cvApplications.language,
                })
                .from(cvApplications)
                .where(eq(cvApplications.id, invitation.applicationId))
                .limit(1)
            )
          )[0]
        : null;
      if (
        invitation &&
        (!invitedApplication ||
          normalizeCandidateEmail(invitedApplication.email) !== email)
      ) {
        throw candidateRefusal(
          "BAD_REQUEST",
          "Cette invitation ne correspond pas à cette adresse email.",
          "candidate_invitation_email_mismatch"
        );
      }
      // EN-02: the account keeps the language of the invitation's application,
      // else the language of the access page. The activation email is written in
      // the language the candidate is reading, when the page sends it.
      const accountLanguage =
        invitedApplication?.language ?? input.language ?? "fr";
      const activationEmailLanguage = emailLanguageFor(
        input.language ?? accountLanguage
      );
      // MAIL-01: the per-IP cap counts only a registration that passed the
      // anti-bot and invitation checks, whether or not an email follows (SEC-05).
      try {
        await enforcePublicEmailIpRateLimit("candidateRegister", ipHash);
      } catch {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(email),
          category: "candidate_register_rate_limited",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw tooManyRequests(
          "Trop de tentatives. Veuillez réessayer plus tard."
        );
      }
      const matchingApplication =
        invitedApplication ??
        (
          await candidateDatabaseOperation(() =>
            db
              .select({
                id: cvApplications.id,
                trackingId: cvApplications.trackingId,
              })
              .from(cvApplications)
              .where(sql`lower(${cvApplications.email}) = ${email}`)
              .limit(1)
          )
        )[0] ??
        null;
      const matchingApplicationId = matchingApplication?.id ?? null;
      const existing = await candidateDatabaseOperation(() =>
        db
          .select()
          .from(candidateAccounts)
          .where(eq(candidateAccounts.email, email))
          .limit(1)
      );

      let candidateId: number | null = null;
      let previousVerificationState: {
        tokenHash: string | null;
        expiresAt: Date | null;
      } | null = null;
      if (existing[0]) {
        if (!existing[0].emailVerifiedAt && existing[0].status === "active") {
          const pending = existing[0];
          previousVerificationState = {
            tokenHash: pending.verificationTokenHash,
            expiresAt: pending.verificationExpiresAt,
          };
          // Nothing recorded before the proof of mailbox ownership may survive it:
          // the latest registration replaces identity and consents, any password
          // (including one stored before this fix) is discarded and every earlier
          // link, reset token or session of the pending account stops working.
          const updated = await candidateDatabaseOperation(() =>
            db
              .update(candidateAccounts)
              .set({
                firstName: input.firstName,
                lastName: input.lastName,
                passwordHash: createUnsetCandidatePasswordHash(),
                verificationTokenHash,
                verificationExpiresAt,
                passwordResetTokenHash: null,
                passwordResetExpiresAt: null,
                failedLoginCount: 0,
                lockedUntil: null,
                linkedApplicationId:
                  matchingApplicationId ?? pending.linkedApplicationId,
                termsAcceptedAt: now,
                documentConsentAt: now,
                language: accountLanguage,
                updatedAt: now,
              })
              .where(
                and(
                  eq(candidateAccounts.id, pending.id),
                  isNull(candidateAccounts.emailVerifiedAt),
                  eq(candidateAccounts.status, "active")
                )
              )
              .returning({ id: candidateAccounts.id })
          );
          if (updated[0]) {
            await candidateDatabaseOperation(() =>
              db
                .update(candidateSessions)
                .set({ revokedAt: now })
                .where(
                  and(
                    eq(candidateSessions.candidateId, pending.id),
                    isNull(candidateSessions.revokedAt)
                  )
                )
            );
            candidateId = pending.id;
          }
        }
      } else {
        const result = await candidateDatabaseOperation(() =>
          db
            .insert(candidateAccounts)
            .values({
              email,
              firstName: input.firstName,
              lastName: input.lastName,
              passwordHash: createUnsetCandidatePasswordHash(),
              verificationTokenHash,
              verificationExpiresAt,
              linkedApplicationId: matchingApplicationId,
              termsAcceptedAt: now,
              documentConsentAt: now,
              language: accountLanguage,
            })
            .onConflictDoNothing({ target: candidateAccounts.email })
            .returning({ id: candidateAccounts.id })
        );
        candidateId = result[0] ? Number(result[0].id) : null;
      }

      if (candidateId) {
        const verifyUrl = `${portalOrigin()}/candidate/verify?email=${encodeURIComponent(email)}&token=${encodeURIComponent(verificationToken)}`;
        try {
          const delivery = await sendCandidatePortalAccessEmail({
            to: email,
            firstName: input.firstName,
            kind: "verify",
            actionUrl: verifyUrl,
            applicationReference: matchingApplication?.trackingId,
            language: activationEmailLanguage,
            idempotencyKey: buildCandidatePortalAccessIdempotencyKey(
              "verify",
              verificationTokenHash
            ),
          });
          await recordCandidateActivationDelivery(
            db,
            matchingApplication,
            email,
            { status: "sent", providerEmailId: delivery.id, failureCode: null }
          );
          await logCandidateEmailDelivery({
            candidateId,
            category: "candidate_verification_delivery",
            outcome: "allowed",
            ipHash,
            providerMessageId: delivery.id,
          });
        } catch (error) {
          const failureCode = candidatePortalAccessEmailFailureCode(error);
          if (failureCode !== "delivery_exception") {
            await candidateDatabaseOperation(() =>
              db
                .update(candidateAccounts)
                .set({
                  verificationTokenHash:
                    previousVerificationState?.tokenHash ?? null,
                  verificationExpiresAt:
                    previousVerificationState?.expiresAt ?? null,
                })
                .where(
                  and(
                    eq(candidateAccounts.id, candidateId),
                    eq(
                      candidateAccounts.verificationTokenHash,
                      verificationTokenHash
                    )
                  )
                )
            );
          }
          await recordCandidateActivationDelivery(
            db,
            matchingApplication,
            email,
            { status: "failed", providerEmailId: null, failureCode }
          );
          logError("candidate_verification_email_failed", error);
          await logCandidateEmailDelivery({
            candidateId,
            category: "candidate_verification_delivery",
            outcome: "failed",
            failureCode,
            ipHash,
          });
        }
        await logSecurityEvent({
          actorKind: "candidate",
          actorReference: String(candidateId),
          category: "candidate_account_created",
          outcome: "allowed",
          ipHash,
        });
      }
      // Same answer and similar duration whether or not an email was sent (SEC-05).
      await waitForCandidateResponseFloor(startedAt);
      return { message: genericAccessMessage };
    }),

  resendVerification: publicProcedure
    .input(
      z
        .object({
          email: z.string().email().max(320),
          language: pageLanguageInput,
        })
        .merge(turnstileInput)
    )
    .mutation(async ({ input, ctx }) => {
      const startedAt = Date.now();
      const email = normalizeCandidateEmail(input.email);
      const ipHash = requestIpHash(ctx.req.headers);
      try {
        await enforcePersistentRateLimit({
          action: "candidate_verification_resend",
          subject: `${email}:${ipHash ?? "unknown"}`,
          maxAttempts: 4,
          windowMs: 60 * 60 * 1000,
          blockMs: 60 * 60 * 1000,
        });
      } catch {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(email),
          category: "candidate_verification_resend_rate_limited",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw tooManyRequests(
          "Trop de demandes. Veuillez réessayer plus tard."
        );
      }
      try {
        await verifyCandidateTurnstile({
          token: input.turnstileToken,
          remoteIp: candidateRequestIp(ctx.req.headers),
        });
      } catch {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(email),
          category: "candidate_verification_resend_turnstile",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw securityCheckRequired(
          "La vérification anti-bot doit être renouvelée avant de demander un lien."
        );
      }
      // MAIL-01: counted once the anti-bot check passed, whatever the account (SEC-05).
      try {
        await enforcePublicEmailIpRateLimit(
          "candidateVerificationResend",
          ipHash
        );
      } catch {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(email),
          category: "candidate_verification_resend_rate_limited",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw tooManyRequests(
          "Trop de demandes. Veuillez réessayer plus tard."
        );
      }
      const db = databaseOrThrow(await getDb());
      const candidate = (
        await db
          .select()
          .from(candidateAccounts)
          .where(
            and(
              eq(candidateAccounts.email, email),
              eq(candidateAccounts.status, "active")
            )
          )
          .limit(1)
      )[0];
      if (candidate && !candidate.emailVerifiedAt) {
        const application =
          (
            await db
              .select({
                id: cvApplications.id,
                trackingId: cvApplications.trackingId,
              })
              .from(cvApplications)
              .where(
                candidate.linkedApplicationId
                  ? eq(cvApplications.id, candidate.linkedApplicationId)
                  : sql`lower(${cvApplications.email}) = ${email}`
              )
              .limit(1)
          )[0] ?? null;
        const token = createCandidateToken();
        const tokenHash = hashCandidateToken(token, "verification");
        const expiresAt = new Date(Date.now() + CANDIDATE_TOKEN_MAX_AGE_MS);
        await db
          .update(candidateAccounts)
          .set({
            verificationTokenHash: tokenHash,
            verificationExpiresAt: expiresAt,
          })
          .where(eq(candidateAccounts.id, candidate.id));
        const verifyUrl = `${portalOrigin()}/candidate/verify?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`;
        try {
          const delivery = await sendCandidatePortalAccessEmail({
            to: email,
            firstName: candidate.firstName ?? "",
            kind: "verify",
            actionUrl: verifyUrl,
            applicationReference: application?.trackingId,
            // The language the candidate is reading, else the account's (EN-02).
            language: emailLanguageFor(input.language ?? candidate.language),
            idempotencyKey: buildCandidatePortalAccessIdempotencyKey(
              "verify",
              tokenHash
            ),
          });
          await recordCandidateActivationDelivery(db, application, email, {
            status: "sent",
            providerEmailId: delivery.id,
            failureCode: null,
          });
          await logSecurityEvent({
            actorKind: "candidate",
            actorReference: String(candidate.id),
            category: "candidate_verification_resent",
            outcome: "allowed",
            ipHash,
          });
        } catch (error) {
          const failureCode = candidatePortalAccessEmailFailureCode(error);
          if (failureCode !== "delivery_exception") {
            await db
              .update(candidateAccounts)
              .set({
                verificationTokenHash: candidate.verificationTokenHash,
                verificationExpiresAt: candidate.verificationExpiresAt,
              })
              .where(
                and(
                  eq(candidateAccounts.id, candidate.id),
                  eq(candidateAccounts.verificationTokenHash, tokenHash)
                )
              );
          }
          await recordCandidateActivationDelivery(db, application, email, {
            status: "failed",
            providerEmailId: null,
            failureCode,
          });
          logError("candidate_verification_resend_failed", error);
          await logSecurityEvent({
            actorKind: "candidate",
            actorReference: String(candidate.id),
            category: "candidate_verification_resent",
            outcome:
              failureCode === "delivery_exception" ? "allowed" : "failed",
            severity: failureCode === "delivery_exception" ? "info" : "warning",
            ipHash,
            metadata:
              failureCode === "delivery_exception"
                ? { deliveryStatus: "unknown" }
                : undefined,
          });
        }
      }
      await waitForCandidateResponseFloor(startedAt);
      return { message: genericAccessMessage };
    }),

  /**
   * Resolves an invitation link. An authentic invitation that has expired is
   * still answered (expired: true) so that the page can switch to the normal
   * sign-up with the email prefilled instead of blocking the candidate (CAND-11).
   */
  resolveInvitation: publicProcedure
    .input(z.object({ token: z.string().min(24).max(600) }))
    .query(async ({ input }) => {
      const invitation = inspectCandidateInvitationToken(input.token);
      if (!invitation)
        throw candidateRefusal(
          "BAD_REQUEST",
          "Cette invitation est invalide ou expirée.",
          "candidate_invitation_invalid"
        );
      const db = databaseOrThrow(await getDb());
      const application = (
        await db
          .select({
            email: cvApplications.email,
            firstName: cvApplications.firstName,
            lastName: cvApplications.lastName,
          })
          .from(cvApplications)
          .where(eq(cvApplications.id, invitation.applicationId))
          .limit(1)
      )[0];
      if (!application)
        throw candidateRefusal(
          "NOT_FOUND",
          "Cette candidature n’est plus disponible.",
          "candidate_invitation_invalid"
        );
      return { ...application, expired: invitation.expired };
    }),

  /** Lets the activation page check the emailed link and prefill the identity before the password step. */
  activationDetails: publicProcedure
    .input(activationLinkInput)
    .query(async ({ input }) => {
      const db = databaseOrThrow(await getDb());
      const candidate = await candidateDatabaseOperation(() =>
        findPendingActivation(db, input)
      );
      if (!candidate) throw invalidActivationLink();
      return {
        email: candidate.email,
        firstName: candidate.firstName ?? "",
        lastName: candidate.lastName ?? "",
      };
    }),

  /**
   * Proves ownership of the email address and sets the password in one step.
   * The link is consumed atomically; whatever password, reset token or session
   * the account had before is discarded (SEC-02 / CAND-16).
   */
  verifyEmail: publicProcedure
    .input(
      activationLinkInput.extend({
        password: passwordInput,
        firstName: singleLineText(z.string().min(1).max(120)).optional(),
        lastName: singleLineText(z.string().min(1).max(120)).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = databaseOrThrow(await getDb());
      const ipHash = requestIpHash(ctx.req.headers);
      const pending = await candidateDatabaseOperation(() =>
        findPendingActivation(db, input)
      );
      if (!pending) throw invalidActivationLink();
      // Validate the new password before consuming the link, so a refused password does not burn it.
      await assertAcceptableNewPassword(input.password);
      const passwordHash = await hashCandidatePassword(input.password);
      const now = new Date();
      const activated = await candidateDatabaseOperation(() =>
        db
          .update(candidateAccounts)
          .set({
            emailVerifiedAt: now,
            verificationTokenHash: null,
            verificationExpiresAt: null,
            passwordHash,
            passwordResetTokenHash: null,
            passwordResetExpiresAt: null,
            failedLoginCount: 0,
            lockedUntil: null,
            ...(input.firstName ? { firstName: input.firstName } : {}),
            ...(input.lastName ? { lastName: input.lastName } : {}),
            updatedAt: now,
          })
          .where(
            and(
              eq(candidateAccounts.id, pending.id),
              eq(
                candidateAccounts.verificationTokenHash,
                hashCandidateToken(input.token, "verification")
              ),
              gt(candidateAccounts.verificationExpiresAt, now),
              eq(candidateAccounts.status, "active"),
              isNull(candidateAccounts.emailVerifiedAt)
            )
          )
          .returning({ id: candidateAccounts.id })
      );
      if (!activated[0]) throw invalidActivationLink();
      await candidateDatabaseOperation(() =>
        db
          .update(candidateSessions)
          .set({ revokedAt: now })
          .where(
            and(
              eq(candidateSessions.candidateId, pending.id),
              isNull(candidateSessions.revokedAt)
            )
          )
      );
      await createCandidateSession(pending.id, ctx.req, ctx.res);
      await logCandidateAudit({
        candidateId: pending.id,
        action: "login",
        metadata: { method: "email_verification" },
      });
      await logSecurityEvent({
        actorKind: "candidate",
        actorReference: String(pending.id),
        category: "candidate_email_verified",
        outcome: "allowed",
        ipHash,
      });
      return { success: true };
    }),

  /**
   * Sign-in throttling (CAND-01 / CAND-12 / SEC-05 / SEC-06). Every counter is
   * updated atomically before the password is checked, so parallel requests
   * cannot bypass it, and none of them can lock a candidate out of their own
   * device:
   * - per network: CANDIDATE_LOGIN_POLICY.network (password spraying);
   * - per email + network: a short pause after a few attempts, cleared by a
   *   successful sign-in (a third party only blocks their own network);
   * - per email, all networks: past a threshold the anti-bot check becomes
   *   mandatory for this email instead of locking the account.
   * The answer and its timing do not depend on whether the account exists.
   */
  login: publicProcedure
    .input(
      genericAuthInput.extend({
        turnstileToken: z.string().min(20).max(4096).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = databaseOrThrow(await getDb());
      const email = normalizeCandidateEmail(input.email);
      const ipHash = requestIpHash(ctx.req.headers);
      const pairSubject = `${email}:${ipHash ?? "unknown"}`;
      let networkState;
      let pairState;
      let emailState;
      try {
        networkState = await recordPersistentRateLimitAttempt({
          ...CANDIDATE_LOGIN_POLICY.network,
          subject: ipHash ?? "unknown",
        });
        pairState = networkState.blocked
          ? null
          : await recordPersistentRateLimitAttempt({
              ...CANDIDATE_LOGIN_POLICY.emailNetwork,
              subject: pairSubject,
            });
        emailState =
          networkState.blocked || pairState?.blocked
            ? null
            : await recordPersistentRateLimitAttempt({
                ...CANDIDATE_LOGIN_POLICY.email,
                subject: email,
              });
      } catch (error) {
        logError("candidate_login_throttle_unavailable", error);
        throw candidateRefusal(
          "SERVICE_UNAVAILABLE",
          "La connexion est temporairement indisponible. Veuillez réessayer dans quelques instants.",
          "candidate_service_unavailable"
        );
      }
      if (networkState.blocked || pairState?.blocked) {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(email),
          category: "candidate_login_rate_limited",
          outcome: "blocked",
          severity: "warning",
          ipHash,
          metadata: {
            scope: networkState.blocked ? "network" : "email_network",
          },
        });
        throw candidateRefusal(
          "TOO_MANY_REQUESTS",
          "Trop de tentatives de connexion depuis cet appareil. Patientez 15 minutes ou réinitialisez votre mot de passe.",
          "candidate_login_rate_limited"
        );
      }
      if (emailState?.blocked) {
        const challengeError = candidateRefusal(
          "PRECONDITION_FAILED",
          "Pour votre sécurité, effectuez la vérification anti-bot avant de vous connecter.",
          "candidate_login_challenge_required"
        );
        if (emailState.newlyBlocked) {
          // Many attempts on one email from several networks: alert once per block.
          await logSecurityEvent({
            actorKind: "anonymous",
            actorReference: hashSecurityValue(email),
            category: "candidate_login_challenge_enabled",
            outcome: "alert",
            severity: "high",
            ipHash,
          });
        }
        if (!input.turnstileToken) throw challengeError;
        try {
          await verifyCandidateTurnstile({
            token: input.turnstileToken,
            remoteIp: candidateRequestIp(ctx.req.headers),
          });
        } catch {
          await logSecurityEvent({
            actorKind: "anonymous",
            actorReference: hashSecurityValue(email),
            category: "candidate_login_turnstile",
            outcome: "blocked",
            severity: "warning",
            ipHash,
          });
          throw challengeError;
        }
      }
      const candidate = (
        await db
          .select()
          .from(candidateAccounts)
          .where(eq(candidateAccounts.email, email))
          .limit(1)
      )[0];
      const genericError = candidateRefusal(
        "UNAUTHORIZED",
        "Email ou mot de passe incorrect.",
        "candidate_credentials_invalid"
      );
      const usable = Boolean(
        candidate && candidate.status === "active" && candidate.emailVerifiedAt
      );
      // The same scrypt derivations whether the account exists or not: unknown, pending and disabled accounts take as long as a wrong password.
      const valid = await verifyCandidatePasswordInConstantTime(
        input.password,
        usable ? candidate!.passwordHash : null
      );
      if (!usable || !valid) {
        if (usable) {
          // Monitoring counter only (no account-wide lock): single atomic increment.
          const counted = await db
            .update(candidateAccounts)
            .set({
              failedLoginCount: sql`${candidateAccounts.failedLoginCount} + 1`,
            })
            .where(eq(candidateAccounts.id, candidate!.id))
            .returning({
              failedLoginCount: candidateAccounts.failedLoginCount,
            });
          const failedLoginCount = Number(counted[0]?.failedLoginCount ?? 0);
          await logSecurityEvent({
            actorKind: "candidate",
            actorReference: String(candidate!.id),
            category: "candidate_login",
            outcome: "failed",
            severity:
              failedLoginCount > 0 && failedLoginCount % 10 === 0
                ? "high"
                : "warning",
            ipHash,
            metadata: { failedLoginCount },
          });
        } else {
          await logSecurityEvent({
            actorKind: "anonymous",
            actorReference: hashSecurityValue(email),
            category: "candidate_login",
            outcome: "failed",
            severity: "warning",
            ipHash,
          });
        }
        throw genericError;
      }
      const signedIn = candidate!;
      // INTL-12: a password hashed as typed before its NFKC normalisation is stored again in that form,
      // which then opens the account for every form NFKC folds to: never when that form is a breached
      // password (a full-width copy of one, which its ASCII form would then open), nor while the breach
      // list cannot be read. The old hash is kept, and the sign-in goes on.
      const rehashed =
        valid === "as_typed" &&
        !validateCandidatePassword(input.password) &&
        (await isSafeToRehash(input.password))
          ? { passwordHash: await hashCandidatePassword(input.password) }
          : {};
      await db
        .update(candidateAccounts)
        .set({
          failedLoginCount: 0,
          lockedUntil: null,
          lastLoginAt: new Date(),
          ...rehashed,
        })
        .where(eq(candidateAccounts.id, signedIn.id));
      await clearPersistentRateLimit({
        action: CANDIDATE_LOGIN_POLICY.emailNetwork.action,
        subject: pairSubject,
      });
      await clearPersistentRateLimit({
        action: CANDIDATE_LOGIN_POLICY.email.action,
        subject: email,
      });
      await createCandidateSession(signedIn.id, ctx.req, ctx.res);
      await logCandidateAudit({
        candidateId: signedIn.id,
        action: "login",
        metadata: { method: "password" },
      });
      await logSecurityEvent({
        actorKind: "candidate",
        actorReference: String(signedIn.id),
        category: "candidate_login",
        outcome: "allowed",
        ipHash,
      });
      return { success: true };
    }),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    const candidate = await getCandidateSession(ctx.req);
    const db = await getDb();
    const token = candidateCookieToken(ctx.req);
    if (candidate && db && token) {
      await db
        .update(candidateSessions)
        .set({ revokedAt: new Date() })
        .where(
          eq(candidateSessions.tokenHash, hashCandidateToken(token, "session"))
        );
      await logCandidateAudit({ candidateId: candidate.id, action: "logout" });
    }
    ctx.res.clearCookie(CANDIDATE_SESSION_COOKIE, {
      ...candidateSessionCookieOptions(getRequestProtocol(ctx.req)),
      maxAge: -1,
    });
    return { success: true };
  }),

  requestPasswordReset: publicProcedure
    .input(
      z.object({
        email: z.string().email().max(320),
        turnstileToken: z.string().min(20).max(4096),
        language: pageLanguageInput,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const startedAt = Date.now();
      const email = normalizeCandidateEmail(input.email);
      const ipHash = requestIpHash(ctx.req.headers);
      try {
        await enforcePersistentRateLimit({
          action: "candidate_password_reset",
          subject: `${email}:${ipHash ?? "unknown"}`,
          maxAttempts: 4,
          windowMs: 60 * 60 * 1000,
          blockMs: 60 * 60 * 1000,
        });
      } catch {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(email),
          category: "candidate_password_reset_rate_limited",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw tooManyRequests(
          "Trop de demandes. Veuillez réessayer plus tard."
        );
      }
      try {
        await verifyCandidateTurnstile({
          token: input.turnstileToken,
          remoteIp: candidateRequestIp(ctx.req.headers),
        });
      } catch {
        await logSecurityEvent({
          actorKind: "anonymous",
          actorReference: hashSecurityValue(email),
          category: "candidate_password_reset_turnstile",
          outcome: "blocked",
          severity: "warning",
          ipHash,
        });
        throw securityCheckRequired(
          "La vérification anti-bot doit être renouvelée avant de demander un lien."
        );
      }
      const db = databaseOrThrow(await getDb());
      const candidate = (
        await db
          .select()
          .from(candidateAccounts)
          .where(
            and(
              eq(candidateAccounts.email, email),
              eq(candidateAccounts.status, "active")
            )
          )
          .limit(1)
      )[0];
      if (candidate?.emailVerifiedAt) {
        const token = createCandidateToken();
        const tokenHash = hashCandidateToken(token, "reset");
        await db
          .update(candidateAccounts)
          .set({
            passwordResetTokenHash: tokenHash,
            passwordResetExpiresAt: new Date(
              Date.now() + CANDIDATE_TOKEN_MAX_AGE_MS
            ),
          })
          .where(eq(candidateAccounts.id, candidate.id));
        const resetUrl = `${portalOrigin()}/candidate/reset-password?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`;
        try {
          const delivery = await sendCandidatePortalAccessEmail({
            to: email,
            firstName: candidate.firstName ?? "",
            kind: "reset",
            actionUrl: resetUrl,
            // The language the candidate is reading, else the account's (EN-02).
            language: emailLanguageFor(input.language ?? candidate.language),
            idempotencyKey: buildCandidatePortalAccessIdempotencyKey(
              "reset",
              tokenHash
            ),
          });
          await logCandidateEmailDelivery({
            candidateId: candidate.id,
            category: "candidate_password_reset_delivery",
            outcome: "allowed",
            ipHash,
            providerMessageId: delivery.id,
          });
        } catch (error) {
          const failureCode = candidatePortalAccessEmailFailureCode(error);
          if (failureCode !== "delivery_exception") {
            await db
              .update(candidateAccounts)
              .set({
                passwordResetTokenHash: candidate.passwordResetTokenHash,
                passwordResetExpiresAt: candidate.passwordResetExpiresAt,
              })
              .where(
                and(
                  eq(candidateAccounts.id, candidate.id),
                  eq(candidateAccounts.passwordResetTokenHash, tokenHash)
                )
              );
          }
          logError("candidate_reset_email_failed", error);
          await logCandidateEmailDelivery({
            candidateId: candidate.id,
            category: "candidate_password_reset_delivery",
            outcome: "failed",
            failureCode,
            ipHash,
          });
        }
        await logSecurityEvent({
          actorKind: "candidate",
          actorReference: String(candidate.id),
          category: "candidate_password_reset_requested",
          outcome: "allowed",
          ipHash,
        });
      }
      await waitForCandidateResponseFloor(startedAt);
      return { message: genericAccessMessage };
    }),

  resetPassword: publicProcedure
    .input(
      z.object({
        email: z.string().email().max(320),
        token: z.string().min(20).max(200),
        password: passwordInput,
      })
    )
    .mutation(async ({ input, ctx }) => {
      // Length and known-breach checks (assertAcceptableNewPassword) run before any change.
      await assertAcceptableNewPassword(input.password);
      const db = databaseOrThrow(await getDb());
      const candidate = (
        await db
          .select()
          .from(candidateAccounts)
          .where(
            and(
              eq(candidateAccounts.email, normalizeCandidateEmail(input.email)),
              eq(
                candidateAccounts.passwordResetTokenHash,
                hashCandidateToken(input.token, "reset")
              ),
              gt(candidateAccounts.passwordResetExpiresAt, new Date()),
              eq(candidateAccounts.status, "active")
            )
          )
          .limit(1)
      )[0];
      if (!candidate)
        throw candidateRefusal(
          "BAD_REQUEST",
          "Ce lien de réinitialisation est invalide ou expiré.",
          "candidate_reset_link_invalid"
        );
      await db
        .update(candidateAccounts)
        .set({
          passwordHash: await hashCandidatePassword(input.password),
          passwordResetTokenHash: null,
          passwordResetExpiresAt: null,
          failedLoginCount: 0,
          lockedUntil: null,
        })
        .where(eq(candidateAccounts.id, candidate.id));
      await db
        .update(candidateSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(candidateSessions.candidateId, candidate.id),
            isNull(candidateSessions.revokedAt)
          )
        );
      await createCandidateSession(candidate.id, ctx.req, ctx.res);
      await logCandidateAudit({
        candidateId: candidate.id,
        action: "login",
        metadata: { method: "password_reset" },
      });
      return { success: true };
    }),

  me: publicProcedure.query(async ({ ctx }) => {
    const candidate = await getCandidateSession(ctx.req);
    if (!candidate) return null;
    return {
      id: candidate.id,
      email: candidate.email,
      firstName: candidate.firstName,
      lastName: candidate.lastName,
      emailVerifiedAt: candidate.emailVerifiedAt,
      linkedApplicationId: candidate.linkedApplicationId,
      documentConsentAt: candidate.documentConsentAt,
    };
  }),

  sessions: publicProcedure.query(async ({ ctx }) => {
    const candidate = await requireCandidateSession(ctx.req);
    const db = databaseOrThrow(await getDb());
    const currentToken = candidateCookieToken(ctx.req);
    const currentTokenHash = currentToken
      ? hashCandidateToken(currentToken, "session")
      : null;
    const sessions = await db
      .select({
        id: candidateSessions.id,
        deviceLabel: candidateSessions.deviceLabel,
        createdAt: candidateSessions.createdAt,
        lastSeenAt: candidateSessions.lastSeenAt,
        expiresAt: candidateSessions.expiresAt,
        tokenHash: candidateSessions.tokenHash,
      })
      .from(candidateSessions)
      .where(
        and(
          eq(candidateSessions.candidateId, candidate.id),
          isNull(candidateSessions.revokedAt),
          gt(candidateSessions.expiresAt, new Date())
        )
      )
      .orderBy(desc(candidateSessions.lastSeenAt));
    return sessions.map(({ tokenHash, ...session }) => ({
      ...session,
      deviceLabel: readableCandidateDeviceLabel(session.deviceLabel),
      current: tokenHash === currentTokenHash,
    }));
  }),

  revokeSession: publicProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const candidate = await requireCandidateSession(ctx.req);
      const db = databaseOrThrow(await getDb());
      const session = (
        await db
          .select()
          .from(candidateSessions)
          .where(
            and(
              eq(candidateSessions.id, input.id),
              eq(candidateSessions.candidateId, candidate.id),
              isNull(candidateSessions.revokedAt)
            )
          )
          .limit(1)
      )[0];
      if (!session)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Session introuvable.",
        });
      await db
        .update(candidateSessions)
        .set({ revokedAt: new Date() })
        .where(eq(candidateSessions.id, session.id));
      const currentToken = candidateCookieToken(ctx.req);
      if (
        currentToken &&
        session.tokenHash === hashCandidateToken(currentToken, "session")
      )
        ctx.res.clearCookie(CANDIDATE_SESSION_COOKIE, {
          ...candidateSessionCookieOptions(getRequestProtocol(ctx.req)),
          maxAge: -1,
        });
      await logSecurityEvent({
        actorKind: "candidate",
        actorReference: String(candidate.id),
        category: "candidate_session_revoked",
        outcome: "allowed",
        ipHash: requestIpHash(ctx.req.headers),
      });
      return { success: true };
    }),

  revokeAllSessions: publicProcedure.mutation(async ({ ctx }) => {
    const candidate = await requireCandidateSession(ctx.req);
    const db = databaseOrThrow(await getDb());
    await db
      .update(candidateSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(candidateSessions.candidateId, candidate.id),
          isNull(candidateSessions.revokedAt)
        )
      );
    ctx.res.clearCookie(CANDIDATE_SESSION_COOKIE, {
      ...candidateSessionCookieOptions(getRequestProtocol(ctx.req)),
      maxAge: -1,
    });
    await logSecurityEvent({
      actorKind: "candidate",
      actorReference: String(candidate.id),
      category: "candidate_sessions_revoked_all",
      outcome: "allowed",
      ipHash: requestIpHash(ctx.req.headers),
    });
    return { success: true };
  }),

  /**
   * The candidate sees their files and the review status only. The internal
   * review note and the AI summary, confidence and flags are for the team and
   * are never returned here (CAND-20); they remain available to the owner for
   * a GDPR access request. Files are downloaded through the decrypting route
   * GET /api/candidate/documents/:id/download (CAND-17).
   */
  documents: publicProcedure.query(async ({ ctx }) => {
    const candidate = await requireCandidateSession(ctx.req);
    const db = databaseOrThrow(await getDb());
    const documents = await db
      .select({
        id: candidateDocuments.id,
        category: candidateDocuments.category,
        categoryOtherLabel: candidateDocuments.categoryOtherLabel,
        originalName: candidateDocuments.originalName,
        mimeType: candidateDocuments.mimeType,
        sizeBytes: candidateDocuments.sizeBytes,
        status: candidateDocuments.status,
        reviewedAt: candidateDocuments.reviewedAt,
        createdAt: candidateDocuments.createdAt,
      })
      .from(candidateDocuments)
      .where(eq(candidateDocuments.candidateId, candidate.id))
      .orderBy(desc(candidateDocuments.createdAt));
    return documents;
  }),
});
