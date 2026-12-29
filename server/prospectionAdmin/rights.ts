import { TRPCError } from "@trpc/server";
import { eq, sql } from "drizzle-orm";
import {
  prospContacts,
  prospRightsLookups,
} from "../../drizzle/prospectionSchema";
import { gdprRequests } from "../../drizzle/schema";
import {
  CONTACT_KIND_LABELS,
  CONTACT_STATUS_LABELS,
  MESSAGE_EVENT_LABELS,
  MESSAGE_STATUS_LABELS,
  RIGHTS_EXPORT_NEVER_SEEN_NOTE,
  RIGHTS_EXPORT_PENDING_FILES_NOTE,
  robotNotRunningText,
  SOURCE_KIND_LABELS,
  SUPPRESSION_ORIGIN_LABELS,
  SUPPRESSION_REASON_LABELS,
} from "../../shared/prospection/labels";
import {
  normalizeEmail,
  ProspectionNormalizeError,
} from "../../shared/prospection/normalize";
import type { SuppressionScope } from "../../shared/prospection/constants";
import { EXCLUSION_HANDOFF_PUBLIC_KEY } from "../exclusionHandoff";
import {
  handOffSourceRef,
  handOffValue,
  isPatientAddress,
  prospectionHandOffInsert,
  sealForHandOff,
} from "./handoff";
import { pendingImportFilesHolding } from "./imports";
import {
  adminActorRef,
  adminAuditInsert,
  journalReason,
  prospectionReference,
  type ProspectionDb,
} from "./journal";
import {
  requireOwnerOverride,
  sealOrRefuse,
  type OwnerOverride,
} from "./oppositions";
import { readRobotState, type RobotState } from "./robotMarks";

/**
 * « Droits des personnes » (design § 7.10, CONF-06, EX-M8-06) : retrouver
 * ce que la prospection détient sur une adresse (contact, établissement,
 * provenance, messages, événements), savoir si elle figure dans la liste
 * d'exclusion (le robot seul peut le dire : l'adresse lui est scellée dans
 * prosp_rights_lookups, il en prend l'empreinte au tick suivant), exporter
 * la réponse, et demander l'effacement (une transmission scellée, motif
 * effacement, origine rights_request, référence G… de la demande RGPD).
 * Chaque geste a sa ligne de journal, jamais avec l'adresse.
 *
 * Selon l'état du robot (robotPresence) : jamais vu sur cette base, il n'a
 * pas de liste d'exclusion (elle est vide) et ne répondrait pas ; la
 * recherche ne lui est pas demandée, et l'export se fait aussitôt, en le
 * disant. Silencieux, la liste existe et peut contenir l'adresse : la
 * recherche lui est demandée, et l'export attend sa réponse, à son
 * prochain passage. La recherche signale aussi les fichiers déposés, pas
 * encore traités, dont le texte contient l'adresse (leurs lignes ne sont
 * pas encore dans les tables lues ici).
 */

const rowsOf = <Row>(result: unknown): Row[] =>
  Array.isArray(result)
    ? (result as Row[])
    : (((result as { rows?: Row[] } | null)?.rows ?? []) as Row[]);

const jsonValue = <T>(value: unknown, fallback: T): T =>
  typeof value === "string"
    ? (JSON.parse(value) as T)
    : ((value ?? fallback) as T);

function emailOrRefuse(value: string): string {
  try {
    return normalizeEmail(value);
  } catch (error) {
    if (!(error instanceof ProspectionNormalizeError)) throw error;
    throw new TRPCError({ code: "BAD_REQUEST", message: "Adresse invalide." });
  }
}

type ContactRow = {
  id: number;
  reference: string;
  kind: string;
  first_name: string | null;
  last_name: string | null;
  job_title: string | null;
  email: string | null;
  email_status: string;
  status: string;
  source_url: string | null;
  collected_at: string | Date;
  info_deadline_at: string | Date | null;
  info_notice_sent_at: string | Date | null;
  last_inbound_at: string | Date | null;
  retention_until: string | Date;
  establishment_id: number;
  establishment_reference: string;
  establishment_name: string;
  jurisdiction: string;
  source_label: string;
  source_kind: string;
};

type MessageRow = {
  contact_id: number;
  reference: string;
  status: string;
  subject: string;
  body?: string;
  created_at: string | Date;
  approved_at: string | Date | null;
  pushed_at: string | Date | null;
  sent_at: string | Date | null;
  replied_at: string | Date | null;
};

type EventRow = {
  contact_id: number;
  message_reference: string;
  event_type: string;
  occurred_at: string | Date;
};

type DocumentRow = {
  establishment_id: number;
  url: string;
  final_url: string | null;
  fetched_at: string | Date;
};

/** Les pages d'un établissement lues depuis au plus ce nombre de jours figurent dans l'export (design § 7.10). */
export const RIGHTS_EXPORT_PAGES_DAYS = 90;

const idList = (ids: readonly number[]) =>
  sql.join(
    ids.map(id => sql`${id}`),
    sql`, `
  );

/**
 * Ce que la prospection détient sur une adresse (déjà normalisée). Pour
 * l'export (art. 15), aussi le corps des messages (la marque d'effacement
 * quand il a été effacé) et les pages de l'établissement employeur lues
 * ces 90 derniers jours (le texte des pages n'est pas rangé par personne).
 */
async function readHoldings(
  db: ProspectionDb,
  email: string,
  options: { forExport: boolean }
) {
  const contacts = rowsOf<ContactRow>(
    await db.execute(sql`
      SELECT c.id, c.reference, c.kind, c.first_name, c.last_name, c.job_title, c.email, c.email_status,
             c.status, c.source_url, c.collected_at, c.info_deadline_at, c.info_notice_sent_at,
             c.last_inbound_at, c.retention_until, c.establishment_id,
             e.reference AS establishment_reference, e.name AS establishment_name, e.jurisdiction,
             s.public_label AS source_label, s.kind AS source_kind
      FROM prospection.prosp_contacts c
      JOIN prospection.prosp_establishments e ON e.id = c.establishment_id
      JOIN prospection.prosp_sources s ON s.id = c.source_id
      WHERE c.email = ${email}
      ORDER BY c.id`)
  );
  const ids = contacts.map(contact => Number(contact.id));
  const establishments = [
    ...new Set(contacts.map(contact => Number(contact.establishment_id))),
  ];
  const messages =
    ids.length === 0
      ? []
      : rowsOf<MessageRow>(
          await db.execute(sql`
            SELECT m.contact_id, m.reference, m.status, m.subject,${options.forExport ? sql` m.body,` : sql``}
                   m.created_at, a.approved_at, m.pushed_at, m.sent_at, m.replied_at
            FROM prospection.prosp_messages m
            LEFT JOIN prospection.prosp_message_approvals a ON a.message_id = m.id
            WHERE m.contact_id IN (${idList(ids)})
            ORDER BY m.id`)
        );
  const events =
    ids.length === 0
      ? []
      : rowsOf<EventRow>(
          await db.execute(sql`
            SELECT m.contact_id, m.reference AS message_reference, v.event_type, v.occurred_at
            FROM prospection.prosp_message_events v
            JOIN prospection.prosp_messages m ON m.id = v.message_id
            WHERE m.contact_id IN (${idList(ids)})
            ORDER BY v.occurred_at, v.id`)
        );
  const documents =
    !options.forExport || establishments.length === 0
      ? []
      : rowsOf<DocumentRow>(
          await db.execute(sql`
            SELECT d.establishment_id, d.url, d.final_url, d.fetched_at
            FROM prospection.prosp_documents d
            WHERE d.establishment_id IN (${idList(establishments)})
              AND d.fetched_at >= now() - make_interval(days => ${RIGHTS_EXPORT_PAGES_DAYS})
            ORDER BY d.fetched_at, d.id`)
        );
  return { contacts, messages, events, documents };
}

type Holdings = Awaited<ReturnType<typeof readHoldings>>;

const ofContact =
  (contact: ContactRow) =>
  <Row extends { contact_id: number }>(row: Row) =>
    Number(row.contact_id) === Number(contact.id);

/** Pour l'écran : le contact, son établissement, sa provenance, ses messages (objet) et leurs événements. */
function holdingsForScreen({ contacts, messages, events }: Holdings) {
  return contacts.map(contact => ({
    reference: contact.reference,
    kind: contact.kind,
    firstName: contact.first_name,
    lastName: contact.last_name,
    jobTitle: contact.job_title,
    email: contact.email,
    emailStatus: contact.email_status,
    status: contact.status,
    establishment: {
      reference: contact.establishment_reference,
      name: contact.establishment_name,
      jurisdiction: contact.jurisdiction,
    },
    provenance: {
      source: contact.source_label,
      sourceKind: contact.source_kind,
      sourceUrl: contact.source_url,
      collectedAt: contact.collected_at,
      infoDeadlineAt: contact.info_deadline_at,
      infoNoticeSentAt: contact.info_notice_sent_at,
      lastInboundAt: contact.last_inbound_at,
      retentionUntil: contact.retention_until,
    },
    messages: messages.filter(ofContact(contact)).map(message => ({
      reference: message.reference,
      status: message.status,
      subject: message.subject,
      createdAt: message.created_at,
      approvedAt: message.approved_at,
      pushedAt: message.pushed_at,
      sentAt: message.sent_at,
      repliedAt: message.replied_at,
    })),
    events: events.filter(ofContact(contact)).map(event => ({
      message: event.message_reference,
      type: event.event_type,
      occurredAt: event.occurred_at,
    })),
  }));
}

const label = (labels: Readonly<Record<string, string>>, value: string) =>
  Object.hasOwn(labels, value) ? labels[value]! : value;

const when = (value: string | Date | null | undefined) =>
  value === null || value === undefined
    ? null
    : value instanceof Date
      ? value.toISOString()
      : String(value);

/**
 * Pour la personne (art. 15), en français : identité et fonction,
 * provenance (CONF-06 : source, adresse de la source, date de collecte),
 * messages avec leur objet et leur corps (ou la marque d'effacement),
 * événements, pages de l'établissement employeur lues ces 90 derniers
 * jours.
 */
function holdingsForExport({
  contacts,
  messages,
  events,
  documents,
}: Holdings) {
  return contacts.map(contact => ({
    reference: contact.reference,
    type: label(CONTACT_KIND_LABELS, contact.kind),
    prenom: contact.first_name,
    nom: contact.last_name,
    fonction: contact.job_title,
    adresse: contact.email,
    statut: label(CONTACT_STATUS_LABELS, contact.status),
    etablissement: {
      reference: contact.establishment_reference,
      nom: contact.establishment_name,
      pays: contact.jurisdiction,
      pagesLuesCes90DerniersJours: documents
        .filter(
          document =>
            Number(document.establishment_id) ===
            Number(contact.establishment_id)
        )
        .map(document => ({
          adresse: document.url,
          adresseFinale: document.final_url,
          luLe: when(document.fetched_at),
        })),
    },
    provenance: {
      source: contact.source_label,
      typeDeSource: label(SOURCE_KIND_LABELS, contact.source_kind),
      adresseDeLaSource: contact.source_url,
      collecteLe: when(contact.collected_at),
      informationDueAvantLe: when(contact.info_deadline_at),
      informationEnvoyeeLe: when(contact.info_notice_sent_at),
      dernierMessageRecuLe: when(contact.last_inbound_at),
      conserveJusquAu: when(contact.retention_until),
    },
    messages: messages.filter(ofContact(contact)).map(message => ({
      reference: message.reference,
      statut: label(MESSAGE_STATUS_LABELS, message.status),
      objet: message.subject,
      corps: message.body ?? null,
      creeLe: when(message.created_at),
      approuveLe: when(message.approved_at),
      transmisLe: when(message.pushed_at),
      envoyeLe: when(message.sent_at),
      reponseLe: when(message.replied_at),
    })),
    evenements: events.filter(ofContact(contact)).map(event => ({
      message: event.message_reference,
      evenement: label(MESSAGE_EVENT_LABELS, event.event_type),
      survenuLe: when(event.occurred_at),
    })),
  }));
}

/**
 * Ce que la recherche a fait de la liste d'exclusion : demandée au robot
 * (`requested`, référence RGT-…), pas demandée parce que le robot n'a
 * jamais fonctionné sur cette base (`robot_never_seen` : la liste est
 * vide, l'export se fait sans attendre), ou pas demandée faute de clé de
 * transmission inscrite (`no_key`).
 */
export type RightsExclusionLookup = "requested" | "robot_never_seen" | "no_key";

/**
 * « Rechercher » : ce que la prospection détient, les fichiers déposés pas
 * encore traités dont le texte contient l'adresse, et une demande scellée
 * au robot pour savoir si l'adresse figure dans la liste d'exclusion
 * (RGT-…). Sans clé de transmission inscrite, ou quand le robot n'a jamais
 * fonctionné sur cette base, la recherche répond sans cette demande
 * (lookupReference null) ; sa ligne de journal est toujours écrite.
 */
export async function findRights(
  db: ProspectionDb,
  input: {
    openId: string;
    email: string;
    handoffPublicKey?: string | null;
    now?: Date;
  }
) {
  const email = emailOrRefuse(input.email);
  const contacts = holdingsForScreen(
    await readHoldings(db, email, { forExport: false })
  );
  const pendingFiles = await pendingImportFilesHolding(db, email);
  const robot = await readRobotState(db, input.now);
  const sealed =
    robot.presence === "never_seen"
      ? null
      : sealForHandOff(
          "email",
          email,
          input.handoffPublicKey === undefined
            ? EXCLUSION_HANDOFF_PUBLIC_KEY
            : input.handoffPublicKey
        );
  const lookupReference = sealed ? prospectionReference("RGT-") : null;
  const exclusionLookup: RightsExclusionLookup =
    robot.presence === "never_seen"
      ? "robot_never_seen"
      : lookupReference
        ? "requested"
        : "no_key";
  const journal = adminAuditInsert(db, {
    openId: input.openId,
    action: "rights_lookup",
    entityType: "rights_lookup",
    entityRef: lookupReference,
    metadata: {
      contacts: contacts.length,
      sealed: sealed !== null,
      robot: robot.presence,
      pending_files: pendingFiles.length,
    },
  });
  if (sealed && lookupReference)
    await db.batch([
      db.execute(sql`
        INSERT INTO "prospection"."prosp_rights_lookups" ("reference", "sealed_address", "requested_by")
        VALUES (${lookupReference}, ${sealed}, ${`admin:${adminActorRef(input.openId)}`})`),
      journal,
    ]);
  else await journal;
  return {
    email,
    contacts,
    pendingFiles,
    lookupReference,
    exclusionLookup,
    robot,
  };
}

export type RightsSuppression = {
  reference: string;
  /** `email` : l'adresse elle-même ; `domain` : le domaine de son établissement. */
  scope: SuppressionScope;
  reason: string;
  origin: string;
  created_at: string;
};

export const RIGHTS_LOOKUP_PENDING_MESSAGE =
  "Attendez la réponse du robot sur la liste d'exclusion (une minute environ), puis exportez.";

/** L'export attend la réponse d'un robot silencieux : elle viendra à son prochain passage. */
export const rightsLookupSilentMessage = (since: string | null) =>
  `${robotNotRunningText("silent", since)} : sa réponse sur la liste d'exclusion viendra à son prochain passage, et l'export l'attend.`;

export const RIGHTS_LOOKUP_UNREADABLE_MESSAGE =
  "Le robot n'a pas pu lire cette recherche : relancez-la, puis exportez.";

/** Un export sans recherche RGT-… alors que le robot a déjà fonctionné : sa liste d'exclusion est à consulter. */
export const RIGHTS_LOOKUP_REQUIRED_MESSAGE =
  "Le robot de prospection a déjà fonctionné sur cette base : l'export attend sa réponse sur la liste d'exclusion. Relancez la recherche, puis exportez.";

/**
 * La réponse du robot à une recherche : en cours tant qu'il ne l'a pas
 * traitée (au tick suivant) ; tant qu'elle est en cours, l'état du robot,
 * pour dire s'il répondra bientôt ou à son prochain passage.
 */
export async function rightsLookupResult(
  db: ProspectionDb,
  input: { lookupReference: string; now?: Date }
) {
  const [row] = await db
    .select({
      processedAt: prospRightsLookups.processedAt,
      result: prospRightsLookups.result,
    })
    .from(prospRightsLookups)
    .where(eq(prospRightsLookups.reference, input.lookupReference))
    .limit(1);
  if (!row)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Recherche introuvable.",
    });
  const result = row.processedAt
    ? jsonValue<RightsSuppression[] | { unreadable?: boolean }>(row.result, [])
    : [];
  const robot: RobotState | null = row.processedAt
    ? null
    : await readRobotState(db, input.now);
  return {
    state: row.processedAt ? ("traité" as const) : ("en_cours" as const),
    suppressions: Array.isArray(result) ? result : [],
    /** Le robot n'a pas pu ouvrir l'adresse scellée : relancer la recherche. */
    unreadable: !Array.isArray(result) && result.unreadable === true,
    /** L'état du robot tant que la recherche est en cours ; null une fois traitée. */
    robot,
  };
}

/**
 * L'export remis à la personne (art. 15) : ce que la prospection détient,
 * les inscriptions de son adresse dans la liste d'exclusion, et les
 * fichiers déposés pas encore traités dont le texte la contient. Refusé
 * tant que le robot n'a pas répondu à la recherche (ou n'a pas pu la
 * lire) : la réponse serait incomplète. Sauf quand le robot n'a jamais
 * fonctionné sur cette base : sa liste d'exclusion est vide, l'export se
 * fait sans elle et le dit (listeExclusionConsultee: false, avec la
 * note). Une exclusion du domaine de son établissement n'y figure pas :
 * elle porte sur l'établissement, pas sur la personne, et pourrait
 * révéler le geste d'un tiers.
 */
export async function exportRights(
  db: ProspectionDb,
  input: {
    openId: string;
    email: string;
    lookupReference: string | null;
    now?: Date;
  }
) {
  const email = emailOrRefuse(input.email);
  const now = input.now ?? new Date();
  const lookup =
    input.lookupReference === null
      ? null
      : await rightsLookupResult(db, {
          lookupReference: input.lookupReference,
          now,
        });
  const refuse = (message: string): never => {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message });
  };
  if (lookup?.state === "traité" && lookup.unreadable)
    refuse(RIGHTS_LOOKUP_UNREADABLE_MESSAGE);
  const consulted = lookup?.state === "traité";
  if (!consulted) {
    const robot = lookup?.robot ?? (await readRobotState(db, now));
    // Un robot qui a déjà fonctionné a une liste d'exclusion : elle doit avoir répondu.
    if (robot.presence !== "never_seen")
      refuse(
        lookup === null
          ? RIGHTS_LOOKUP_REQUIRED_MESSAGE
          : robot.presence === "silent"
            ? rightsLookupSilentMessage(robot.since)
            : RIGHTS_LOOKUP_PENDING_MESSAGE
      );
  }
  const contacts = holdingsForExport(
    await readHoldings(db, email, { forExport: true })
  );
  const pendingFiles = await pendingImportFilesHolding(db, email);
  await adminAuditInsert(db, {
    openId: input.openId,
    action: "rights_exported",
    entityType: "rights_lookup",
    entityRef: input.lookupReference,
    metadata: {
      contacts: contacts.length,
      lookup: consulted ? "traité" : "robot_never_seen",
      pending_files: pendingFiles.length,
    },
  });
  return {
    filename: `donnees-prospection-${now.toISOString().slice(0, 10)}.json`,
    content: JSON.stringify(
      {
        genereLe: now.toISOString(),
        adresse: email,
        contacts,
        listeExclusion: (consulted ? lookup.suppressions : [])
          .filter(row => row.scope !== "domain")
          .map(row => ({
            reference: row.reference,
            motif: label(SUPPRESSION_REASON_LABELS, row.reason),
            origine: label(SUPPRESSION_ORIGIN_LABELS, row.origin),
            inscriteLe: when(row.created_at),
          })),
        listeExclusionConsultee: consulted,
        ...(consulted
          ? {}
          : { noteListeExclusion: RIGHTS_EXPORT_NEVER_SEEN_NOTE }),
        fichiersDeposesNonTraites: {
          nombre: pendingFiles.length,
          references: pendingFiles,
          note: RIGHTS_EXPORT_PENDING_FILES_NOTE,
        },
      },
      null,
      2
    ),
  };
}

export const GDPR_REQUEST_MISMATCH_MESSAGE =
  "La demande RGPD ne porte pas sur cette adresse : vérifiez la référence, ou effacez sans référence.";

/**
 * La référence G… donnée à l'effacement : une demande RGPD qui existe et
 * porte sur la même adresse (comparée sous la forme que le robot reçoit).
 * Sans cette vérification, une faute de frappe ou la référence d'une autre
 * personne ferait passer sa demande pour « déjà transmise ».
 */
async function requireMatchingGdprRequest(
  db: ProspectionDb,
  sourceRef: string,
  email: string
) {
  const [request] = await db
    .select({ email: gdprRequests.email })
    .from(gdprRequests)
    .where(eq(gdprRequests.trackingId, sourceRef))
    .limit(1);
  if (!request)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Demande RGPD introuvable.",
    });
  if (handOffValue("email", request.email) !== email)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: GDPR_REQUEST_MISMATCH_MESSAGE,
    });
}

/** L'adresse est celle d'un contact (non effacé) de la prospection. */
async function isHeldByProspection(db: ProspectionDb, email: string) {
  const [held] = await db
    .select({ id: prospContacts.id })
    .from(prospContacts)
    .where(eq(prospContacts.email, email))
    .limit(1);
  return held !== undefined;
}

/**
 * « Effacer » : une transmission scellée (motif effacement, origine
 * rights_request, référence de la demande RGPD vérifiée), que le robot
 * inscrit et dont il efface aussitôt les contacts, même à l'arrêt
 * (décision 21). Règle patient (design § 7.5.3) : une adresse que la
 * prospection ne détient pas et que le site connaît comme patient n'est
 * transmise que par le propriétaire, qui confirme l'adresse
 * professionnelle avec un motif (journal opposition_override). Une
 * adresse que la prospection détient déjà s'efface sans confirmation :
 * son empreinte est déjà dans le schéma, rien de nouveau n'y entre.
 */
export async function eraseRights(
  db: ProspectionDb,
  input: {
    openId: string;
    isOwner?: boolean;
    email: string;
    gdprRequestReference?: string | null;
    override?: OwnerOverride;
    handoffPublicKey?: string | null;
  }
) {
  const email = emailOrRefuse(input.email);
  const sourceRef = input.gdprRequestReference
    ? handOffSourceRef(input.gdprRequestReference.trim())
    : null;
  if (input.gdprRequestReference && sourceRef === null)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Référence de demande RGPD invalide.",
    });
  const sealed = sealOrRefuse(
    "email",
    email,
    input.handoffPublicKey === undefined
      ? EXCLUSION_HANDOFF_PUBLIC_KEY
      : input.handoffPublicKey
  );
  if (sourceRef) await requireMatchingGdprRequest(db, sourceRef, email);
  const patient =
    !(await isHeldByProspection(db, email)) &&
    (await isPatientAddress(db, email));
  const override = patient
    ? requireOwnerOverride(input.isOwner === true, input.override)
    : undefined;
  const actor = `admin:${adminActorRef(input.openId)}`;
  await db.batch([
    prospectionHandOffInsert(db, {
      sealed,
      scope: "email",
      reason: "erasure",
      origin: "rights_request",
      sourceRef,
      requestedBy: actor,
    }),
    ...(override
      ? [
          adminAuditInsert(db, {
            openId: input.openId,
            action: "opposition_override",
            entityType: "handoff",
            entityRef: sourceRef,
            metadata: {
              scope: "email",
              origin: "rights_request",
              opposition_reason: "erasure",
              reason: journalReason(override.reason),
            },
          }),
        ]
      : []),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "rights_erasure_requested",
      entityType: "handoff",
      entityRef: sourceRef,
      metadata: { scope: "email", origin: "rights_request" },
    }),
  ]);
  return { requested: true as const, override: override !== undefined };
}
