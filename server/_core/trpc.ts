import { NOT_ADMIN_ERR_MSG, UNAUTHED_ERR_MSG } from "@shared/const";
import { randomUUID } from "node:crypto";
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { z } from "zod";
import type { TrpcContext } from "./context";
import { logError, runWithRequestLog } from "./logError";
import { isAdminMfaVerified } from "../adminMfa";
import {
  CHECK_VIOLATION,
  FOREIGN_KEY_VIOLATION,
  postgresConstraintName,
  UNIQUE_VIOLATION,
} from "../databaseConstraints";
import { postgresErrorCode } from "../languageColumns";
import type { DatabaseRefusalReason } from "@shared/databaseRefusalReasons";
import {
  TEXT_INPUT_REFUSAL_MESSAGES,
  textInputRefusalReason,
} from "@shared/textInput";

export const GENERIC_INTERNAL_ERROR_MESSAGE =
  "Une erreur interne est survenue. Veuillez réessayer dans quelques instants.";

// Generic server messages, in French like GENERIC_INTERNAL_ERROR_MESSAGE, for
// refusals no procedure answers itself (reasons duplicate_record,
// related_record_invalid and value_not_allowed, shared/databaseRefusalReasons.ts):
// a public page in another language shows its own generic message for a
// reason it does not know, the mission screen its translation, the rest of
// the admin this one.
export const DATABASE_DUPLICATE_MESSAGE =
  "Cet enregistrement existe déjà : rechargez la page pour voir son état actuel.";
export const DATABASE_REFERENCE_MESSAGE =
  "Cette opération vise un élément qui n’existe plus, ou qui est encore utilisé ailleurs : rechargez la page, puis réessayez.";
export const DATABASE_VALUE_MESSAGE =
  "Cette valeur n’est pas acceptée pour cet enregistrement : rien n’a été modifié. Rechargez la page, puis réessayez.";

/**
 * Message of an input refused by validation when no issue carries a message
 * of the schema's own (D3-01): never the validation's JSON, nor zod's
 * English defaults.
 */
export const INVALID_INPUT_MESSAGE =
  "Saisie refusée : un champ n’a pas la forme ou la valeur attendue. Vérifiez le formulaire, puis réessayez.";

type ValidationIssue = { code?: unknown; message?: unknown };

/**
 * Whether an issue's message is the one zod writes by default, in the locale
 * it is configured with (English): recomputed from the issue itself. For
 * `invalid_type`, the default ends with the type of the value received,
 * which a finished issue no longer carries: the text up to it is compared.
 */
function isDefaultIssueMessage(issue: ValidationIssue, message: string) {
  const localeError = z.config().localeError;
  if (typeof issue.code !== "string" || !localeError) return true;
  const answer = localeError(issue as Parameters<typeof localeError>[0]);
  const fallback = typeof answer === "string" ? answer : answer?.message;
  if (!fallback) return true;
  if (issue.code !== "invalid_type") return message === fallback;
  const received = fallback.lastIndexOf(",");
  return received > 0 && message.startsWith(fallback.slice(0, received));
}

/**
 * The message of an input refused by validation (a ZodError cause, or the
 * issues of another standard schema) that no stable text-input reason
 * covers (D3-01): the first issue whose message the schema wrote itself
 * (« Référence invalide. », in French like every message of the site),
 * otherwise INVALID_INPUT_MESSAGE; null when the cause is no such refusal.
 */
export function validationRefusalMessage(cause: unknown): string | null {
  const issues =
    cause && typeof cause === "object"
      ? (cause as { issues?: unknown }).issues
      : undefined;
  if (!Array.isArray(issues)) return null;
  for (const issue of issues as unknown[]) {
    if (!issue || typeof issue !== "object") continue;
    const { message } = issue as ValidationIssue;
    if (
      typeof message === "string" &&
      message.trim() !== "" &&
      !isDefaultIssueMessage(issue as ValidationIssue, message)
    )
      return message;
  }
  return INVALID_INPUT_MESSAGE;
}

/** A schema key, as a field name: never a value typed in the form. */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** At most this many field names in `data.fields`. */
const MAX_REFUSED_FIELDS = 20;

/**
 * The fields an input refused by validation names: the first segment of each
 * issue's path, when it is a schema key (termsAccepted, invitationToken…),
 * never a value. Sent as `data.fields`, a stable reason for a page in another
 * language to show its own notice, now that the message is no longer the
 * validation's JSON (D3-01). Empty when the cause is no such refusal.
 */
export function validationRefusalFields(cause: unknown): string[] {
  const issues =
    cause && typeof cause === "object"
      ? (cause as { issues?: unknown }).issues
      : undefined;
  if (!Array.isArray(issues)) return [];
  const fields = new Set<string>();
  for (const issue of issues as unknown[]) {
    const path =
      issue && typeof issue === "object"
        ? (issue as { path?: unknown }).path
        : undefined;
    const field = Array.isArray(path) ? (path as unknown[])[0] : undefined;
    if (typeof field === "string" && FIELD_NAME.test(field)) fields.add(field);
    if (fields.size === MAX_REFUSED_FIELDS) break;
  }
  return [...fields];
}

/**
 * Stable, language-neutral reason of a deliberate refusal (EN-06), passed as
 * the `cause` of a TRPCError and sent to the client as `data.reason`: the page
 * shows its own translation, the French message stays for any other client.
 * `date` (YYYY-MM-DD), sent as `data.date`, is the day the refusal names, for
 * the page to write it in its language.
 */
export class PublicErrorReason extends Error {
  constructor(
    readonly reason: string,
    readonly date?: string
  ) {
    super(reason);
    this.name = "PublicErrorReason";
  }
}

type ErrorShapeWithReason<TShape extends { data: object }> = TShape & {
  data: TShape["data"] & { reason?: string; date?: string; fields?: string[] };
};

/** Short reference of an unexpected error, given to the caller and logged with the error. */
export function internalErrorReference(): string {
  return randomUUID().slice(0, 8);
}

/**
 * Unexpected errors (anything that is not a deliberate TRPCError: database,
 * provider, programming errors) reach the client as a generic French message
 * with a short reference; the original is only logged on the server. tRPC
 * wraps such errors as INTERNAL_SERVER_ERROR with the original as `cause`;
 * deliberate TRPCErrors carry no cause and keep their message, or a
 * PublicErrorReason cause whose reason is added to the data. An input refused
 * by validation (BAD_REQUEST with the issues as cause) gets the message of its
 * stable text-input reason, otherwise validationRefusalMessage, with the
 * fields it names (validationRefusalFields).
 */
export function formatTrpcErrorShape<
  TShape extends { message: string; data: { code: string; stack?: string } },
>(
  shape: TShape,
  error: { code: string; cause?: unknown },
  reference: () => string = internalErrorReference,
  req?: TrpcContext["req"]
): ErrorShapeWithReason<TShape> {
  if (error.cause instanceof PublicErrorReason)
    return {
      ...shape,
      data: {
        ...shape.data,
        reason: error.cause.reason,
        ...(error.cause.date ? { date: error.cause.date } : {}),
      },
    };
  // INTL-05: a field refused for its characters (shared/textInput.ts), by its stable reason rather than the validation's JSON;
  // PUB-2: likewise an email address the page's rule refuses, or a field too long.
  const inputRefusal =
    error.code === "BAD_REQUEST" ? textInputRefusalReason(error.cause) : null;
  if (inputRefusal)
    return {
      ...shape,
      message: TEXT_INPUT_REFUSAL_MESSAGES[inputRefusal],
      data: { ...shape.data, reason: inputRefusal },
    };
  // D3-01: any other validation refusal, by the schema's own message or a generic one, never its JSON;
  // the fields it names go with it, for a page to translate the refusal.
  const validationMessage =
    error.code === "BAD_REQUEST" ? validationRefusalMessage(error.cause) : null;
  if (validationMessage) {
    const fields = validationRefusalFields(error.cause);
    return {
      ...shape,
      message: validationMessage,
      ...(fields.length > 0 ? { data: { ...shape.data, fields } } : {}),
    };
  }
  if (error.code !== "INTERNAL_SERVER_ERROR" || error.cause === undefined)
    return shape as ErrorShapeWithReason<TShape>;
  const ref = reference();
  logError("[tRPC] Internal error", error.cause, { ref, req });
  return {
    ...shape,
    message: `${GENERIC_INTERNAL_ERROR_MESSAGE} (réf. ${ref})`,
    data: { ...shape.data, stack: undefined },
  };
}

/**
 * A write refused by a database constraint the procedure did not handle
 * itself (DATA-01): a duplicate (23505), a row missing or still referenced
 * (23503) or a value a CHECK refuses (23514, a status outside its list) is a
 * refusal with a stable reason, not an internal error. Only errors tRPC
 * wrapped (thrown by the database) are concerned: a deliberate TRPCError,
 * even INTERNAL_SERVER_ERROR, has no database cause and is kept.
 */
export function databaseConstraintRefusal(error: TRPCError): TRPCError | null {
  if (error.code !== "INTERNAL_SERVER_ERROR") return null;
  const code = postgresErrorCode(error.cause);
  if (
    code !== UNIQUE_VIOLATION &&
    code !== FOREIGN_KEY_VIOLATION &&
    code !== CHECK_VIOLATION
  )
    return null;
  // The constraint's name only: the error's detail holds the row's values.
  console.warn(
    `[tRPC] Database constraint refusal ${code}`,
    postgresConstraintName(error.cause) ?? ""
  );
  if (code === UNIQUE_VIOLATION)
    return new TRPCError({
      code: "CONFLICT",
      message: DATABASE_DUPLICATE_MESSAGE,
      cause: new PublicErrorReason(
        "duplicate_record" satisfies DatabaseRefusalReason
      ),
    });
  return code === FOREIGN_KEY_VIOLATION
    ? new TRPCError({
        code: "BAD_REQUEST",
        message: DATABASE_REFERENCE_MESSAGE,
        cause: new PublicErrorReason(
          "related_record_invalid" satisfies DatabaseRefusalReason
        ),
      })
    : new TRPCError({
        code: "BAD_REQUEST",
        message: DATABASE_VALUE_MESSAGE,
        cause: new PublicErrorReason(
          "value_not_allowed" satisfies DatabaseRefusalReason
        ),
      });
}

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  errorFormatter: ({ shape, error, ctx }) =>
    formatTrpcErrorShape(shape, error, internalErrorReference, ctx?.req),
});

// The lines logged during a call carry its request's x-vercel-id (EXPL-11).
const requestLog = t.middleware(({ ctx, next }) =>
  runWithRequestLog(ctx.req, () => next())
);

const databaseConstraintRefusals = t.middleware(async ({ next }) => {
  const result = await next();
  const refusal = result.ok ? null : databaseConstraintRefusal(result.error);
  if (refusal) throw refusal;
  return result;
});

const procedure = t.procedure.use(requestLog).use(databaseConstraintRefusals);

export const router = t.router;
export const publicProcedure = procedure;

const requireUser = t.middleware(async opts => {
  const { ctx, next } = opts;

  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }

  return next({
    ctx: {
      ...ctx,
      user: ctx.user,
    },
  });
});

export const protectedProcedure = procedure.use(requireUser);

export const adminProcedure = procedure.use(
  t.middleware(async opts => {
    const { ctx, next } = opts;

    if (!ctx.user || ctx.user.role !== "admin") {
      throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }

    if (!(await isAdminMfaVerified(ctx.req, ctx.user.openId))) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Validation de sécurité administrateur requise (10003)",
      });
    }

    return next({
      ctx: {
        ...ctx,
        user: ctx.user,
      },
    });
  })
);
