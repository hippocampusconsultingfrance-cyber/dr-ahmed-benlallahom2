import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, ne, not, type SQL } from "drizzle-orm";
import { contactMessages, gdprRequests } from "../../drizzle/schema";
import type { HandoffReason } from "../../shared/prospection/constants";
import { EXCLUSION_HANDOFF_PUBLIC_KEY } from "../exclusionHandoff";
import {
  handedOffCondition,
  handOffSourceRef,
  handOffValue,
  isHandedOff,
  isPatientAddress,
  PATIENT_ADDRESS_NOTICE,
  patientAddresses,
  prospectionHandOffInsert,
} from "./handoff";
import {
  adminActorRef,
  adminAuditInsert,
  journalReason,
  type ProspectionDb,
} from "./journal";
import {
  requireOwnerOverride,
  sealOrRefuse,
  type OwnerOverride,
} from "./oppositions";

/**
 * « Oppositions reçues par le site » (design § 7.5.4) : une demande RGPD
 * d'opposition, d'effacement, de limitation ou de retrait du consentement,
 * ou un message de contact classé comme opposition, est transmise au robot
 * par un geste de l'administration, scellée, avec la référence du site
 * (G…, C…) comme source_ref, dans un lot avec sa ligne de journal. Une
 * référence déjà transmise est refusée (« Déjà transmise »). Une adresse
 * connue comme patient n'est jamais transmise d'office (règle patient,
 * design § 7.5.3) : sa demande n'est pas comptée parmi celles à
 * transmettre, elle est listée à part ; seul le propriétaire la transmet,
 * en confirmant qu'il s'agit d'une adresse professionnelle avec un motif
 * d'au moins 20 caractères (origine admin_override, journal
 * opposition_override portant la référence du site).
 */

/** Les types de demande RGPD qui valent opposition à la prospection, et le motif de chacun. */
export const GDPR_REQUEST_HANDOFF_REASONS = {
  objection: "opposition",
  deletion: "erasure",
  restriction: "limitation",
  consent_withdrawal: "consent_withdrawal",
} as const satisfies Record<string, HandoffReason>;

const HANDOFF_REQUEST_TYPES = Object.keys(
  GDPR_REQUEST_HANDOFF_REASONS
) as Array<keyof typeof GDPR_REQUEST_HANDOFF_REASONS>;

/**
 * Une demande refusée dans l'onglet RGPD n'est pas à transmettre. Une
 * demande close (« completed ») l'est encore tant qu'elle n'a pas été
 * transmise : la clore dans l'onglet RGPD ne l'inscrit pas dans la liste
 * d'exclusion du robot (design § 7.5.4, § 8.3).
 */
const REJECTED_REQUEST_STATUS = "rejected";

export const ALREADY_HANDED_OFF_MESSAGE = "Déjà transmise";

export const REQUEST_TYPE_REFUSED_MESSAGE =
  "Seules les demandes d'opposition, d'effacement, de limitation ou de retrait du consentement valent opposition à la prospection.";

async function handOffFromSite(
  db: ProspectionDb,
  input: {
    openId: string;
    isOwner?: boolean;
    email: string;
    sourceRef: string;
    reason: HandoffReason;
    origin: "site_gdpr_request" | "site_contact_message";
    override?: OwnerOverride;
    handoffPublicKey?: string | null;
  }
) {
  if (await isHandedOff(db, input.sourceRef))
    throw new TRPCError({
      code: "CONFLICT",
      message: ALREADY_HANDED_OFF_MESSAGE,
    });
  const patient = await isPatientAddress(db, input.email);
  if (patient && input.override === undefined)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: PATIENT_ADDRESS_NOTICE,
    });
  const override = patient
    ? requireOwnerOverride(input.isOwner === true, input.override)
    : undefined;
  const sealed = sealOrRefuse(
    "email",
    input.email,
    input.handoffPublicKey === undefined
      ? EXCLUSION_HANDOFF_PUBLIC_KEY
      : input.handoffPublicKey
  );
  const origin = override ? "admin_override" : input.origin;
  await db.batch([
    prospectionHandOffInsert(db, {
      sealed,
      scope: "email",
      reason: input.reason,
      origin,
      sourceRef: input.sourceRef,
      requestedBy: `admin:${adminActorRef(input.openId)}`,
    }),
    adminAuditInsert(db, {
      openId: input.openId,
      action: override ? "opposition_override" : "opposition_handed_off",
      entityType: "handoff",
      entityRef: input.sourceRef,
      metadata: {
        scope: "email",
        origin,
        opposition_reason: input.reason,
        ...(override ? { reason: journalReason(override.reason) } : {}),
      },
    }),
  ]);
  return {
    handedOff: true as const,
    sourceRef: input.sourceRef,
    ...(override ? { override: true as const } : {}),
  };
}

/** « Classer comme opposition » sur une demande RGPD. */
export async function handOffGdprRequest(
  db: ProspectionDb,
  input: {
    openId: string;
    isOwner?: boolean;
    trackingId: string;
    override?: OwnerOverride;
    handoffPublicKey?: string | null;
  }
) {
  const sourceRef = handOffSourceRef(input.trackingId.trim());
  const [request] = sourceRef
    ? await db
        .select({
          trackingId: gdprRequests.trackingId,
          email: gdprRequests.email,
          requestType: gdprRequests.requestType,
        })
        .from(gdprRequests)
        .where(eq(gdprRequests.trackingId, sourceRef))
        .limit(1)
    : [];
  if (!request || !sourceRef)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Demande RGPD introuvable.",
    });
  if (
    !(HANDOFF_REQUEST_TYPES as readonly string[]).includes(request.requestType)
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: REQUEST_TYPE_REFUSED_MESSAGE,
    });
  return handOffFromSite(db, {
    openId: input.openId,
    isOwner: input.isOwner,
    email: request.email,
    sourceRef,
    reason:
      GDPR_REQUEST_HANDOFF_REASONS[
        request.requestType as keyof typeof GDPR_REQUEST_HANDOFF_REASONS
      ],
    origin: "site_gdpr_request",
    override: input.override,
    handoffPublicKey: input.handoffPublicKey,
  });
}

/** « Classer comme opposition » sur un message de contact. */
export async function handOffContactMessage(
  db: ProspectionDb,
  input: {
    openId: string;
    isOwner?: boolean;
    trackingId: string;
    override?: OwnerOverride;
    handoffPublicKey?: string | null;
  }
) {
  const sourceRef = handOffSourceRef(input.trackingId.trim());
  const [message] = sourceRef
    ? await db
        .select({
          trackingId: contactMessages.trackingId,
          email: contactMessages.email,
        })
        .from(contactMessages)
        .where(eq(contactMessages.trackingId, sourceRef))
        .limit(1)
    : [];
  if (!message || !sourceRef)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Message de contact introuvable.",
    });
  return handOffFromSite(db, {
    openId: input.openId,
    isOwner: input.isOwner,
    email: message.email,
    sourceRef,
    reason: "opposition",
    origin: "site_contact_message",
    override: input.override,
    handoffPublicKey: input.handoffPublicKey,
  });
}

/**
 * La condition SQL d'une demande RGPD à transmettre au robot : des quatre
 * types, non refusée, pas encore transmise, adresse patient ou non. La
 * même pour la liste ci-dessous et pour la conservation des demandes RGPD
 * (gdprRequestsStillToHandOff).
 */
const pendingSiteRequestCondition = (): SQL =>
  // and() de conditions toutes données n'est jamais undefined.
  and(
    inArray(gdprRequests.requestType, HANDOFF_REQUEST_TYPES),
    ne(gdprRequests.status, REJECTED_REQUEST_STATUS),
    not(handedOffCondition(gdprRequests.trackingId))
  )!;

/**
 * Parmi ces demandes RGPD closes depuis plus d'un an, celles que la
 * conservation (personalDataRetention.ts) garde parce que leur traitement
 * n'est pas fini : encore à transmettre (pendingSiteRequestCondition),
 * d'une adresse que le robot accepterait (handOffValue) et que le site ne
 * connaît pas comme patient. La supprimer la retirerait de la liste sans
 * que l'opposition soit jamais parvenue au robot ; transmise, elle part à
 * la nuit suivante. Les autres partent au bout de leur année, comme
 * l'annonce la politique de confidentialité : refusée ou déjà transmise ;
 * d'une adresse connue comme patient, que rien ne transmet d'office (règle
 * patient) ; d'une adresse que le robot refuserait, que rien ne peut lui
 * transmettre et qu'aucune prospection ne peut viser. Une lecture de la
 * liste, puis celles de patientAddresses ; sans le schéma prospection,
 * l'erreur 42P01 remonte à l'appelant.
 */
export async function gdprRequestsStillToHandOff(
  db: ProspectionDb,
  requests: ReadonlyArray<{ id: number; email: string }>
): Promise<Set<number>> {
  if (!requests.length) return new Set();
  const pending = new Set(
    (
      await db
        .select({ id: gdprRequests.id })
        .from(gdprRequests)
        .where(
          and(
            inArray(
              gdprRequests.id,
              requests.map(request => request.id)
            ),
            pendingSiteRequestCondition()
          )
        )
    ).map(row => row.id)
  );
  const forwardable = requests.filter(
    request =>
      pending.has(request.id) && handOffValue("email", request.email) !== null
  );
  const patients = await patientAddresses(
    db,
    forwardable.map(request => request.email)
  );
  return new Set(
    forwardable
      .filter(request => !patients.has(request.email))
      .map(request => request.id)
  );
}

/**
 * Les demandes RGPD des quatre types, non refusées, pas encore transmises,
 * les plus récentes d'abord, en deux listes : celles à transmettre, et
 * celles d'une adresse connue comme patient, que rien ne transmet d'office
 * (règle patient) et qui ne comptent donc pas parmi les demandes à
 * transmettre. L'adresse sert à ce tri et n'est jamais rendue.
 */
async function readPendingSiteRequests(db: ProspectionDb) {
  const rows = await db
    .select({
      trackingId: gdprRequests.trackingId,
      requestType: gdprRequests.requestType,
      status: gdprRequests.status,
      createdAt: gdprRequests.createdAt,
      email: gdprRequests.email,
    })
    .from(gdprRequests)
    .where(pendingSiteRequestCondition())
    .orderBy(desc(gdprRequests.createdAt));
  const patients = await patientAddresses(
    db,
    rows.map(row => row.email)
  );
  const shown = ({ email: _email, ...row }: (typeof rows)[number]) => row;
  return {
    toHandOff: rows.filter(row => !patients.has(row.email)).map(shown),
    patient: rows.filter(row => patients.has(row.email)).map(shown),
  };
}

/** Le nombre de demandes à transmettre (site_oppositions_pending), adresses patient exclues. */
export async function countPendingSiteOppositions(db: ProspectionDb) {
  return (await readPendingSiteRequests(db)).toHandOff.length;
}

/** Ces demandes (50 au plus par liste), et celles d'une adresse connue comme patient, à part. */
export async function pendingSiteOppositions(db: ProspectionDb, limit = 50) {
  const { toHandOff, patient } = await readPendingSiteRequests(db);
  return {
    count: toHandOff.length,
    items: toHandOff.slice(0, limit),
    patient: { count: patient.length, items: patient.slice(0, limit) },
  };
}
