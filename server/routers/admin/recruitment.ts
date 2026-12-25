import { RECRUITMENT_EXPORT_MAX_CANDIDATES } from "../../../shared/recruitmentExportLimits";
import { adminProcedure, router } from "../../_core/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { getDb } from "../../db";
import {
  candidateAccounts,
  cvApplications,
  cvGoogleDriveExportJobs,
  recruitmentMatchProfiles,
  clientBriefs,
  recruitmentCampaigns,
  recruitmentCampaignRecipients,
  recruitmentEmailEvents,
  recruitmentFollowUpTasks,
} from "../../../drizzle/schema";
import { storageGetSignedUrl } from "../../storage";
import { logError } from "../../_core/logError";
import {
  canAdminDownloadCv,
  CV_DOWNLOAD_UNAVAILABLE_MESSAGE,
} from "../../recruitmentDownloadPolicy";
import { eq, and, or, sql, desc, inArray, isNull, ne } from "drizzle-orm";
import {
  buildRecruitmentTemplateEmail,
  sendRecruitmentTemplateEmail,
  type RecruitmentEmailLanguage,
  type RecruitmentEmailTemplate,
} from "../../_core/notifications";
import {
  logRecruitmentAction,
  matchesRecruitmentProfile,
  parseRecruitmentJsonArray,
  RECRUITMENT_PROFILE_SCAN_LIMIT,
  recordWithRecruitmentAudit,
  recruitmentAuditInsert,
  traceRecruitmentActionDone,
} from "../../recruitmentAudit";
import { analysedLanguageNames } from "../../clientBriefMatching";
import {
  certificationFactLabel,
  recruitmentFactLabel,
  type RecruitmentFact,
} from "../../../shared/recruitmentFactOrigins";
import { recruitmentApplicationStatusLabel } from "../../../shared/recruitmentApplicationStatuses";
import { PARIS_TIME_ZONE } from "../../../shared/parisTime";
import { googleDriveExportStatus } from "../../googleDriveExport";
import {
  candidatePortalAccountMatchesApplication,
  resolveCandidatePortalActivationDelivery,
  resolveCandidatePortalInvitationDelivery,
  resolveCvConfirmationDelivery,
  retryCvConfirmationEmail,
} from "../../recruitmentEmailTrace";
import {
  AI_ANALYSIS_BILLING_UNAVAILABLE_ERROR,
  MANUAL_REVIEW_FALLBACK_MODEL,
  RECRUITMENT_ANALYSIS_PROMPT_VERSION,
} from "../../recruitmentAnalysis";
import {
  adminFilterContains,
  adminSearchCondition,
  adminSearchInput,
} from "../../adminSearch";
import {
  addressNotWithdrawnSinceApplied,
  verifiedRecruitmentScore,
  scoreAtLeastOrUnavailable,
  verifiedScoreFirst,
  openShortlist,
  certificationFactsByApplication,
  languageFactsByApplication,
  certificationFilterCondition,
  languageFilterCondition,
  verifiedNormalizedLanguages,
} from "./recruitmentShared";
import { adminRecruitmentPoolRouter } from "./recruitmentPool";
import {
  adminRecruitmentCampaignsRouter,
  adminRecruitmentOfferTemplatesRouter,
} from "./recruitmentCampaigns";
import {
  adminRecruitmentCandidateRouter,
  adminRecruitmentFollowUpsRouter,
} from "./recruitmentCandidate";

const CV_APPLICATION_STATUSES = [
  "new",
  "reviewing",
  "shortlisted",
  "placed",
  "rejected",
  "archived",
] as const;

/** An individual email of the composer: its candidate, template, language and free request. */
const templateEmailInput = z.object({
  id: z.number(),
  template: z.enum(["profile_interest", "additional_information"]),
  language: z.enum(["fr", "en"]).optional().default("fr"),
  customRequest: z.string().trim().max(3000).optional(),
});

/** The first name and reference an individual email greets and quotes (MAIL-13). */
async function templateEmailApplication(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database connection failed");
  const [application] = await db
    .select({
      firstName: cvApplications.firstName,
      trackingId: cvApplications.trackingId,
    })
    .from(cvApplications)
    .where(eq(cvApplications.id, id))
    .limit(1);
  if (!application)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Candidature introuvable",
    });
  return application;
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  const protectedText = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${protectedText.replace(/"/g, '""')}"`;
}

/** A list stored as JSON (target countries) as a CSV cell reads it: « Émirats arabes unis ; Qatar ». Free text stays as typed. */
function csvListCell(value: string | null) {
  return value?.trim().startsWith("[")
    ? parseRecruitmentJsonArray(value).join(" ; ")
    : value;
}

/**
 * A value made of digits and of the signs a phone number is typed with: spaces, . , - / ( ) +, and the minus sign
 * (U+2212) a word processor or a PDF puts for « - ».
 */
const DIGITS_AND_PHONE_SIGNS = /^[\d\s.,\-\u2212/()+]+$/;

/**
 * The decimal and group signs of English, French and German. In French, Calc groups with a space or a no-break
 * space, not with two of them nor with a tab (« 0612  345 678 » is text); the narrow no-break space, with which
 * Calc does not group, is kept too, as other spreadsheets in French group with it.
 */
const SPREADSHEET_LOCALES = [
  { decimal: String.raw`\.`, group: "," },
  { decimal: ",", group: "[ \u00a0\u202f]" },
  { decimal: ",", group: String.raw`\.` },
] as const;

/**
 * A number as Calc reads it in a locale: a first group of any length, then groups of three (« 0034 612 345 678 »,
 * « 0612,345,678 », « 671.234.567 »), then its decimals, a decimal sign alone or digits after it, groups of three
 * after them or not (« 0612345678, », « 0612345678,5 », « 0526296404,96 999 180 »); or decimals alone
 * (« ,0612345678 »). A sign or a space just after the decimal sign makes text (« 0612345678, 913 »,
 * « 0612345678,,802 »).
 */
function spreadsheetNumber({
  decimal,
  group,
}: (typeof SPREADSHEET_LOCALES)[number]) {
  return String.raw`(?:\d+(?:${group}\d{3})*(?:${decimal}(?:\d+(?:${group}\d{3})*)?)?|${decimal}\d+)`;
}

/** A number Calc reads, or a fraction: alone, in parentheses, a negative number (« (0612345678) »), or a sign after it (« 0612345678- »). */
function spreadsheetValue(body: string) {
  return new RegExp(String.raw`^(?:\(${body}\)|${body}[-+]?)$`);
}

const SPREADSHEET_NUMBERS = SPREADSHEET_LOCALES.map(locale =>
  spreadsheetValue(spreadsheetNumber(locale))
);

/** After a sign in first place, which the export never writes as typed (csvCell puts it behind an apostrophe): a number, any signs around it. */
const SPREADSHEET_SIGNED_NUMBERS = SPREADSHEET_LOCALES.map(
  locale => new RegExp(String.raw`^[+\-(]*${spreadsheetNumber(locale)}[+\-)]*$`)
);

/**
 * A fraction as Calc reads it: after an integer, spaces or no-break spaces between them, its denominator not zero
 * (« 0612 34/56 », « 0661 234567 / 91 », « 0033 612345678/0612348024 »), or alone, with exactly one group of three
 * in one of the three locales (« 126,465/103 », « 126.465/103 », « 1036 668/0 »). A decimal sign makes text
 * (« 06.12.34.56.78/79 », « 0661.234567/91 »), and so do groups after an integer (« 0471 234 567/91 »).
 */
const SPREADSHEET_FRACTIONS = [
  spreadsheetValue(String.raw`\d+[ \u00a0\u202f]+\d+\s*\/\s*\d*[1-9]\d*`),
  ...SPREADSHEET_LOCALES.map(({ group }) =>
    spreadsheetValue(String.raw`\d+${group}\d{3}\s*\/\s*\d+`)
  ),
];

/** The most digits of the year Excel reads after a month alone (« 5/2020 », « 2020-06 »). */
const SPREADSHEET_MONTH_YEAR_DIGITS = 4;

/** Whether a month and a day, if any, of one or two digits each, could be those of a date. */
function monthAndDay(month: string, day?: string) {
  return (
    month.length <= 2 &&
    Number(month) >= 1 &&
    Number(month) <= 12 &&
    (day === undefined ||
      (day.length <= 2 && Number(day) >= 1 && Number(day) <= 31))
  );
}

/**
 * The dates a spreadsheet reads, each with whether its parts could be those of a date (monthAndDay), as Calc reads
 * them in English, French and German: no space between two parts, no parenthesis, and a sign or a punctuation mark
 * only where Calc reads one (« 28.12.34 172 », « 28 - 12 - 34 », « (28.12.34) », « 28.12.34, », « -28.12.34 » are
 * text). Measured in LibreOffice Calc 24.2 (1033, 1036, 1031, special numbers detected or not, ADM-26), Excel's
 * own forms added where they need neither sign nor space.
 */
const SPREADSHEET_DATES: {
  date: RegExp;
  read: (parts: string[]) => boolean;
}[] = [
  // A day and a month in either order, then a year of six digits at most, negative or not, the same sign between them
  // (« 28.12.34 », « 28-12-34 », « 12/28/34 », « 6/8/-72 », « 12/06/002020 »).
  {
    date: /^(\d{1,2})([-/.])(\d{1,2})\2-?\d{1,6}$/,
    read: ([first, , second]) =>
      monthAndDay(first!, second) || monthAndDay(second!, first),
  },
  // A year of two to six digits first, between « - » only (« 41-11-09 », « 2034-12-28 »; « 41.11.09 » and « 41/11/09 »
  // are text), a sign before a year of four digits or more (« -2034-12-28 »), and after it one of « - . / », a space
  // before it or not, a « , », or « .- » or « ,- » (« 41-11-09- », « 41-11-09 . », « 41-11-09, »).
  {
    date: /^(?:[-+]\d{4,6}|\d{2,6})-(\d{1,2})-(\d{1,2})(?:\s*[-./]|,|[.,]-)?$/,
    read: ([month, day]) => monthAndDay(month!, day),
  },
  // Excel's year of four digits first, between « / » or « . » (« 2034/12/28 »).
  {
    date: /^\d{4}([/.])(\d{1,2})\1(\d{1,2})$/,
    read: ([, month, day]) => monthAndDay(month!, day),
  },
  // A day and a month between « / », in either order, after a decimal sign or not (« 12/06 », « .12/06 », « ,28/12 »).
  {
    date: /^[.,]?(\d{1,2})\/(\d{1,2})$/,
    read: ([first, second]) =>
      monthAndDay(first!, second) || monthAndDay(second!, first),
  },
  // A day and a month that a « . » ends, as German writes them, after a « , » or not (« 28.12. », « ,1.2. »).
  {
    date: /^,?(\d{1,2})\.(\d{1,2})\.$/,
    read: ([day, month]) => monthAndDay(month!, day),
  },
  // Excel's day and month alone (« 1-2 », « 12.06 ») and month and year of four digits at most (« 5/2020 », « 2020-06 »).
  {
    date: /^(\d{1,4})[-/.](\d{1,4})$/,
    read: ([first, second]) =>
      monthAndDay(first!, second) ||
      monthAndDay(second!, first) ||
      (monthAndDay(first!) &&
        second!.length <= SPREADSHEET_MONTH_YEAR_DIGITS) ||
      (first!.length <= SPREADSHEET_MONTH_YEAR_DIGITS && monthAndDay(second!)),
  },
];

/** A number in scientific notation (« 6E12 »). */
const SPREADSHEET_SCIENTIFIC = /^\d+(?:[.,]\d+)?[eE][+-]?\d+$/;

/**
 * Whether a spreadsheet opening the file (Calc or Excel, in English, French or German) reads a value of digits and
 * phone signs as a number, a date or a fraction rather than text: a number in one of the three locales
 * (SPREADSHEET_LOCALES), a sign or parentheses around it, spaces between them or not (« ( 0612345678 ) »,
 * « 0612345678 - »), the minus sign U+2212 there as « - » (« −0612345678 », « 0612345678− »), a fraction
 * (SPREADSHEET_FRACTIONS) or a date (SPREADSHEET_DATES), read as Calc reads it, its spaces and signs included.
 * Anything else Calc keeps as text, and the export leaves it as typed: two signs or a space after a decimal sign
 * (« 0612345678, 913 », « 0033612345678,,802 »), dots between pairs (« 06.12.34.56.78 »), U+2212 between digits
 * (« 06−12−34−56−78 »), a space inside a date (« 28.12.34 172 »). It never answers no to a value Calc reads as a
 * number, and yes to few it keeps as text, mostly numbers Excel reads: checked in LibreOffice Calc 24.2, in English
 * (1033), French (1036) and German (1031), with special numbers detected or not, on the 1 160 000 values of the
 * earlier checks and on 166 000 more (ADM-26).
 */
function spreadsheetMayReadAsNumberOrDate(typed: string) {
  if (!DIGITS_AND_PHONE_SIGNS.test(typed) || !/\d/.test(typed)) return false;
  // Calc ignores spaces between a number and the signs or parentheses around it, and reads U+2212 there as « - ».
  const value = typed
    .trim()
    .replace(/^[\s+\-\u2212(]+|[\s+\-\u2212)]+$/g, signs =>
      signs.replace(/\s+/g, "").replace(/\u2212/g, "-")
    );
  if (value.includes("\u2212")) return false;
  const signed = /^[-+]/.test(value);
  if (
    (signed ? SPREADSHEET_SIGNED_NUMBERS : SPREADSHEET_NUMBERS).some(number =>
      number.test(value)
    )
  )
    return true;
  // A date as typed: Calc reads none with a space between two of its parts, nor with U+2212 or parentheses around it.
  if (
    SPREADSHEET_DATES.some(({ date, read }) => {
      const parts = date.exec(typed.trim());
      return parts !== null && read(parts.slice(1));
    })
  )
    return true;
  const fraction = signed ? value.replace(/^[+\-(]+|[+\-)]+$/g, "") : value;
  return SPREADSHEET_FRACTIONS.some(read => read.test(fraction));
}

/** Where digits are set apart by two from the end (« 06 12 34 56 78 »). */
const BY_TWO_FROM_THE_END = /\B(?=(?:\d{2})+$)/g;

/**
 * A phone number's digits, a « + » typed before them written « 00 », after a
 * sign or an opening parenthesis too (« -(+34 612 345 678) » gives
 * « 0034612345678 », as « +34 612 345 678 »), so that the country code is
 * never run into the national number.
 */
function phoneDigits(written: string) {
  const digits = written.replace(/\D/g, "");
  return /^\D*\+/.test(written) ? `00${digits}` : digits;
}

/** A phone number's digits set apart, its « + » written « 00 », so that no spreadsheet reads them as a number: see csvPhoneValue. */
function phoneDigitsSetApart(written: string) {
  const digits = phoneDigits(written);
  // « 00 » before three digits would read as thousands in French (« 00 123 »).
  if (digits.startsWith("00") && digits.length >= 6)
    return `00 ${digits.slice(2)}`;
  if (digits.length >= 3) return digits.replace(BY_TWO_FROM_THE_END, " ");
  return `'${written}`;
}

/**
 * The fewest digits of a phone number, its « 00 » for « + » aside, six as in New
 * Caledonia, Wallis and Futuna, Saint Pierre and Miquelon, Andorra or Luxembourg
 * (« 281234 », « 411234 »): before a « / », a « , » or a « . », a shorter part
 * makes a fraction or a decimal (« 612 34/56 », « 126,465/103 »), or the
 * country and area codes of a single number (« +49 151/23456789 »,
 * « +43 664/1234567 »), not several numbers; after a number, a variant or an
 * extension (severalPhoneNumbersAsText). A run of digits as long sets apart as
 * a number of its own (everySignKeptAsText).
 */
const PHONE_NUMBER_DIGITS = 6;

/** The digits of a phone number, its « 00 » for « + » aside (« 0049 151 » has five). */
function phoneNumberDigits(written: string) {
  return phoneDigits(written).replace(/^00/, "").length;
}

/**
 * Whether a part typed before a sign is a whole phone number on its own, so that what follows that sign is its
 * variant, its extension or another number, never the rest of the same number: a national number of at least
 * PHONE_NUMBER_DIGITS digits, the fewest of a phone number, whichever sign follows it (« 281234 », « 6111234 »,
 * « 44123456 », « 03123456 », « 0612345678 »), as no shorter part can be a number of its own (« 0612 345 678 »,
 * « 612 34/56 »);
 * an international one of at least `international` digits after its « 00 », its country code included, as the
 * country and area codes of a single number are typed before a « / » or a space (« +49 33203/12345 »,
 * « +9613123 456 »).
 */
function wholePhoneNumber(written: string, international: number) {
  const digits = phoneDigits(written);
  return digits.startsWith("00")
    ? digits.length - 2 >= international
    : digits.length >= PHONE_NUMBER_DIGITS;
}

/**
 * The fewest digits after its « 00 » of an international number a « / » or a « . » follows as the end of a whole
 * number, a shorter part after it then its variant or its extension: ten, its country code included. The country and
 * area codes of a single number are typed before them (« +49 33203/12345 », « +961 312345/6 », « +2165100.0010 »).
 */
const INTERNATIONAL_WHOLE_PHONE_NUMBER_DIGITS = 10;

/**
 * The signs that separate several numbers typed in one field, how the export writes them between those numbers, what
 * a shorter part after a whole first number is, and the fewest digits after its « 00 » of a whole international
 * number before them (wholePhoneNumber): after a « / », its variant, as French writes lines that follow
 * (« 06 12 34 56 78/79 », « 06.12.34.56.78 / 6.98.76 »); after a decimal sign, « , » in French and German, « . » in
 * English and the group sign of German (SPREADSHEET_LOCALES), its extension, the « . » kept with no space after it, as
 * typed.
 */
const PHONE_NUMBER_SEPARATORS = [
  {
    separator: /\s*\/\s*/,
    joint: " / ",
    shorter: "variant",
    international: INTERNATIONAL_WHOLE_PHONE_NUMBER_DIGITS,
  },
  {
    separator: /\s*,\s*/,
    joint: ", ",
    shorter: "extension",
    international: PHONE_NUMBER_DIGITS,
  },
  {
    separator: /\s*\.\s*/,
    joint: ".",
    shorter: "extension",
    international: INTERNATIONAL_WHOLE_PHONE_NUMBER_DIGITS,
  },
] as const;

/**
 * Several numbers typed in one field and read as a number (« 0612345678,0698765432 »,
 * « 0033 612345678 / 0612348024 »), each written as it would be alone and their separator kept
 * (« 06 12 34 56 78, 06 98 76 54 32 »), so that setting the digits apart never runs two numbers into one; after a
 * « / », the variants of the first one likewise, their digits as typed (« 0661 234567/91 » and « 6111 234/424 » give
 * « 06 61 23 45 67 / 91 » and « 6 11 12 34 / 424 »); after a decimal sign, a shorter part as typed,
 * the extension a phone dials after its pause (« 0471234567,802 », « +33471234567,802 » and « 0612345678.913 » give
 * « 04 71 23 45 67, 802 », « 00 33471234567, 802 » and « 06 12 34 56 78.913 »). A number that is text on its own only
 * by a sign typed around the whole value, which the parts so joined would close again, is written as it would be alone
 * and without that sign, as before a variant (« (44123456.802) » and « (0612345678.0698765432) » give
 * « 44 12 34 56.802 » and « 06 12 34 56 78.06 98 76 54 32 »). A separator typed at the start or at the end separates
 * nothing (« 0612345678,0698765432, »). Null for a single number, or if the numbers so joined could still be read as a
 * number, each set apart (ADM-26).
 */
function severalPhoneNumbersAsText(value: string): string | null {
  for (const {
    separator,
    joint,
    shorter,
    international,
  } of PHONE_NUMBER_SEPARATORS) {
    const parts = value.split(separator).filter(part => /\d/.test(part));
    if (parts.length < 2) continue;
    const whole = wholePhoneNumber(parts[0]!, international);
    const variant = (part: string | undefined) =>
      shorter === "variant" &&
      whole &&
      part !== undefined &&
      phoneNumberDigits(part) < PHONE_NUMBER_DIGITS;
    const extension = (part: string) =>
      shorter === "extension" &&
      whole &&
      phoneNumberDigits(part) < PHONE_NUMBER_DIGITS;
    if (
      !parts.every(
        (part, index) =>
          phoneNumberDigits(part) >= PHONE_NUMBER_DIGITS ||
          (index > 0 && (variant(part) || extension(part)))
      )
    )
      continue;
    // A variant or an extension as typed: its digits and the signs between them, without the signs at its ends (« 91) » gives « 91 »).
    const shorterAsTyped = (part: string) => part.replace(/^\D+|\D+$/g, "");
    const write = (
      beforeVariant: (part: string) => string,
      variantAsTyped: boolean
    ) =>
      parts
        .map((part, index) => {
          if (variant(part))
            return variantAsTyped
              ? shorterAsTyped(part)
              : part.replace(/\D/g, "").replace(BY_TWO_FROM_THE_END, " ");
          if (extension(part)) return part;
          return variant(parts[index + 1])
            ? beforeVariant(part)
            : phoneAsText(part);
        })
        .join(joint);
    // Before a variant, a number is set apart even if it is text on its own, and its « 00 » joined to it: either would make a fraction
    // (« 0661 234567 / 91 », « 00 33612345678 / 02 »). Groups after it make none (« 00 33471234567 802 / 03 »), and its variant keeps its digits as typed
    // (« 0048512345680 / 130 »). If that still makes a number, its « 00 » is kept apart, as a decimal sign after it makes no fraction
    // (« 00 33471234567.802 / 3 »); failing that, the number is set apart all through and its variant by two from the end. A number is set apart
    // as one, the spaces typed in it aside, as a fraction has but one between its integer and its numerator (« 6111 234/424 »), unless its first
    // run is a whole number on its own: what follows it is then its extension or another number, each run on its own and the spaces kept as typed
    // (« 0612345678 5/6 » and « +97444123712 55123456/7 » give « 06 12 34 56 78 5 / 6 » and « 0097444123712 55 12 34 56 / 7 »); the other signs
    // typed in it are kept (wholeRunsSetApart).
    const setApart = (part: string) => wholeRunsSetApart(part, true);
    const alone = (part: string, zeros: string) =>
      phoneNumberThenGroupsAsText(part) ??
      (severalPhoneNumbersAsText(part) ?? setApart(part)).replace(
        /^00 /,
        zeros
      );
    // Last, a number kept as typed because it is text on its own only by a sign typed around the whole value, which the parts so joined close again
    // (« (44123456.802) », « (0612345678.0698765432) »): every number is written as it would be alone and without those signs, as before a variant,
    // even if it is text on its own, its « 00 » kept apart, and a variant or an extension as typed (« 44 12 34 56.802 », « 06 12 34 56 78.06 98 76 54 32 »).
    const everyNumberAlone = () =>
      parts
        .map(part =>
          variant(part) || extension(part)
            ? shorterAsTyped(part)
            : alone(part, "00 ")
        )
        .join(joint);
    const writings = [
      () => write(part => alone(part, "00"), true),
      () => write(part => alone(part, "00 "), true),
      () => write(part => setApart(part).replace(/^00 /, "00"), false),
      everyNumberAlone,
    ];
    for (const writing of writings) {
      const written = writing();
      if (!spreadsheetMayReadAsNumberOrDate(written)) return written;
    }
    return null;
  }
  return null;
}

/**
 * The fewest digits after its « 00 » of an international number a space follows as the end of a whole number, groups
 * of three or another run of digits after it then its extension, its variant or another number: nine, its country code
 * included (« +33471234567 802 », « +97444123456 802 », « +687281234 5/6 »). A shorter first part is that of a single
 * number grouped by spaces after its country code (« +9613123 456 », « +33612345 678 », « +33 612345678/79 »).
 */
const INTERNATIONAL_WHOLE_PHONE_NUMBER_BEFORE_SPACE_DIGITS = 9;

/** A number, then groups of three after a space or a no-break space, as French groups thousands (SPREADSHEET_LOCALES), signs around them. */
const PHONE_NUMBER_THEN_GROUPS = new RegExp(
  String.raw`^(\D*\d+)((?:${SPREADSHEET_LOCALES[1].group}\d{3})+)\D*$`
);

/**
 * A whole number (wholePhoneNumber) then groups of three after a space, which French reads as one number only because
 * of those groups: an extension (« 0612345678 913 », « 44123456 802 », « 6111234 915 », « +33471234567 802 »), or a
 * second number grouped by three (« 0471234594 612 345 678 »). The number is written as it would be alone, then the
 * groups as typed, their space or no-break space kept (« 06 12 34 56 78 913 », « 44 12 34 56 802 »,
 * « 6 11 12 34 915 », « 00 33471234567 802 », « 04 71 23 45 94 612 345 678 »), so that setting the digits apart never
 * runs the extension into the number nor shifts its pairs (« 4 41 23 45 68 02 »). A shorter first part is that of a
 * single number grouped by three, as French writes it (« 0612 345 678 », « 0034 612 345 678 »), which cannot be told
 * from a number and its extension (« 0712 345 678 211 », « 71 123 456 802 »): null then, and everySignKeptAsText keeps
 * every space typed. Null too for another value, or if the value so written could still be read as a number (ADM-26).
 */
function phoneNumberThenGroupsAsText(value: string): string | null {
  const [, number, groups] = PHONE_NUMBER_THEN_GROUPS.exec(value) ?? [];
  if (
    number === undefined ||
    groups === undefined ||
    !wholePhoneNumber(
      number,
      INTERNATIONAL_WHOLE_PHONE_NUMBER_BEFORE_SPACE_DIGITS
    )
  )
    return null;
  const written = phoneDigitsSetApart(number) + groups;
  return spreadsheetMayReadAsNumberOrDate(written) ? null : written;
}

/**
 * A value's runs of digits as typed, those that form a number of their own (PHONE_NUMBER_DIGITS digits or more, its
 * « 00 » aside) set apart as phoneDigitsSetApart does, the signs typed between two runs kept, those typed around the
 * value dropped and a « + » among those before it written « 00 », in pieces: a run, the signs after it, the next run…
 * (« +508 411234/237 » gives « 00508 », a space, « 41 12 34 », « / » and « 237 »). With `spacesGroup`, the runs only
 * spaces separate count as one, a number grouped by spaces (« 6111 234 » gives « 6 11 12 34 »), unless the first of
 * them is a whole number on its own (wholePhoneNumber, as before groups of three after a space): what follows it after
 * those spaces is then its extension, its variant or another number, so each run stays on its own and the spaces stay as
 * typed (« 0612345678 5 » and « 0097444123712 55123456 » give « 06 12 34 56 78 5 » and « 00 97444123712 55 12 34 56 »,
 * not « 0 61 23 45 67 85 », another number, nor « 00 9744412371255123456 », two numbers run into one).
 */
function wholeRunsSetApart(value: string, spacesGroup: true): string;
function wholeRunsSetApart(value: string, spacesGroup: false): string[];
function wholeRunsSetApart(
  value: string,
  spacesGroup: boolean
): string | string[] {
  const before = /^\D*/.exec(value)![0];
  const pieces = value
    .slice(before.length)
    .replace(/\D+$/, "")
    .split(spacesGroup ? /(\D*[^\d\s]\D*)/ : /(\D+)/);
  pieces[0] = `${/\+/.test(before) ? "00" : ""}${pieces[0]}`;
  const runs = pieces.flatMap((piece, index) =>
    spacesGroup &&
    index % 2 === 0 &&
    wholePhoneNumber(
      /^\d*/.exec(piece)![0],
      INTERNATIONAL_WHOLE_PHONE_NUMBER_BEFORE_SPACE_DIGITS
    )
      ? piece.split(/(\s+)/)
      : [piece]
  );
  if (runs.length === 1)
    return spacesGroup
      ? phoneDigitsSetApart(value)
      : [phoneDigitsSetApart(value)];
  const written = runs.map((run, index) =>
    index % 2 === 0 && phoneNumberDigits(run) >= PHONE_NUMBER_DIGITS
      ? phoneDigitsSetApart(run)
      : run
  );
  return spacesGroup ? written.join("") : written;
}

/**
 * ADM-26: a value a spreadsheet reads as a number, a date or a fraction, written so that it reads text and keeps every
 * sign typed between two digits, so that it never runs two numbers, a number and its extension or its variant into one
 * whatever sign is typed between them, nor shows another number: each run of digits that forms a number of its
 * own set apart, every other run and every sign between two runs as typed (wholeRunsSetApart: « +508 411234/237 » and
 * « +49 151/23456789 » give « 00508 41 12 34/237 » and « 0049 151/23 45 67 89 »). If a spreadsheet would still read it,
 * the first space between two runs is doubled, as Calc and Excel group with one only (« 71 123 456 802 » and
 * « 0612 345 678 » give « 71  123 456 802 » and « 0612  345 678 »); else a space follows the first other sign between
 * two runs, which no date nor number has (« 28-12-34 », « 6/8/-72 » and « 0612.345.678 » give « 28- 12-34 »,
 * « 6/ 8/-72 » and « 0612. 345.678 »); else, a fraction whose integer is no number of its own, that integer is set
 * apart by two (« 0049 33203/12345 » gives « 00 49 33203/12345 »). A single run is set apart as phoneDigitsSetApart
 * does. Measured as text in LibreOffice Calc 24.2 in English, French and German.
 */
function everySignKeptAsText(value: string): string {
  const pieces = wholeRunsSetApart(value, false);
  const written = pieces.join("");
  if (pieces.length === 1 || !spreadsheetMayReadAsNumberOrDate(written))
    return written;
  const firstWhere = (sign: (piece: string) => boolean) =>
    pieces.findIndex((piece, index) => index % 2 === 1 && sign(piece));
  const withPiece = (index: number, piece: string) =>
    pieces.map((other, at) => (at === index ? piece : other)).join("");
  const space = firstWhere(piece => /^\s+$/.test(piece));
  const sign = firstWhere(piece => /\S/.test(piece));
  const writings = [
    space >= 0 ? withPiece(space, pieces[space]!.repeat(2)) : null,
    sign >= 0
      ? withPiece(
          sign,
          /\s$/.test(pieces[sign]!) ? ` ${pieces[sign]}` : `${pieces[sign]} `
        )
      : null,
    /^\d{3,}$/.test(pieces[0]!)
      ? withPiece(0, pieces[0]!.replace(BY_TWO_FROM_THE_END, " "))
      : null,
  ];
  return (
    writings.find(
      writing => writing !== null && !spreadsheetMayReadAsNumberOrDate(writing)
    ) ?? `'${value}`
  );
}

/** A phone number, « + » already written « 00 », as text for a spreadsheet: see csvPhoneValue. */
function phoneAsText(written: string): string {
  if (SPREADSHEET_SCIENTIFIC.test(written)) return `'${written}`;
  if (!spreadsheetMayReadAsNumberOrDate(written)) return written;
  return (
    severalPhoneNumbersAsText(written) ??
    phoneNumberThenGroupsAsText(written) ??
    everySignKeptAsText(written)
  );
}

/**
 * ADM-26: a phone number as the exports write it, so that a spreadsheet keeps
 * it as text, leading zeros included, with nothing to clean by hand before it
 * is passed on. An international number leaves with « 00 » instead of its
 * « + », the same number dialled from abroad (« +216 51 000 010 » gives
 * « 00216 51 000 010 »): a « + » is read as a formula, so csvCell would show
 * it behind an apostrophe. A value Calc keeps as text leaves as typed
 * (« 06.12.34.56.78 », « 0612345678, 913 », « (+34 612 345 678) »,
 * « 06.12.34.56.78/79 », « 28.12.34 172 », « (28.12.34) »). Only a value Calc
 * or Excel reads as a number, a date or a fraction
 * (spreadsheetMayReadAsNumberOrDate) is rewritten, every digit and every sign
 * typed between two digits kept, so that it never shows another number nor
 * runs two numbers, a number and its extension or its variant into one. A
 * single run of digits is set apart: its « 00 » by one space
 * (« +21651000010 » and « 0021651000010 » give « 00 21651000010 »), the
 * others by two from the end (« 0612345678 », « (0612345678) » and
 * « −0612345678 » give « 06 12 34 56 78 »), which no spreadsheet reads as a
 * number; one of two digits, which spreadsheets always read as a number, and
 * a number in scientific notation, leave behind an apostrophe. Several numbers
 * separated by « / », « , » or « . », a whole number, six digits or more, and
 * its variant after a « / », or its extension after a « , » or a « . », leave
 * each written on its own, their « / », « , » or « . » kept and the variant
 * or extension as typed (« 0612345678,0698765432 », « 0661 234567/91 »,
 * « 6111 234/424 », « +33471234567,802 », « 0612345678.913 » and
 * « 281234,91 » give « 06 12 34 56 78, 06 98 76 54 32 »,
 * « 06 61 23 45 67 / 91 », « 6 11 12 34 / 424 », « 00 33471234567, 802 »,
 * « 06 12 34 56 78.913 » and « 28 12 34, 91 », « +687 281234/281372 » gives
 * « 00687 281234 / 28 13 72 », and « (44123456.802) » gives
 * « 44 12 34 56.802 », as « 44123456.802 »: severalPhoneNumbersAsText);
 * before a variant, a whole number keeps the space typed after it and what
 * follows it, an extension or another number, written as it would be alone
 * (« 0612345678 5/6 » and « +97444123712 55123456/7 » give
 * « 06 12 34 56 78 5 / 6 » and « 0097444123712 55 12 34 56 / 7 »). A
 * whole number and the groups of three after its space, which French reads as
 * thousands, leave likewise, the groups as typed (« 0612345678 913 »,
 * « 44123456 802 » and « +33471234567 802 » give « 06 12 34 56 78 913 »,
 * « 44 12 34 56 802 » and « 00 33471234567 802 »:
 * phoneNumberThenGroupsAsText). Any other value keeps its runs of digits and
 * what is typed between them, a run that forms a number of its own set apart,
 * and its first space doubled or a space after its first other sign if needed
 * (« 71 123 456 802 », « 0612 345 678 », « +508 411234/237 » and
 * « 28-12-34 » give « 71  123 456 802 », « 0612  345 678 »,
 * « 00508 41 12 34/237 » and « 28- 12-34 »: everySignKeptAsText). The other
 * columns keep the protection.
 */
export function csvPhoneValue(phone: string | null) {
  if (!phone) return phone;
  const typed = phone.trim();
  return phoneAsText(typed.startsWith("+") ? `00${typed.slice(1)}` : typed);
}

/** What really happened to a manual CV re-analysis (ADM-REC-02). */
export function reanalysisOutcome(
  queue: { alreadyRunning: boolean },
  processing: { processed: number; results: Array<Record<string, unknown>> }
): {
  outcome:
    | "completed"
    | "needs_review"
    | "ai_unavailable"
    | "retry_scheduled"
    | "failed"
    | "already_running"
    | "queued";
  error: string | null;
} {
  const result = processing.results[0];
  if (!processing.processed || !result)
    return {
      outcome: queue.alreadyRunning ? "already_running" : "queued",
      error: null,
    };
  if (result.completed === true && result.aiUnavailable === true)
    return {
      outcome: "ai_unavailable",
      error: AI_ANALYSIS_BILLING_UNAVAILABLE_ERROR,
    };
  if (result.completed === true)
    return {
      outcome: result.needsReview ? "needs_review" : "completed",
      error: null,
    };
  const error =
    typeof result.error === "string"
      ? result.error
      : typeof result.reason === "string"
        ? result.reason
        : null;
  return { outcome: result.retry ? "retry_scheduled" : "failed", error };
}

/** What really happened to a manual Google Drive copy (ADM-DRIVE-01). */
export function driveRetryOutcome(
  queue: { alreadyCompleted: boolean; alreadyRunning: boolean },
  processing: {
    processed: number;
    waitingForAuthorization?: boolean;
    reconnectRequired?: boolean;
    results: Array<Record<string, unknown>>;
  }
): {
  outcome:
    | "completed"
    | "already_completed"
    | "already_running"
    | "not_connected"
    | "reconnect_required"
    | "waiting_validation"
    | "retry_scheduled"
    | "failed"
    | "queued";
  error: string | null;
} {
  if (queue.alreadyCompleted)
    return { outcome: "already_completed", error: null };
  if (queue.alreadyRunning) return { outcome: "already_running", error: null };
  // Revoked Google token: the copy waits for the reconnection (REC-09).
  if (
    processing.reconnectRequired ||
    processing.results[0]?.reconnectRequired === true
  )
    return {
      outcome: "reconnect_required",
      error: "google_drive_token_invalid_grant",
    };
  if (processing.waitingForAuthorization)
    return { outcome: "not_connected", error: "google_drive_not_connected" };
  const result = processing.results[0];
  if (!processing.processed || !result)
    return { outcome: "queued", error: null };
  if (result.completed === true) return { outcome: "completed", error: null };
  if (result.reason === "cv_not_accepted")
    return { outcome: "waiting_validation", error: null };
  if (result.reason === "connection_missing")
    return { outcome: "not_connected", error: "google_drive_not_connected" };
  const error =
    typeof result.error === "string"
      ? result.error
      : typeof result.reason === "string"
        ? result.reason
        : null;
  return { outcome: result.retry ? "retry_scheduled" : "failed", error };
}

/**
 * What a resent « accusé de dépôt » became, said when its audit line is refused
 * (DATA-01): sent, refused by Resend or of uncertain delivery, as the screen says it.
 */
const CONFIRMATION_RETRY_DONE: Record<
  "sent" | "failed" | "delivery_unknown",
  string
> = {
  sent: "L’accusé de dépôt est renvoyé.",
  failed: "Resend a refusé l’e-mail. Vérifiez la configuration et le suivi.",
  delivery_unknown:
    "La réponse de Resend est incertaine. Vérifiez le suivi avant tout nouvel envoi pour éviter un doublon.",
};

/** The same for a re-analysis started: queued or run, and what came of it; « already running » changed nothing. */
const REANALYSIS_DONE: Record<
  Exclude<ReturnType<typeof reanalysisOutcome>["outcome"], "already_running">,
  string
> = {
  completed: "L’analyse est relancée et son résultat actualisé.",
  needs_review:
    "L’analyse est relancée et son résultat actualisé : des points demandent une revue humaine.",
  ai_unavailable:
    "L’analyse est relancée, mais le fournisseur d’IA la refuse : examinez le CV manuellement.",
  queued:
    "L’analyse est remise en file : elle sera traitée au prochain passage.",
  retry_scheduled:
    "L’analyse relancée a échoué ; une nouvelle tentative est programmée.",
  failed: "L’analyse relancée a échoué : examinez le CV manuellement.",
};

/** The same for a Drive copy requeued: copied, waiting or failed; one already done or running changed nothing. */
const DRIVE_RETRY_DONE: Record<
  Exclude<
    ReturnType<typeof driveRetryOutcome>["outcome"],
    "already_completed" | "already_running"
  >,
  string
> = {
  completed: "Le CV est copié dans Google Drive.",
  queued: "La copie Google Drive est remise en file.",
  waiting_validation:
    "La copie Google Drive est remise en file : elle suivra la validation du CV par le contrôle de sécurité.",
  not_connected:
    "La copie Google Drive est remise en file, mais Google Drive n’est pas connecté : connectez-le depuis l’en-tête de l’onglet.",
  reconnect_required:
    "La copie Google Drive est remise en file : elle repartira après la reconnexion de Google Drive.",
  retry_scheduled:
    "La copie Google Drive a échoué ; une nouvelle tentative est prévue.",
  failed: "La copie Google Drive a échoué : consultez le détail du dossier.",
};

// International recruitment applications
export const adminRecruitmentRouter = router({
  confirmationEmail: router({
    retry: adminProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ input, ctx }) => {
        const result = await retryCvConfirmationEmail(input.id, {
          allowUntracked: true,
        });
        if (result.outcome === "not_found")
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Candidature introuvable.",
          });
        if (result.outcome === "blocked")
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Cette adresse a rejeté ou bloqué l’e-mail. Vérifiez-la avant tout nouvel envoi.",
          });
        if (result.outcome === "exhausted")
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Les tentatives automatiques sont épuisées. Vérifiez la configuration Resend avant un nouvel essai.",
          });
        const record = {
          applicationId: input.id,
          adminOpenId: ctx.user.openId,
          action: "email" as const,
          metadata: {
            template: "application_confirmation_retry",
            outcome: result.outcome,
          },
        };
        // Sent, refused by Resend or of uncertain delivery, the email was tried. Otherwise (already sent,
        // untracked) nothing was sent: a refused line leaves nothing changed, as the screen then says.
        if (
          result.outcome === "sent" ||
          result.outcome === "failed" ||
          result.outcome === "delivery_unknown"
        )
          await traceRecruitmentActionDone(
            [record],
            CONFIRMATION_RETRY_DONE[result.outcome]
          );
        else await logRecruitmentAction(record);
        return result;
      }),
  }),
  driveExport: router({
    status: adminProcedure.query(async () => googleDriveExportStatus()),
    retry: adminProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db)
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Base de données indisponible.",
          });
        const [application] = await db
          .select({ id: cvApplications.id })
          .from(cvApplications)
          .where(eq(cvApplications.id, input.id))
          .limit(1);
        if (!application)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Candidature introuvable.",
          });
        const { processDueCvGoogleDriveExports, retryCvGoogleDriveExport } =
          await import("../../googleDriveExport");
        const queue = await retryCvGoogleDriveExport(application.id);
        const processing =
          queue.alreadyCompleted || queue.alreadyRunning
            ? {
                processed: 0,
                waitingForAuthorization: false,
                reconnectRequired: false,
                results: [] as Array<Record<string, unknown>>,
              }
            : await processDueCvGoogleDriveExports(1, [application.id]);
        const outcome = driveRetryOutcome(queue, processing);
        const record = {
          applicationId: application.id,
          adminOpenId: ctx.user.openId,
          action: "export" as const,
          metadata: {
            event: "google_drive_retry",
            ...queue,
            processed: processing.processed,
            outcome: outcome.outcome,
          },
        };
        // Already copied or being copied, nothing was requeued: a refused line leaves nothing changed.
        if (
          outcome.outcome === "already_completed" ||
          outcome.outcome === "already_running"
        )
          await logRecruitmentAction(record);
        else
          await traceRecruitmentActionDone(
            [record],
            DRIVE_RETRY_DONE[outcome.outcome]
          );
        return {
          success: true,
          ...queue,
          processed: processing.processed,
          ...outcome,
        };
      }),
    // « Relancer toutes les copies échouées » (REC-09).
    retryAllFailed: adminProcedure.mutation(async ({ ctx }) => {
      const {
        googleDriveConnectionWait,
        processDueCvGoogleDriveExports,
        retryAllFailedCvGoogleDriveExports,
      } = await import("../../googleDriveExport");
      const queue = await retryAllFailedCvGoogleDriveExports();
      // Requeued already: their lines in one statement, all or none.
      await traceRecruitmentActionDone(
        queue.applicationIds.map(applicationId => ({
          applicationId,
          adminOpenId: ctx.user.openId,
          action: "export" as const,
          metadata: { event: "google_drive_retry", batch: true },
        })),
        `${queue.requeued} copie(s) Google Drive remise(s) en file.`
      );
      // A few copies inline (each one downloads and uploads a CV); the cron copies the rest.
      // Nothing to copy: the connection's real state all the same (REC-09).
      const processing =
        queue.requeued > 0
          ? await processDueCvGoogleDriveExports(3, queue.applicationIds)
          : {
              processed: 0,
              ...(await googleDriveConnectionWait()),
              results: [] as Array<Record<string, unknown>>,
            };
      return {
        success: true,
        requeued: queue.requeued,
        processed: processing.processed,
        copied: processing.results.filter(result => result.completed === true)
          .length,
        // A skipped copy (CV awaiting its security check, claim lost) is not a
        // failure, nor one waiting for the Drive reconnection (reconnectRequired).
        failedAgain: processing.results.filter(
          result =>
            result.completed === false && result.reconnectRequired !== true
        ).length,
        reconnectRequired: processing.reconnectRequired,
        notConnected:
          processing.waitingForAuthorization && !processing.reconnectRequired,
      };
    }),
  }),
  list: adminProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(100).optional().default(50),
        offset: z.number().min(0).optional().default(0),
        status: z.enum(CV_APPLICATION_STATUSES).optional(),
        specialty: z.string().trim().max(160).optional(),
        country: z.string().trim().max(80).optional(),
        language: z.string().trim().max(80).optional(),
        certification: z.string().trim().max(160).optional(),
        minimumScore: z.number().int().min(0).max(100).optional(),
        profileId: z.number().int().positive().optional(),
        /** First name, last name, email or application reference (ADM-02). */
        search: adminSearchInput,
      })
    )
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return { items: [], total: 0 };

      const conditions = [];
      if (input.status)
        conditions.push(eq(cvApplications.status, input.status));
      const search = adminSearchCondition(
        input.search,
        [
          cvApplications.firstName,
          cvApplications.lastName,
          cvApplications.email,
          cvApplications.trackingId,
        ],
        {
          firstName: cvApplications.firstName,
          lastName: cvApplications.lastName,
        }
      );
      if (search) conditions.push(search);
      // Specialty, country, language and certification, case and accents aside, like the pool and a
      // campaign's filtered audience: « anesthesie » finds « Anesthésie » (INTL-12), « dha » « Licence DHA »,
      // « emirats » « Émirats arabes unis »; a % or _ typed matches itself.
      if (input.specialty)
        conditions.push(
          adminFilterContains(cvApplications.specialty, input.specialty)
        );
      if (input.country)
        conditions.push(
          adminFilterContains(cvApplications.targetCountries, input.country)
        );
      // A language by any of its names (IA-02): « arabe » finds « Arabic » too.
      if (input.language)
        conditions.push(await languageFilterCondition(db, input.language));
      if (input.certification)
        conditions.push(
          await certificationFilterCondition(
            db,
            input.certification,
            sql`((${cvApplications.analysisPromptVersion} = ${RECRUITMENT_ANALYSIS_PROMPT_VERSION} AND ${adminFilterContains(cvApplications.normalizedCertifications, input.certification)}) OR ${adminFilterContains(cvApplications.certifications, input.certification)})`
          )
        );

      let profile: typeof recruitmentMatchProfiles.$inferSelect | null = null;
      if (input.profileId) {
        const [selectedProfile] = await db
          .select()
          .from(recruitmentMatchProfiles)
          .where(
            and(
              eq(recruitmentMatchProfiles.id, input.profileId),
              eq(recruitmentMatchProfiles.active, 1)
            )
          )
          .limit(1);
        if (!selectedProfile)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Profil de matching introuvable",
          });
        profile = selectedProfile;
        if (selectedProfile.specialty)
          conditions.push(
            adminFilterContains(
              cvApplications.specialty,
              selectedProfile.specialty
            )
          );
        if (selectedProfile.targetCountry)
          conditions.push(
            adminFilterContains(
              cvApplications.targetCountries,
              selectedProfile.targetCountry
            )
          );
      }
      const minimumScore = Math.max(
        input.minimumScore ?? 0,
        profile?.minimumScore ?? 0
      );
      if (minimumScore > 0)
        conditions.push(scoreAtLeastOrUnavailable(minimumScore));
      const whereClause =
        conditions.length > 0 ? and(...conditions) : undefined;
      // With a threshold, the dossiers without a score come after every scored one, not page by page.
      const listOrder = [
        ...(minimumScore > 0
          ? [sql`(${verifiedRecruitmentScore} IS NULL)`]
          : []),
        desc(cvApplications.createdAt),
      ];

      // A matching profile's languages and skills are checked here, not in SQL: every dossier the
      // other filters keep is checked on the few columns it needs (up to RECRUITMENT_PROFILE_SCAN_LIMIT,
      // said in the answer when reached), then only the page asked for is read in full. The total
      // counts every match, not only those among the first rows.
      let profilePage: {
        ids: number[];
        total: number;
        scanLimited: boolean;
      } | null = null;
      if (profile) {
        const matchProfile = profile;
        const scanned = await db
          .select({
            id: cvApplications.id,
            aiScore: verifiedRecruitmentScore,
            specialty: cvApplications.specialty,
            targetCountries: cvApplications.targetCountries,
            languages: cvApplications.languages,
            // The languages an analysis of the current version read in the CV too (IA-02), their names
            // only, those the Langue filter reads in cv_candidate_languages, written in the same batch;
            // only for a profile that requires some: this JSON carries the CV's quotes.
            normalizedLanguages: parseRecruitmentJsonArray(
              matchProfile.requiredLanguages
            ).length
              ? verifiedNormalizedLanguages
              : sql<string | null>`NULL`,
            // The AI's skills, the largest of these columns, only for a profile that requires some.
            aiExtractedSkills: parseRecruitmentJsonArray(
              matchProfile.requiredSkills
            ).length
              ? cvApplications.aiExtractedSkills
              : sql<string | null>`NULL`,
          })
          .from(cvApplications)
          .where(whereClause)
          // The id breaks ties, so that each page reads the matches in the same order.
          .orderBy(...listOrder, desc(cvApplications.id))
          .limit(RECRUITMENT_PROFILE_SCAN_LIMIT + 1);
        const matchedIds = scanned
          .slice(0, RECRUITMENT_PROFILE_SCAN_LIMIT)
          .filter(item =>
            matchesRecruitmentProfile({
              score: item.aiScore,
              specialty: item.specialty,
              targetCountries: parseRecruitmentJsonArray(item.targetCountries),
              languages: [
                ...parseRecruitmentJsonArray(item.languages),
                ...analysedLanguageNames(item.normalizedLanguages),
              ],
              extractedSkills: (() => {
                try {
                  const parsed = item.aiExtractedSkills
                    ? JSON.parse(item.aiExtractedSkills)
                    : {};
                  return Array.isArray(parsed.verifiedSkills)
                    ? parsed.verifiedSkills.filter(
                        (value: unknown): value is string =>
                          typeof value === "string"
                      )
                    : [];
                } catch {
                  return [];
                }
              })(),
              profile: matchProfile,
            })
          )
          .map(item => item.id);
        profilePage = {
          ids: matchedIds.slice(input.offset, input.offset + input.limit),
          total: matchedIds.length,
          scanLimited: scanned.length > RECRUITMENT_PROFILE_SCAN_LIMIT,
        };
      }

      // ADM-20: what the card shows, folded or open, but not the CV analysis (its summary,
      // strengths, extracted skills and quotes, about 8 KB a dossier), which the open card
      // loads through detail. The CV's own readings (normalized_*) are never sent.
      const rawItems = await db
        .select({
          id: cvApplications.id,
          trackingId: cvApplications.trackingId,
          firstName: cvApplications.firstName,
          lastName: cvApplications.lastName,
          email: cvApplications.email,
          phone: cvApplications.phone,
          specialty: cvApplications.specialty,
          diplomaCountry: cvApplications.diplomaCountry,
          targetCountries: cvApplications.targetCountries,
          languages: cvApplications.languages,
          yearsExperience: cvApplications.yearsExperience,
          availability: cvApplications.availability,
          mobility: cvApplications.mobility,
          certifications: cvApplications.certifications,
          message: cvApplications.message,
          cvOriginalName: cvApplications.cvOriginalName,
          cvSizeBytes: cvApplications.cvSizeBytes,
          fileValidationStatus: cvApplications.fileValidationStatus,
          fileSecurityScanVersion: cvApplications.fileSecurityScanVersion,
          status: cvApplications.status,
          adminNotes: cvApplications.adminNotes,
          retentionUntil: cvApplications.retentionUntil,
          // Read only to say whether the dossier has an analysis (hasAiSummary).
          aiSummary: cvApplications.aiSummary,
          aiScore: verifiedRecruitmentScore,
          aiAnalyzedAt: cvApplications.aiAnalyzedAt,
          analysisStatus: cvApplications.analysisStatus,
          analysisAttempts: cvApplications.analysisAttempts,
          analysisLastError: cvApplications.analysisLastError,
          analysisModel: cvApplications.analysisModel,
          analysisPromptVersion: cvApplications.analysisPromptVersion,
          extractionMethod: cvApplications.extractionMethod,
          extractionTotalPages: cvApplications.extractionTotalPages,
          ocrConfidence: cvApplications.ocrConfidence,
          ocrModelVersion: cvApplications.ocrModelVersion,
          // Language of the application form, preselected for manual emails (EN-02).
          language: cvApplications.language,
          createdAt: cvApplications.createdAt,
        })
        .from(cvApplications)
        .where(
          profilePage
            ? inArray(cvApplications.id, profilePage.ids)
            : whereClause
        )
        .orderBy(...listOrder)
        .limit(profilePage ? profilePage.ids.length : input.limit)
        .offset(profilePage ? 0 : input.offset);
      // A profile's page in the order of its matches.
      if (profilePage) {
        const position = new Map(
          profilePage.ids.map((id, index) => [id, index])
        );
        rawItems.sort(
          (left, right) => position.get(left.id)! - position.get(right.id)!
        );
      }

      const applicationIds = rawItems.map(item => item.id);
      const applicationEmails = Array.from(
        new Set(rawItems.map(item => item.email.trim().toLowerCase()))
      );
      const portalAccounts = applicationIds.length
        ? await db
            .select({
              linkedApplicationId: candidateAccounts.linkedApplicationId,
              email: candidateAccounts.email,
              emailVerifiedAt: candidateAccounts.emailVerifiedAt,
            })
            .from(candidateAccounts)
            .where(
              or(
                inArray(candidateAccounts.linkedApplicationId, applicationIds),
                inArray(candidateAccounts.email, applicationEmails)
              )
            )
        : [];
      const driveExportJobs = applicationIds.length
        ? await db
            .select({
              applicationId: cvGoogleDriveExportJobs.applicationId,
              status: cvGoogleDriveExportJobs.status,
              attempts: cvGoogleDriveExportJobs.attempts,
              maxAttempts: cvGoogleDriveExportJobs.maxAttempts,
              lastError: cvGoogleDriveExportJobs.lastError,
              driveFileUrl: cvGoogleDriveExportJobs.driveFileUrl,
              finishedAt: cvGoogleDriveExportJobs.finishedAt,
              updatedAt: cvGoogleDriveExportJobs.updatedAt,
            })
            .from(cvGoogleDriveExportJobs)
            .where(
              inArray(cvGoogleDriveExportJobs.applicationId, applicationIds)
            )
        : [];
      const emailEvents = applicationIds.length
        ? await db
            .select({
              applicationId: recruitmentEmailEvents.applicationId,
              eventType: recruitmentEmailEvents.eventType,
              providerEmailId: recruitmentEmailEvents.providerEmailId,
              payload: recruitmentEmailEvents.payload,
              occurredAt: recruitmentEmailEvents.occurredAt,
            })
            .from(recruitmentEmailEvents)
            .where(
              inArray(recruitmentEmailEvents.applicationId, applicationIds)
            )
            .orderBy(desc(recruitmentEmailEvents.occurredAt))
        : [];
      // With their origins, shown by the certification filter and the confirmation buttons (IA-02).
      const certificationsByApplication = await certificationFactsByApplication(
        db,
        rawItems
      );
      const driveExportByApplicationId = new Map(
        driveExportJobs.map(job => [job.applicationId, job])
      );
      const emailEventsByApplicationId = new Map<number, typeof emailEvents>();
      for (const event of emailEvents) {
        if (!event.applicationId) continue;
        const current =
          emailEventsByApplicationId.get(event.applicationId) || [];
        current.push(event);
        emailEventsByApplicationId.set(event.applicationId, current);
      }
      const items = rawItems.map(({ aiSummary, ...item }) => ({
        ...item,
        hasAiSummary: Boolean(aiSummary),
        candidatePortalActive: portalAccounts.some(account =>
          candidatePortalAccountMatchesApplication(account, item)
        ),
        candidatePortalActivation: resolveCandidatePortalActivationDelivery(
          emailEventsByApplicationId.get(item.id) || []
        ),
        candidatePortalInvitation: resolveCandidatePortalInvitationDelivery(
          emailEventsByApplicationId.get(item.id) || []
        ),
        driveExport: driveExportByApplicationId.get(item.id) || null,
        emailDelivery: resolveCvConfirmationDelivery(
          emailEventsByApplicationId.get(item.id) || []
        ),
        certificationFacts: certificationsByApplication.get(item.id) ?? [],
      }));
      const countResult = profilePage
        ? [{ count: profilePage.total }]
        : await db
            .select({ count: sql<number>`COUNT(*)` })
            .from(cvApplications)
            .where(whereClause);
      return {
        items,
        total: Number(countResult[0]?.count ?? 0),
        ...(profilePage?.scanLimited
          ? { profileScanLimit: RECRUITMENT_PROFILE_SCAN_LIMIT }
          : {}),
      };
    }),

  /**
   * ADM-20: the CV analysis of a dossier, which the list leaves out, loaded
   * when its card is opened: the summary, the profile and skills read, the
   * evidence and contradictions, the strengths, the points to check, the
   * score's reasoning and the extraction warnings.
   */
  detail: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return null;
      const [analysis] = await db
        .select({
          id: cvApplications.id,
          aiSummary: cvApplications.aiSummary,
          aiStrengths: cvApplications.aiStrengths,
          aiWeaknesses: cvApplications.aiWeaknesses,
          aiExtractedSkills: cvApplications.aiExtractedSkills,
          aiMatchReasoning: cvApplications.aiMatchReasoning,
          extractionWarnings: cvApplications.extractionWarnings,
        })
        .from(cvApplications)
        .where(eq(cvApplications.id, input.id))
        .limit(1);
      if (!analysis)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Candidature introuvable",
        });
      return analysis;
    }),

  pool: adminRecruitmentPoolRouter,

  campaigns: adminRecruitmentCampaignsRouter,

  dashboard: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) return null;
    const [candidateStats] = await db
      .select({
        total: sql<number>`COUNT(*)`,
        marketingEligible: sql<number>`SUM(CASE WHEN ${cvApplications.marketingConsent} = 1 AND ${cvApplications.marketingUnsubscribedAt} IS NULL AND ${cvApplications.marketingSuppressedAt} IS NULL AND ${addressNotWithdrawnSinceApplied} THEN 1 ELSE 0 END)`,
        analysesQueued: sql<number>`SUM(CASE WHEN ${cvApplications.analysisStatus} = 'queued' THEN 1 ELSE 0 END)`,
        analysesInProgress: sql<number>`SUM(CASE WHEN ${cvApplications.analysisStatus} IN ('extracting', 'analyzing') THEN 1 ELSE 0 END)`,
        analysesCompleted: sql<number>`SUM(CASE WHEN ${cvApplications.analysisStatus} = 'completed' THEN 1 ELSE 0 END)`,
        // A dossier left without AI analysis (degraded) is read by a human too.
        analysesNeedsReview: sql<number>`SUM(CASE WHEN ${cvApplications.analysisStatus} IN ('needs_review', 'degraded') THEN 1 ELSE 0 END)`,
        analysesFailed: sql<number>`SUM(CASE WHEN ${cvApplications.analysisStatus} = 'failed' THEN 1 ELSE 0 END)`,
        contacted: sql<number>`SUM(CASE WHEN ${cvApplications.lastContactedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
        // ADM-13: the answers of the contacted profiles only, so that the rate never goes past 100 %
        // when « Le candidat a répondu » is recorded for a candidate no campaign has contacted.
        responded: sql<number>`SUM(CASE WHEN ${cvApplications.lastContactedAt} IS NOT NULL AND ${cvApplications.lastCandidateResponseAt} IS NOT NULL THEN 1 ELSE 0 END)`,
      })
      .from(cvApplications);
    const [campaignStats] = await db
      .select({
        total: sql<number>`COUNT(*)`,
        sent: sql<number>`SUM(CASE WHEN ${recruitmentCampaigns.status} IN ('sent', 'partially_sent') THEN 1 ELSE 0 END)`,
      })
      .from(recruitmentCampaigns);
    const [deliveryStats] = await db
      .select({
        delivered: sql<number>`SUM(CASE WHEN ${recruitmentCampaignRecipients.deliveryStatus} = 'delivered' THEN 1 ELSE 0 END)`,
        failed: sql<number>`SUM(CASE WHEN ${recruitmentCampaignRecipients.deliveryStatus} IN ('failed', 'bounced', 'complained', 'suppressed') THEN 1 ELSE 0 END)`,
        delayed: sql<number>`SUM(CASE WHEN ${recruitmentCampaignRecipients.deliveryStatus} = 'delayed' THEN 1 ELSE 0 END)`,
      })
      .from(recruitmentCampaignRecipients);
    const [followUpStats] = await db
      .select({
        pending: sql<number>`SUM(CASE WHEN ${recruitmentFollowUpTasks.status} = 'suggested' THEN 1 ELSE 0 END)`,
        due: sql<number>`SUM(CASE WHEN ${recruitmentFollowUpTasks.status} = 'suggested' AND ${recruitmentFollowUpTasks.dueAt} <= NOW() THEN 1 ELSE 0 END)`,
      })
      .from(recruitmentFollowUpTasks);
    const [briefStats] = await db
      .select({
        total: sql<number>`COUNT(*)`,
        active: sql<number>`SUM(CASE WHEN ${clientBriefs.status} IN ('new', 'reviewing', 'shortlist_sent') THEN 1 ELSE 0 END)`,
      })
      .from(clientBriefs);
    return {
      candidateStats,
      campaignStats,
      deliveryStats,
      followUpStats,
      briefStats,
    };
  }),

  candidate: adminRecruitmentCandidateRouter,

  followUps: adminRecruitmentFollowUpsRouter,

  offerTemplates: adminRecruitmentOfferTemplatesRouter,

  exportCsv: adminProcedure
    .input(
      z.object({
        type: z.enum(["pool", "shortlist"]),
        briefId: z.number().int().positive().optional(),
        candidateIds: z
          .array(z.number().int().positive())
          .max(RECRUITMENT_EXPORT_MAX_CANDIDATES)
          .optional()
          .default([]),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      let candidateIds = input.candidateIds;
      let consentByApplication = new Map<number, Date>();
      let excludedWithoutConsent = 0;
      if (input.type === "shortlist") {
        if (!input.briefId)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Une mission est requise pour exporter une shortlist.",
          });
        // Ids sent by the client never widen or replace a mission's shortlist.
        const shortlist = await openShortlist(db, input.briefId);
        if (!shortlist.length)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Aucun candidat présélectionné pour cette mission.",
          });
        // A profile leaves for an employer only with the candidate's agreement for this mission (RGPD-03).
        const consented = shortlist.filter(
          (
            candidate
          ): candidate is { applicationId: number; candidateConsentAt: Date } =>
            candidate.candidateConsentAt !== null
        );
        excludedWithoutConsent = shortlist.length - consented.length;
        if (!consented.length)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Aucun des ${shortlist.length} candidat(s) de la shortlist n’a d’accord noté pour cette mission. Obtenez l’accord de chaque candidat et notez-en la date (« Accord du candidat reçu ») avant d’exporter.`,
          });
        consentByApplication = new Map(
          consented.map(candidate => [
            candidate.applicationId,
            candidate.candidateConsentAt,
          ])
        );
        candidateIds = consented.map(candidate => candidate.applicationId);
        // Refused rather than cut short: the file must match the count on the button.
        if (candidateIds.length > RECRUITMENT_EXPORT_MAX_CANDIDATES)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `La shortlist compte ${candidateIds.length} candidats avec accord ; ${RECRUITMENT_EXPORT_MAX_CANDIDATES} au maximum par export. Retirez des candidats de la shortlist avant de l’exporter.`,
          });
      }
      // An empty selection is refused, never read as "every candidate" (REC-01).
      if (!candidateIds.length)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Sélectionnez au moins un candidat à exporter.",
        });
      const conditions = [
        sql`${cvApplications.status} NOT IN ('rejected', 'archived')`,
        inArray(cvApplications.id, candidateIds),
      ];
      if (input.type === "pool") {
        conditions.push(
          eq(cvApplications.marketingConsent, 1),
          isNull(cvApplications.marketingUnsubscribedAt),
          isNull(cvApplications.marketingSuppressedAt),
          // Never an address withdrawn on another of its applications (REC-2).
          addressNotWithdrawnSinceApplied
        );
      }
      const rows = await db
        .select({
          id: cvApplications.id,
          firstName: cvApplications.firstName,
          lastName: cvApplications.lastName,
          email: cvApplications.email,
          phone: cvApplications.phone,
          specialty: cvApplications.specialty,
          targetCountries: cvApplications.targetCountries,
          languages: cvApplications.languages,
          yearsExperience: cvApplications.yearsExperience,
          availability: cvApplications.availability,
          mobility: cvApplications.mobility,
          certifications: cvApplications.certifications,
          aiScore: verifiedRecruitmentScore,
          status: cvApplications.status,
        })
        .from(cvApplications)
        .where(and(...conditions))
        .orderBy(verifiedScoreFirst, desc(cvApplications.createdAt))
        .limit(RECRUITMENT_EXPORT_MAX_CANDIDATES);
      // Selected candidates may have been refused or unsubscribed meanwhile: no header-only file, no "logged" export of nobody.
      if (!rows.length)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Aucun des candidats sélectionnés ne peut plus être exporté (refusé, archivé ou désinscrit).",
        });
      // A shortlist is meant for a client employer: it never carries the AI
      // score, an internal reading aid that must not become a third party's
      // selection criterion (LEGAL-22). The internal pool export keeps it.
      let csv: string;
      if (input.type === "shortlist") {
        // Each certification and language says where it comes from (IA-02),
        // and each candidate the date of their agreement (RGPD-03).
        const [certificationsByApplication, languagesByApplication] =
          await Promise.all([
            certificationFactsByApplication(db, rows),
            languageFactsByApplication(db, rows),
          ]);
        // The employer reads every cell as written: the countries listed, a
        // certification's expiry, the application's status in words.
        const facts = <T extends RecruitmentFact>(
          list: T[] | undefined,
          label: (fact: T) => string = recruitmentFactLabel
        ) => (list ?? []).map(label).join(" ; ");
        const header = [
          "Prénom",
          "Nom",
          "Email",
          "Téléphone",
          "Spécialité",
          "Pays ciblés",
          "Langues (origine)",
          "Expérience (ans)",
          "Disponibilité",
          "Mobilité",
          "Certifications (origine)",
          "Accord du candidat",
          "Statut",
        ];
        csv = [
          header.map(csvCell).join(";"),
          ...rows.map(row =>
            [
              row.firstName,
              row.lastName,
              row.email,
              csvPhoneValue(row.phone),
              row.specialty,
              csvListCell(row.targetCountries),
              facts(languagesByApplication.get(row.id)),
              row.yearsExperience,
              row.availability,
              row.mobility,
              facts(
                certificationsByApplication.get(row.id),
                certificationFactLabel
              ),
              consentByApplication
                .get(row.id)
                ?.toLocaleDateString("fr-FR", { timeZone: PARIS_TIME_ZONE }),
              recruitmentApplicationStatusLabel(row.status),
            ]
              .map(csvCell)
              .join(";")
          ),
        ].join("\n");
      } else {
        // The countries and languages listed, the status in words, as in the shortlist (INTL-10).
        const header = [
          "Prénom",
          "Nom",
          "Email",
          "Téléphone",
          "Spécialité",
          "Pays ciblés",
          "Langues",
          "Expérience (ans)",
          "Disponibilité",
          "Mobilité",
          "Certifications",
          "Score IA",
          "Statut",
        ];
        csv = [
          header.map(csvCell).join(";"),
          ...rows.map(row =>
            [
              row.firstName,
              row.lastName,
              row.email,
              csvPhoneValue(row.phone),
              row.specialty,
              csvListCell(row.targetCountries),
              csvListCell(row.languages),
              row.yearsExperience,
              row.availability,
              row.mobility,
              row.certifications,
              row.aiScore,
              recruitmentApplicationStatusLabel(row.status),
            ]
              .map(csvCell)
              .join(";")
          ),
        ].join("\n");
      }
      // One audit line per candidate, in one statement: all of them or, when
      // the database refuses one, none and no file (DATA-01).
      await recruitmentAuditInsert(
        db,
        rows.map(row => ({
          applicationId: row.id,
          adminOpenId: ctx.user.openId,
          action: "export" as const,
          metadata: { type: input.type, briefId: input.briefId || null },
        }))
      );
      // excludedWithoutConsent: shortlisted candidates left out for lack of agreement (RGPD-03).
      return {
        filename: `${input.type}-${new Date().toISOString().slice(0, 10)}.csv`,
        csv,
        count: rows.length,
        excludedWithoutConsent,
      };
    }),

  profiles: router({
    list: adminProcedure.query(async () => {
      const db = await getDb();
      if (!db) return [];
      return db
        .select()
        .from(recruitmentMatchProfiles)
        .where(eq(recruitmentMatchProfiles.active, 1))
        .orderBy(desc(recruitmentMatchProfiles.updatedAt));
    }),
    create: adminProcedure
      .input(
        z.object({
          name: z.string().trim().min(1).max(160),
          targetCountry: z.string().trim().max(120).optional(),
          specialty: z.string().trim().max(160).optional(),
          minimumScore: z.number().int().min(0).max(100).default(0),
          requiredLanguages: z
            .array(z.string().trim().min(1).max(80))
            .max(12)
            .default([]),
          requiredSkills: z
            .array(z.string().trim().min(1).max(120))
            .max(30)
            .default([]),
        })
      )
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new Error("Database connection failed");
        const result = await db
          .insert(recruitmentMatchProfiles)
          .values({
            name: input.name,
            targetCountry: input.targetCountry || null,
            specialty: input.specialty || null,
            minimumScore: input.minimumScore,
            requiredLanguages: JSON.stringify(input.requiredLanguages),
            requiredSkills: JSON.stringify(input.requiredSkills),
          })
          .returning({ id: recruitmentMatchProfiles.id });
        return { success: true, id: Number(result[0]?.id || 0) };
      }),
    delete: adminProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new Error("Database connection failed");
        await db
          .update(recruitmentMatchProfiles)
          .set({ active: 0, updatedAt: new Date() })
          .where(eq(recruitmentMatchProfiles.id, input.id));
        return { success: true };
      }),
  }),

  updateStatus: adminProcedure
    .input(
      z.object({
        id: z.number(),
        status: z.enum(CV_APPLICATION_STATUSES),
        adminNotes: z.string().trim().max(5000).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");

      // A status change alone must never erase the recruiter's note: the
      // note is only written when the client sends it (empty clears it).
      // With its audit line, both or neither (DATA-01).
      await recordWithRecruitmentAudit(
        db,
        db
          .update(cvApplications)
          .set({
            status: input.status,
            ...(input.adminNotes !== undefined
              ? { adminNotes: input.adminNotes || null }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(cvApplications.id, input.id)),
        [
          {
            applicationId: input.id,
            adminOpenId: ctx.user.openId,
            action: "status_update",
            metadata: { status: input.status },
          },
        ]
      );

      return { success: true };
    }),

  getDownloadUrl: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      const [application] = await db
        .select({
          cvFileKey: cvApplications.cvFileKey,
          cvOriginalName: cvApplications.cvOriginalName,
          status: cvApplications.status,
          fileValidationStatus: cvApplications.fileValidationStatus,
        })
        .from(cvApplications)
        .where(eq(cvApplications.id, input.id))
        .limit(1);
      if (!application)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Candidature introuvable",
        });
      if (!canAdminDownloadCv(application)) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: CV_DOWNLOAD_UNAVAILABLE_MESSAGE,
        });
      }
      // Traced before the link is made: refused, nothing was downloaded (DATA-01).
      await logRecruitmentAction({
        applicationId: input.id,
        adminOpenId: ctx.user.openId,
        action: "download",
        metadata: { fileName: application.cvOriginalName },
      });
      const signedUrl = await storageGetSignedUrl(application.cvFileKey);
      return { url: signedUrl, fileName: application.cvOriginalName };
    }),

  reanalyze: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      const [application] = await db
        .select({
          id: cvApplications.id,
          firstName: cvApplications.firstName,
          lastName: cvApplications.lastName,
          specialty: cvApplications.specialty,
          targetCountries: cvApplications.targetCountries,
          languages: cvApplications.languages,
          yearsExperience: cvApplications.yearsExperience,
          message: cvApplications.message,
          cvFileKey: cvApplications.cvFileKey,
          cvMimeType: cvApplications.cvMimeType,
        })
        .from(cvApplications)
        .where(eq(cvApplications.id, input.id))
        .limit(1);
      if (!application)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Candidature introuvable",
        });

      const { enqueueCvAnalysis, processDueCvAnalysisJobs } = await import(
        "../../recruitmentProcessing"
      );
      const queue = await enqueueCvAnalysis(application.id);
      const processing = await processDueCvAnalysisJobs(1, [application.id]);
      const outcome = reanalysisOutcome(queue, processing);
      const record = {
        applicationId: application.id,
        adminOpenId: ctx.user.openId,
        action: "reanalyze" as const,
        metadata: {
          queued: queue.queued,
          accelerated: queue.accelerated,
          alreadyRunning: queue.alreadyRunning,
          processed: processing.processed,
          outcome: outcome.outcome,
        },
      };
      // Already running, nothing was queued: a refused line leaves nothing changed.
      if (outcome.outcome === "already_running")
        await logRecruitmentAction(record);
      else
        await traceRecruitmentActionDone(
          [record],
          REANALYSIS_DONE[outcome.outcome]
        );
      return {
        success: true,
        queued: queue.queued || queue.accelerated,
        processed: processing.processed,
        ...outcome,
      };
    }),

  reanalyzeFailed: adminProcedure
    .input(
      z
        .object({ limit: z.number().int().min(1).max(25).default(10) })
        .optional()
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      const {
        CV_ANALYSIS_DEFERRED_DAILY_VOLUME,
        enqueueCvAnalysis,
        processDueCvAnalysisJobs,
      } = await import("../../recruitmentProcessing");
      // Les candidatures reçues au-delà du volume du jour (ABUS-01), jamais
      // analysées, restent à l’écart comme pour le rattrapage automatique :
      // seule l’action « Analyser le CV » d’un dossier les met en file.
      const resumableApplications = await db
        .select({
          id: cvApplications.id,
          trackingId: cvApplications.trackingId,
        })
        .from(cvApplications)
        // degraded, or saved as needs_review by the billing fallback before
        // that status existed: the AI provider refused, the CV was never analysed (REC-08).
        .where(
          and(
            or(
              inArray(cvApplications.analysisStatus, [
                "failed",
                "queued",
                "degraded",
              ]),
              eq(cvApplications.analysisModel, MANUAL_REVIEW_FALLBACK_MODEL),
              ne(
                cvApplications.analysisPromptVersion,
                RECRUITMENT_ANALYSIS_PROMPT_VERSION
              ),
              isNull(cvApplications.analysisPromptVersion)
            ),
            ne(cvApplications.status, "rejected"),
            ne(cvApplications.status, "archived"),
            or(
              isNull(cvApplications.analysisLastError),
              ne(
                cvApplications.analysisLastError,
                CV_ANALYSIS_DEFERRED_DAILY_VOLUME
              )
            )
          )
        )
        .orderBy(cvApplications.updatedAt)
        .limit(input?.limit ?? 10);

      let processing: {
        processed: number;
        results: Array<Record<string, unknown>>;
      } = { processed: 0, results: [] };
      let queued = 0;
      let aiUnavailable = false;
      for (const application of resumableApplications) {
        await enqueueCvAnalysis(application.id);
        await traceRecruitmentActionDone(
          [
            {
              applicationId: application.id,
              adminOpenId: ctx.user.openId,
              action: "reanalyze",
              metadata: { queued: true, batch: true },
            },
          ],
          `L’analyse de ${queued + 1} dossier(s) est relancée.`
        );
        queued += 1;
        // One analysis inline at most (an AI call can take ~35 s): the rest is
        // queued for the cron, so the admin request stays under the 60 s limit.
        if (processing.processed === 0)
          processing = await processDueCvAnalysisJobs(1, [application.id]);
        // The AI provider still refuses for billing: the other dossiers keep
        // their state (each would be refused too) until the credit is restored (REC-08).
        aiUnavailable = processing.results.some(
          result => result.aiUnavailable === true
        );
        if (aiUnavailable) break;
      }
      return {
        success: true,
        queued,
        processed: processing.processed,
        aiUnavailable,
      };
    }),

  /** The exact email the composer would send this candidate, rendered by its real builder (MAIL-13); nothing is sent nor recorded. */
  previewTemplateEmail: adminProcedure
    .input(templateEmailInput)
    .query(async ({ input }) => {
      const application = await templateEmailApplication(input.id);
      const email = buildRecruitmentTemplateEmail(
        application.firstName,
        application.trackingId,
        input.template,
        { language: input.language, customRequest: input.customRequest }
      );
      return { subject: email.subject, html: email.html };
    }),

  /**
   * « M'envoyer un test » (MAIL-13): the same email, to the verified address of
   * the signed-in admin only; the candidate's application, status and journal
   * are left as they are.
   */
  sendTemplateTest: adminProcedure
    .input(templateEmailInput)
    .mutation(async ({ input, ctx }) => {
      if (!ctx.user.email)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Aucune adresse email vérifiée n’est associée à votre compte administrateur.",
        });
      const application = await templateEmailApplication(input.id);
      await sendRecruitmentTemplateEmail(
        ctx.user.email,
        application.firstName,
        application.trackingId,
        input.template,
        { language: input.language, customRequest: input.customRequest }
      );
      return { success: true, to: ctx.user.email };
    }),

  sendTemplateEmail: adminProcedure
    .input(templateEmailInput)
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database connection failed");
      const [application] = await db
        .select({
          id: cvApplications.id,
          firstName: cvApplications.firstName,
          lastName: cvApplications.lastName,
          email: cvApplications.email,
          trackingId: cvApplications.trackingId,
        })
        .from(cvApplications)
        .where(eq(cvApplications.id, input.id))
        .limit(1);
      if (!application)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Candidature introuvable",
        });
      const result = await sendRecruitmentTemplateEmail(
        application.email,
        application.firstName,
        application.trackingId,
        input.template as RecruitmentEmailTemplate,
        {
          language: input.language as RecruitmentEmailLanguage,
          customRequest: input.customRequest,
        }
      );
      await traceRecruitmentActionDone(
        [
          {
            applicationId: input.id,
            adminOpenId: ctx.user.openId,
            action: "email",
            metadata: {
              template: input.template,
              language: input.language,
              customRequest: input.customRequest || null,
              resendId: result.id,
            },
          },
        ],
        "L’email est envoyé."
      );
      return { success: true };
    }),

  erase: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const {
        eraseCandidateApplication,
        CandidateErasureBusyError,
        CandidateErasureInterruptedError,
        CandidateErasureNotFoundError,
      } = await import("../../recruitmentErasure");
      try {
        const report = await eraseCandidateApplication({
          applicationId: input.id,
          actorOpenId: ctx.user.openId,
          reason: "admin_gdpr_request",
        });
        return { success: true as const, ...report };
      } catch (error) {
        if (error instanceof CandidateErasureNotFoundError)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Candidature introuvable",
          });
        if (error instanceof CandidateErasureBusyError)
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Une analyse ou une copie Google Drive de ce dossier est en cours. Réessayez l’effacement dans quelques minutes.",
          });
        // DATA-08: the files may be gone while the dossier is still listed; the retention run finishes it.
        if (error instanceof CandidateErasureInterruptedError) {
          logError("[Recruitment] erasure interrupted", error);
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message:
              error.stage === "storage"
                ? "Effacement partiel, reprise automatique au prochain passage : les fichiers stockés n’ont pas tous pu être supprimés et rien n’a été effacé en base. Le dossier reste listé jusqu’à la fin de l’effacement par la tâche de conservation."
                : "Effacement partiel, reprise automatique au prochain passage : les fichiers stockés du dossier sont supprimés, mais rien n’a été effacé en base. Le dossier reste listé, sans CV, jusqu’à la fin de l’effacement par la tâche de conservation.",
          });
        }
        throw error;
      }
    }),
});
