import { domainToASCII } from "node:url";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appointments,
  contactMessages,
  gdprRequests,
  medicalQuestions,
} from "../../../drizzle/schema";
import {
  prospAuditLogs,
  prospContacts,
  prospImportFiles,
  prospRightsLookups,
  prospSources,
  prospStatus,
  prospSuppressionInbox,
  prospSuppressions,
} from "../../../drizzle/prospectionSchema";
import { SEALED_ADDRESS_PATTERN } from "../../../shared/prospection/constants";
import {
  importRefusalLabel,
  importRobotAbsentMessage,
  PATIENT_REFUSAL_PREFIX,
} from "../../../shared/prospection/labels";
import type { TrpcContext } from "../../_core/context";
import { formatTrpcErrorShape, INVALID_INPUT_MESSAGE } from "../../_core/trpc";
import {
  createMemoryPg,
  pgTimestamp,
  type MemoryPg,
} from "../../testing/memoryPgProxy";

const state = vi.hoisted(() => ({
  memory: null as null | { db: unknown },
  mfa: true,
  broken: null as number | null,
}));

vi.mock("../../db", () => ({ getDb: async () => state.memory?.db ?? null }));
vi.mock("../../adminMfa", async importOriginal => ({
  ...(await importOriginal<typeof import("../../adminMfa")>()),
  isAdminMfaVerified: vi.fn(async () => state.mfa),
}));
// La clé publique de transmission, tirée pour ces tests (le code n'en inscrit aucune).
vi.mock("../../exclusionHandoff", async importOriginal => {
  const original =
    await importOriginal<typeof import("../../exclusionHandoff")>();
  return {
    ...original,
    EXCLUSION_HANDOFF_PUBLIC_KEY: original.generateHandoffKeyPair().publicKeyX,
  };
});
// La vérification de la chaîne est une fonction de la base (prospection.verify_audit_chain).
vi.mock("../../prospectionAdmin/status", async importOriginal => ({
  ...(await importOriginal<typeof import("../../prospectionAdmin/status")>()),
  verifyJournalChain: vi.fn(async () => state.broken),
}));

import { appRouter } from "../../routers";
import { PATIENT_ADDRESS_NOTICE } from "../../prospectionAdmin/handoff";
import {
  IMPORT_NOT_CANCELLABLE_MESSAGE,
  IMPORT_TOO_LARGE_MESSAGE,
  patientContactsMessage,
  patientOppositionsMessage,
  pendingImportFilesHolding,
} from "../../prospectionAdmin/imports";
import type { ProspectionDb } from "../../prospectionAdmin/journal";
import { PATIENT_OVERRIDE_REQUIRED_MESSAGE } from "../../prospectionAdmin/oppositions";
import {
  GDPR_REQUEST_MISMATCH_MESSAGE,
  RIGHTS_LOOKUP_PENDING_MESSAGE,
  RIGHTS_LOOKUP_REQUIRED_MESSAGE,
  RIGHTS_LOOKUP_UNREADABLE_MESSAGE,
  rightsLookupSilentMessage,
} from "../../prospectionAdmin/rights";
import {
  ALREADY_HANDED_OFF_MESSAGE,
  REQUEST_TYPE_REFUSED_MESSAGE,
} from "../../prospectionAdmin/siteOppositions";

/**
 * L'onglet Prospection côté serveur (design § 8.1, § 9) : accès réservé à
 * l'administrateur dont la sécurité est vérifiée ; levée de l'arrêt par le
 * propriétaire seul, avec confirmation et motif ; envois de fichiers
 * bornés ; oppositions reçues par le site transmises une seule fois ;
 * adresse connue comme patient transmise seulement avec la confirmation
 * du propriétaire ; export du journal neutralisé pour un tableur et fermé
 * par la tête de la chaîne.
 */

const OWNER = "user_owner";
const OTHER_ADMIN = "user_assistant";
const SEALED = new RegExp(SEALED_ADDRESS_PATTERN);
const MINUTE_MS = 60_000;
let memory: MemoryPg;

/** Les marques du robot dans prosp_status (null : jamais écrite, comme 0007 les laisse). */
function robotMarks(marks: {
  heartbeatAt?: Date | null;
  dailyAt?: Date | null;
}) {
  const [row] = memory.rows(prospStatus);
  row!.heartbeat_at = marks.heartbeatAt ? pgTimestamp(marks.heartbeatAt) : null;
  row!.daily_at = marks.dailyAt ? pgTimestamp(marks.dailyAt) : null;
}

/** Un robot en service : battement à l'instant, passe quotidienne pas encore faite. */
const robotAlive = () => robotMarks({ heartbeatAt: new Date() });

function context(
  openId: string,
  role: "admin" | "user" = "admin"
): TrpcContext {
  return {
    user: {
      id: 1,
      openId,
      name: null,
      email: null,
      loginMethod: null,
      role,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSignedIn: new Date(),
    },
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {
      clearCookie: vi.fn(),
      cookie: vi.fn(),
    } as unknown as TrpcContext["res"],
  } as TrpcContext;
}

const caller = (openId = OWNER, role: "admin" | "user" = "admin") =>
  appRouter.createCaller(context(openId, role)).admin.prospection;

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    return {
      code: (error as TRPCError).code,
      message: (error as TRPCError).message,
    };
  }
  throw new Error("expected a refusal");
}

/** Le message que l'onglet affiche d'un refus : celui que le formateur d'erreurs du site envoie (D3-01). */
async function shownMessage(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    const { code, message } = error as TRPCError;
    return formatTrpcErrorShape(
      { message, code: -32600, data: { code } },
      error as TRPCError
    ).message;
  }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  vi.stubEnv("CLERK_OWNER_USER_ID", OWNER);
  state.mfa = true;
  state.broken = null;
  memory = createMemoryPg([
    appointments,
    contactMessages,
    gdprRequests,
    medicalQuestions,
    prospAuditLogs,
    prospContacts,
    prospImportFiles,
    prospRightsLookups,
    prospSources,
    prospStatus,
    prospSuppressionInbox,
    prospSuppressions,
  ]);
  // La ligne que 0007 insère, marques nulles : le robot n'a jamais tourné (état de la production).
  memory.seed(prospStatus, [{ id: 1 }]);
  state.memory = memory;
});

afterEach(() => {
  vi.unstubAllEnvs();
  state.memory = null;
});

describe("accès à admin.prospection", () => {
  it("refuse un compte qui n'est pas administrateur, et un administrateur sans validation de sécurité", async () => {
    expect(await refusal(caller(OWNER, "user").status())).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(
      await refusal(
        caller(OWNER, "user").control.stop({ reason: "essai d'arrêt" })
      )
    ).toMatchObject({ code: "FORBIDDEN" });
    state.mfa = false;
    expect(await refusal(caller().attention())).toMatchObject({
      code: "FORBIDDEN",
      message: "Validation de sécurité administrateur requise (10003)",
    });
    expect(memory.statements).toHaveLength(0);
  });

  it("refuse la levée de l'arrêt sans confirmation, avec un motif court, ou par un autre administrateur", async () => {
    const lift = (openId: string, input: unknown) =>
      caller(openId).control.lift(input as { reason: string; confirmed: true });
    expect(
      await refusal(lift(OWNER, { reason: "Incident résolu, reprise." }))
    ).toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await refusal(
        lift(OWNER, { reason: "Incident résolu, reprise.", confirmed: false })
      )
    ).toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await refusal(lift(OWNER, { reason: "court", confirmed: true }))
    ).toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(
      await refusal(
        lift(OTHER_ADMIN, {
          reason: "Incident résolu, reprise.",
          confirmed: true,
        })
      )
    ).toEqual({
      code: "FORBIDDEN",
      message: "Seul le propriétaire lève l'arrêt général.",
    });
    expect(memory.statements).toHaveLength(0);
  });
});

describe("envois de fichiers", () => {
  it("refuse un fichier de plus de 600 000 octets, compté en caractères comme en octets", async () => {
    const upload = (csvText: string) =>
      caller().imports.upload({
        kind: "contacts",
        sourceReference: "SRC-AAAAAAAAAAAA",
        csvText,
      });
    expect(await refusal(upload("a".repeat(600_001)))).toEqual({
      code: "BAD_REQUEST",
      message: expect.stringContaining(IMPORT_TOO_LARGE_MESSAGE),
    });
    // 300 001 caractères accentués : moins de 600 000 caractères, plus de 600 000 octets.
    expect(await refusal(upload(`email\n${"é".repeat(300_001)}`))).toEqual({
      code: "BAD_REQUEST",
      message: IMPORT_TOO_LARGE_MESSAGE,
    });
    expect(memory.rows(prospImportFiles)).toHaveLength(0);
  });

  it("refuse un fichier sans colonne source avant toute lecture de la base", async () => {
    expect(
      await refusal(
        caller().imports.upload({
          kind: "establishments",
          sourceReference: "SRC-AAAAAAAAAAAA",
          csvText: "nom;type;pays\nClinique;clinique;FR\n",
        })
      )
    ).toEqual({
      code: "BAD_REQUEST",
      message:
        "Colonne « source » manquante : chaque ligne doit nommer la source du fichier",
    });
    expect(memory.statements).toHaveLength(0);
  });
});

describe("oppositions reçues par le site", () => {
  function seedRequests() {
    memory.seed(gdprRequests, [
      {
        tracking_id: "G-ACCES",
        name: "A",
        email: "acces@clinique.test",
        request_type: "access",
      },
      {
        tracking_id: "G-OPPO",
        name: "B",
        email: "oppo@clinique.test",
        request_type: "objection",
      },
      {
        tracking_id: "G-EFFAC",
        name: "C",
        email: "effac@clinique.test",
        request_type: "deletion",
      },
      {
        tracking_id: "G-LIMIT",
        name: "D",
        email: "limit@clinique.test",
        request_type: "restriction",
      },
      {
        tracking_id: "G-RETRAIT",
        name: "E",
        email: "retrait@clinique.test",
        request_type: "consent_withdrawal",
      },
    ]);
  }

  it("transmet une demande d'opposition, d'effacement, de limitation ou de retrait, une seule fois", async () => {
    seedRequests();
    const fromRequest = (trackingId: string) =>
      caller().oppositions.fromGdprRequest({ trackingId });
    expect(await refusal(fromRequest("G-ACCES"))).toEqual({
      code: "BAD_REQUEST",
      message: REQUEST_TYPE_REFUSED_MESSAGE,
    });
    for (const trackingId of ["G-OPPO", "G-EFFAC", "G-LIMIT", "G-RETRAIT"])
      await expect(fromRequest(trackingId)).resolves.toEqual({
        handedOff: true,
        sourceRef: trackingId,
      });
    expect(await refusal(fromRequest("G-OPPO"))).toEqual({
      code: "CONFLICT",
      message: ALREADY_HANDED_OFF_MESSAGE,
    });
    const inbox = memory.rows(prospSuppressionInbox);
    expect(
      inbox.map(row => [row.source_ref, row.reason, row.origin, row.scope])
    ).toEqual([
      ["G-OPPO", "opposition", "site_gdpr_request", "email"],
      ["G-EFFAC", "erasure", "site_gdpr_request", "email"],
      ["G-LIMIT", "limitation", "site_gdpr_request", "email"],
      ["G-RETRAIT", "consent_withdrawal", "site_gdpr_request", "email"],
    ]);
    for (const row of inbox) expect(row.sealed_address).toMatch(SEALED);
    expect(JSON.stringify(inbox)).not.toContain("@");
    const journal = memory.rows(prospAuditLogs);
    expect(
      journal.map(row => [row.action, row.entity_ref, row.actor_kind])
    ).toEqual([
      ["opposition_handed_off", "G-OPPO", "admin"],
      ["opposition_handed_off", "G-EFFAC", "admin"],
      ["opposition_handed_off", "G-LIMIT", "admin"],
      ["opposition_handed_off", "G-RETRAIT", "admin"],
    ]);
    expect(JSON.stringify(journal)).not.toContain("@");
  });

  it("refuse une demande déjà inscrite par le robot (exclusion portant sa référence)", async () => {
    seedRequests();
    memory.seed(prospSuppressions, [
      {
        reference: "OPP-AAAAAAAAAAAA",
        scope: "email",
        fingerprint: "a".repeat(64),
        reason: "opposition",
        origin: "site_gdpr_request",
        source_ref: "G-OPPO",
      },
    ]);
    expect(
      await refusal(
        caller().oppositions.fromGdprRequest({ trackingId: "G-OPPO" })
      )
    ).toEqual({ code: "CONFLICT", message: ALREADY_HANDED_OFF_MESSAGE });
    expect(memory.rows(prospSuppressionInbox)).toHaveLength(0);
  });
});

describe("oppositions reçues par le site : ce qui reste à transmettre", () => {
  it("compte une demande close mais pas une demande refusée ; une demande dont seule la ligne de journal reste est déjà transmise", async () => {
    memory.seed(gdprRequests, [
      {
        tracking_id: "G-CLOSE",
        name: "A",
        email: "close@clinique.test",
        request_type: "objection",
        status: "completed",
      },
      {
        tracking_id: "G-REFUS",
        name: "B",
        email: "refus@clinique.test",
        request_type: "deletion",
        status: "rejected",
      },
      {
        tracking_id: "G-JOURNAL",
        name: "C",
        email: "journal@clinique.test",
        request_type: "objection",
      },
    ]);
    // Transmise, puis vidée de la boîte de dépôt par le robot (adresse déjà exclue sous une autre référence).
    memory.seed(prospAuditLogs, [
      {
        chain_seq: 1,
        actor_kind: "admin",
        actor_ref: OWNER,
        action: "opposition_handed_off",
        entity_type: "handoff",
        entity_ref: "G-JOURNAL",
        metadata: {},
        row_hash: "a".repeat(64),
      },
    ]);
    const pending = await caller().oppositions.pendingFromSite();
    expect(pending.count).toBe(1);
    expect(pending.items.map(item => item.trackingId)).toEqual(["G-CLOSE"]);
    expect(
      await refusal(
        caller().oppositions.fromGdprRequest({ trackingId: "G-JOURNAL" })
      )
    ).toEqual({ code: "CONFLICT", message: ALREADY_HANDED_OFF_MESSAGE });
    await expect(
      caller().oppositions.fromGdprRequest({ trackingId: "G-CLOSE" })
    ).resolves.toEqual({ handedOff: true, sourceRef: "G-CLOSE" });
    expect((await caller().oppositions.pendingFromSite()).count).toBe(0);
  });
});

const PATIENT_QUESTION = {
  tracking_id: "QMED-9",
  first_name: "P",
  last_name: "Test",
  email: "patient@clinique.test",
  phone: "+33611111111",
  question: "Question santé",
  status: "answered",
};
const OWNER_OVERRIDE = {
  confirmed: true as const,
  reason: "Adresse professionnelle confirmée par écrit",
};

describe("oppositions reçues par le site : adresse connue comme patient", () => {
  it("une demande close d'un patient ne compte pas à transmettre ; le propriétaire seul la transmet, et elle quitte alors la liste", async () => {
    memory.seed(medicalQuestions, [PATIENT_QUESTION]);
    memory.seed(gdprRequests, [
      {
        tracking_id: "G-PAT",
        name: "P",
        email: "Patient@Clinique.test",
        request_type: "objection",
        status: "completed",
      },
      {
        tracking_id: "G-PRO",
        name: "Q",
        email: "achats@clinique.test",
        request_type: "deletion",
      },
    ]);
    const pending = await caller().oppositions.pendingFromSite();
    expect(pending.count).toBe(1);
    expect(pending.items.map(item => item.trackingId)).toEqual(["G-PRO"]);
    expect(pending.patient).toEqual({
      count: 1,
      items: [expect.objectContaining({ trackingId: "G-PAT" })],
    });
    // L'adresse ne quitte jamais le serveur.
    expect(JSON.stringify(pending)).not.toContain("@");

    const fromRequest = (openId: string, input: Record<string, unknown>) =>
      caller(openId).oppositions.fromGdprRequest({
        trackingId: "G-PAT",
        ...input,
      });
    expect(await refusal(fromRequest(OWNER, {}))).toEqual({
      code: "PRECONDITION_FAILED",
      message: PATIENT_ADDRESS_NOTICE,
    });
    expect(
      await refusal(fromRequest(OTHER_ADMIN, { override: OWNER_OVERRIDE }))
    ).toEqual({
      code: "PRECONDITION_FAILED",
      message: PATIENT_OVERRIDE_REQUIRED_MESSAGE,
    });
    expect(
      await refusal(
        fromRequest(OWNER, {
          override: { confirmed: true, reason: "trop court" },
        })
      )
    ).toMatchObject({ code: "BAD_REQUEST" });
    expect(memory.rows(prospSuppressionInbox)).toHaveLength(0);

    await expect(
      fromRequest(OWNER, { override: OWNER_OVERRIDE })
    ).resolves.toEqual({ handedOff: true, sourceRef: "G-PAT", override: true });
    expect(
      memory
        .rows(prospSuppressionInbox)
        .map(row => [row.source_ref, row.origin, row.reason])
    ).toEqual([["G-PAT", "admin_override", "opposition"]]);
    const journal = memory.rows(prospAuditLogs);
    expect(journal.map(row => [row.action, row.entity_ref])).toEqual([
      ["opposition_override", "G-PAT"],
    ]);
    expect(JSON.stringify(journal)).not.toContain("@");
    // Transmise : elle quitte les deux listes, et un second envoi est « Déjà transmise ».
    const after = await caller().oppositions.pendingFromSite();
    expect(after.count).toBe(1);
    expect(after.patient).toEqual({ count: 0, items: [] });
    expect(
      await refusal(fromRequest(OWNER, { override: OWNER_OVERRIDE }))
    ).toEqual({ code: "CONFLICT", message: ALREADY_HANDED_OFF_MESSAGE });
  });

  it("un message de contact d'un patient (C…) se transmet par le propriétaire seul, avec la confirmation", async () => {
    memory.seed(medicalQuestions, [PATIENT_QUESTION]);
    memory.seed(contactMessages, [
      {
        tracking_id: "C-PAT",
        name: "P",
        email: "patient@clinique.test",
        phone: "+33600000000",
        message: "Ne plus me contacter",
      },
    ]);
    expect(
      await refusal(
        caller(OTHER_ADMIN).oppositions.fromContactMessage({
          trackingId: "C-PAT",
        })
      )
    ).toEqual({ code: "PRECONDITION_FAILED", message: PATIENT_ADDRESS_NOTICE });
    expect(
      await refusal(
        caller(OTHER_ADMIN).oppositions.fromContactMessage({
          trackingId: "C-PAT",
          override: OWNER_OVERRIDE,
        })
      )
    ).toEqual({
      code: "PRECONDITION_FAILED",
      message: PATIENT_OVERRIDE_REQUIRED_MESSAGE,
    });
    await expect(
      caller().oppositions.fromContactMessage({
        trackingId: "C-PAT",
        override: OWNER_OVERRIDE,
      })
    ).resolves.toEqual({ handedOff: true, sourceRef: "C-PAT", override: true });
    expect(
      memory.rows(prospAuditLogs).map(row => [row.action, row.entity_ref])
    ).toEqual([["opposition_override", "C-PAT"]]);
  });
});

describe("imports contrôlés : règle patient", () => {
  const SOURCE_REFERENCE = "SRC-AAAAAAAAAAAA";
  beforeEach(robotAlive);
  function seedSource() {
    memory.seed(prospSources, [
      {
        reference: SOURCE_REFERENCE,
        name: "Liste officielle",
        kind: "official_list",
        public_label: "Liste officielle",
        license_terms: "Licence ouverte",
        terms_ok: true,
        created_by: "admin:test",
      },
    ]);
  }
  const OPPOSITIONS =
    "adresse;motif\nachats@clinique.test;opposition\nPATIENT@clinique.test;opposition\nclinique-voisine.test;refus\n";

  it("un fichier d'oppositions portant une adresse de patient n'est déposé que par le propriétaire, avec la confirmation", async () => {
    seedSource();
    memory.seed(medicalQuestions, [PATIENT_QUESTION]);
    const upload = (openId: string, override?: typeof OWNER_OVERRIDE) =>
      caller(openId).imports.upload({
        kind: "oppositions",
        sourceReference: SOURCE_REFERENCE,
        csvText: OPPOSITIONS,
        override,
      });
    expect(await refusal(upload(OTHER_ADMIN))).toEqual({
      code: "PRECONDITION_FAILED",
      message: patientOppositionsMessage([3]),
    });
    expect(await refusal(upload(OTHER_ADMIN, OWNER_OVERRIDE))).toEqual({
      code: "PRECONDITION_FAILED",
      message: PATIENT_OVERRIDE_REQUIRED_MESSAGE,
    });
    expect(memory.rows(prospImportFiles)).toHaveLength(0);
    const { reference } = await upload(OWNER, OWNER_OVERRIDE);
    expect(reference).toMatch(/^IMP-/);
    const journal = memory.rows(prospAuditLogs);
    expect(journal.map(row => [row.action, row.entity_ref])).toEqual([
      ["opposition_override", reference],
      ["import_uploaded", reference],
    ]);
    expect(JSON.stringify(journal)).not.toContain("@");
  });

  it("un fichier de contacts portant une adresse de patient est refusé, même par le propriétaire", async () => {
    seedSource();
    memory.seed(appointments, [
      {
        tracking_id: "APT-9",
        customer_name: "R",
        customer_email: "rdv@clinique.test",
        customer_phone: "+33622222222",
        request_details: "Motif",
        appointment_date: new Date("2026-12-01T10:00:00Z"),
        base_price: "100.00",
        final_price: "100.00",
        payment_status: "completed",
        appointment_status: "completed",
      },
    ]);
    const csvText =
      "source;établissement;email;date de collecte\nListe officielle;clinique.test;direction@clinique.test;2026-12-20\nListe officielle;clinique.test;RDV@clinique.test;2026-12-20\n";
    for (const openId of [OTHER_ADMIN, OWNER])
      expect(
        await refusal(
          caller(openId).imports.upload({
            kind: "contacts",
            sourceReference: SOURCE_REFERENCE,
            csvText,
            override: OWNER_OVERRIDE,
          })
        )
      ).toEqual({ code: "BAD_REQUEST", message: patientContactsMessage([3]) });
    expect(memory.rows(prospImportFiles)).toHaveLength(0);
    // Sans l'adresse du patient, le fichier passe, déposé par tout administrateur.
    await expect(
      caller(OTHER_ADMIN).imports.upload({
        kind: "contacts",
        sourceReference: SOURCE_REFERENCE,
        csvText: csvText.split("\n").slice(0, 2).join("\n"),
      })
    ).resolves.toMatchObject({ reference: expect.stringMatching(/^IMP-/) });
  });

  it("un fichier refusé ne se redépose pas à l'identique : le message dit de le modifier", async () => {
    seedSource();
    const csvText = "adresse\nachats@clinique.test\n";
    const upload = (text: string) =>
      caller().imports.upload({
        kind: "oppositions",
        sourceReference: SOURCE_REFERENCE,
        csvText: text,
      });
    const { reference } = await upload(csvText);
    const [row] = memory.rows(prospImportFiles);
    row!.status = "refused";
    row!.csv_text = null;
    expect(await refusal(upload(csvText))).toEqual({
      code: "CONFLICT",
      message: expect.stringContaining(
        `(${reference}) et refusé. Un fichier identique ne peut pas être déposé de nouveau : modifiez-le d'abord`
      ),
    });
    // Une ligne vide ajoutée change le fichier sans changer son contenu.
    await expect(upload(`${csvText}\n`)).resolves.toMatchObject({
      reference: expect.stringMatching(/^IMP-/),
    });
  });
});

describe("imports contrôlés : robot pas en service", () => {
  const SOURCE_REFERENCE = "SRC-AAAAAAAAAAAA";
  const CONTACTS =
    "source;établissement;email;date de collecte\nListe officielle;clinique.test;direction@clinique.test;2026-12-20\n";
  const ESTABLISHMENTS =
    "source;nom;type;pays\nListe officielle;Clinique du Parc;clinique;FR\n";
  const OPPOSITIONS = "adresse;motif\nachats@clinique.test;opposition\n";
  const BACKUP = `portée;empreinte;motif;origine\nemail;${"a".repeat(64)};opposition;admin_manual\n`;
  beforeEach(() => {
    memory.seed(prospSources, [
      {
        reference: SOURCE_REFERENCE,
        name: "Liste officielle",
        kind: "official_list",
        public_label: "Liste officielle",
        license_terms: "Licence ouverte",
        terms_ok: true,
        created_by: "admin:test",
      },
    ]);
  });
  const upload = (
    kind: "establishments" | "contacts" | "oppositions" | "exclusion_backup",
    csvText: string
  ) =>
    caller().imports.upload({
      kind,
      sourceReference: kind === "exclusion_backup" ? null : SOURCE_REFERENCE,
      csvText,
    });

  it("refuse établissements, contacts et oppositions tant que le robot n'a jamais tourné ; la sauvegarde des exclusions passe", async () => {
    const neverSeen = {
      code: "PRECONDITION_FAILED",
      message: importRobotAbsentMessage("never_seen", null),
    };
    expect(await refusal(upload("establishments", ESTABLISHMENTS))).toEqual(
      neverSeen
    );
    expect(await refusal(upload("contacts", CONTACTS))).toEqual(neverSeen);
    expect(await refusal(upload("oppositions", OPPOSITIONS))).toEqual(
      neverSeen
    );
    expect(neverSeen.message).toContain("resteraient en clair dans la base");
    expect(neverSeen.message).toContain("« Ajouter une opposition »");
    expect(memory.rows(prospImportFiles)).toHaveLength(0);
    expect(memory.rows(prospAuditLogs)).toHaveLength(0);
    const { reference } = await upload("exclusion_backup", BACKUP);
    expect(memory.rows(prospImportFiles).map(row => row.reference)).toEqual([
      reference,
    ]);
  });

  it("refuse aussi pendant un silence du robot, en disant depuis quand ; l'accepte en service", async () => {
    const lastBeat = new Date(Date.now() - 20 * MINUTE_MS);
    robotMarks({ heartbeatAt: lastBeat });
    expect(await refusal(upload("contacts", CONTACTS))).toEqual({
      code: "PRECONDITION_FAILED",
      message: importRobotAbsentMessage("silent", lastBeat.toISOString()),
    });
    // Battement récent, mais passe quotidienne manquante depuis 30 heures : silencieux depuis elle.
    const lastDaily = new Date(Date.now() - 30 * 60 * MINUTE_MS);
    robotMarks({ heartbeatAt: new Date(), dailyAt: lastDaily });
    expect(await refusal(upload("oppositions", OPPOSITIONS))).toEqual({
      code: "PRECONDITION_FAILED",
      message: importRobotAbsentMessage("silent", lastDaily.toISOString()),
    });
    expect(memory.rows(prospImportFiles)).toHaveLength(0);
    robotAlive();
    await expect(upload("contacts", CONTACTS)).resolves.toMatchObject({
      reference: expect.stringMatching(/^IMP-/),
    });
    expect(memory.rows(prospAuditLogs).map(row => row.action)).toEqual([
      "import_uploaded",
    ]);
  });

  it("refuse un fichier qui n'est pas en UTF-8 avant toute lecture de la base", async () => {
    robotAlive();
    // « Hôpital » lu en UTF-8 depuis du Windows-1252 : l'octet 0xF4 devient U+FFFD.
    const latin1 = new TextDecoder().decode(
      new Uint8Array([
        ...new TextEncoder().encode("source;nom;type;pays\nListe officielle;H"),
        0xf4,
        ...new TextEncoder().encode("pital;clinique;FR\n"),
      ])
    );
    expect(latin1).toContain("\uFFFD");
    const statements = memory.statements.length;
    for (const kind of ["establishments", "oppositions"] as const)
      expect(await refusal(upload(kind, latin1))).toEqual({
        code: "BAD_REQUEST",
        message: importRefusalLabel("csv_not_utf8"),
      });
    expect(importRefusalLabel("csv_not_utf8")).toContain("« CSV UTF-8 »");
    expect(memory.statements).toHaveLength(statements);
    expect(memory.rows(prospImportFiles)).toHaveLength(0);
  });

  it("« Annuler le dépôt » : référence invalide, fichier introuvable ou qui n'attend plus, sans rien changer", async () => {
    memory.seed(prospImportFiles, [
      {
        reference: "IMP-AAAAAAAAAAAA",
        kind: "contacts",
        source_id: 1,
        file_sha256: "a".repeat(64),
        csv_text: null,
        status: "done",
        uploaded_by: "admin:test",
      },
      {
        reference: "IMP-BBBBBBBBBBBB",
        kind: "oppositions",
        source_id: 1,
        file_sha256: "b".repeat(64),
        csv_text: "adresse\nx@clinique.test\n",
        status: "processing",
        uploaded_by: "admin:test",
      },
    ]);
    expect(
      await refusal(caller().imports.cancel({ reference: "IMP-1" }))
    ).toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await refusal(caller().imports.cancel({ reference: "IMP-CCCCCCCCCCCC" }))
    ).toEqual({ code: "NOT_FOUND", message: "Fichier introuvable." });
    for (const reference of ["IMP-AAAAAAAAAAAA", "IMP-BBBBBBBBBBBB"])
      expect(await refusal(caller().imports.cancel({ reference }))).toEqual({
        code: "CONFLICT",
        message: IMPORT_NOT_CANCELLABLE_MESSAGE,
      });
    expect(
      memory.rows(prospImportFiles).map(row => [row.status, row.csv_text])
    ).toEqual([
      ["done", null],
      ["processing", "adresse\nx@clinique.test\n"],
    ]);
    expect(memory.rows(prospAuditLogs)).toHaveLength(0);
  });
});

describe("droits des personnes : fichiers déposés pas encore traités", () => {
  it("trouve l'adresse sans tenir compte de la casse, dans les fichiers déposés ou en traitement seulement, et ne rend que leurs références", async () => {
    const file = (
      reference: string,
      status: string,
      csvText: string | null,
      sha: string
    ) => ({
      reference,
      kind: "oppositions",
      source_id: 1,
      file_sha256: sha.repeat(64),
      csv_text: csvText,
      status,
      uploaded_by: "admin:test",
    });
    memory.seed(prospImportFiles, [
      file(
        "IMP-AAAAAAAAAAAA",
        "uploaded",
        "adresse\nJean_Dupont@Clinique.test\n",
        "a"
      ),
      file(
        "IMP-BBBBBBBBBBBB",
        "processing",
        "adresse\njean_dupont@clinique.test\n",
        "b"
      ),
      file("IMP-CCCCCCCCCCCC", "done", null, "c"),
      // « _ » pris à la lettre : « jeanXdupont » ne correspond pas.
      file(
        "IMP-DDDDDDDDDDDD",
        "uploaded",
        "adresse\njeanXdupont@clinique.test\n",
        "d"
      ),
      file(
        "IMP-EEEEEEEEEEEE",
        "uploaded",
        "adresse\nautre@clinique.test\n",
        "e"
      ),
    ]);
    const db = memory.db as unknown as ProspectionDb;
    await expect(
      pendingImportFilesHolding(db, "jean_dupont@clinique.test")
    ).resolves.toEqual(["IMP-AAAAAAAAAAAA", "IMP-BBBBBBBBBBBB"]);
    await expect(
      pendingImportFilesHolding(db, "personne@clinique.test")
    ).resolves.toEqual([]);
  });

  it("cherche aussi le domaine internationalisé écrit en Unicode", async () => {
    memory.seed(prospImportFiles, [
      {
        reference: "IMP-AAAAAAAAAAAA",
        kind: "contacts",
        source_id: 1,
        file_sha256: "a".repeat(64),
        csv_text:
          "source;établissement;email\nListe officielle;clinique-hélène.fr;direction@clinique-hélène.fr\n",
        status: "uploaded",
        uploaded_by: "admin:test",
      },
    ]);
    await expect(
      pendingImportFilesHolding(
        memory.db as unknown as ProspectionDb,
        `direction@${domainToASCII("clinique-hélène.fr")}`
      )
    ).resolves.toEqual(["IMP-AAAAAAAAAAAA"]);
  });
});

describe("droits des personnes : export", () => {
  it("refuse l'export tant que le robot n'a pas répondu, ou quand il n'a pas pu lire la recherche", async () => {
    robotAlive();
    memory.seed(prospRightsLookups, [
      {
        reference: "RGT-AAAAAAAAAAAA",
        sealed_address: "v1.a.b.c",
        requested_by: "admin:test",
      },
      {
        reference: "RGT-BBBBBBBBBBBB",
        requested_by: "admin:test",
        processed_at: new Date("2026-12-24T10:00:00Z"),
        result: { unreadable: true },
      },
    ]);
    const exportRights = (lookupReference: string) =>
      caller().rights.export({ email: "a@clinique.test", lookupReference });
    expect(await refusal(exportRights("RGT-AAAAAAAAAAAA"))).toEqual({
      code: "PRECONDITION_FAILED",
      message: RIGHTS_LOOKUP_PENDING_MESSAGE,
    });
    expect(await refusal(exportRights("RGT-BBBBBBBBBBBB"))).toEqual({
      code: "PRECONDITION_FAILED",
      message: RIGHTS_LOOKUP_UNREADABLE_MESSAGE,
    });
    expect(memory.rows(prospAuditLogs)).toHaveLength(0);
  });

  it("robot silencieux : la recherche attend son prochain passage, sans promettre une minute ; plus de relance automatique côté écran", async () => {
    const lastBeat = new Date("2026-12-28T13:05:00Z");
    robotMarks({ heartbeatAt: lastBeat });
    memory.seed(prospRightsLookups, [
      {
        reference: "RGT-AAAAAAAAAAAA",
        sealed_address: "v1.a.b.c",
        requested_by: "admin:test",
      },
    ]);
    const silent = rightsLookupSilentMessage(lastBeat.toISOString());
    expect(silent).toBe(
      "Le robot de prospection ne répond pas depuis le 28/12/2026 14:05 (heure de Paris) : sa réponse sur la liste d'exclusion viendra à son prochain passage, et l'export l'attend."
    );
    expect(silent).not.toContain("minute");
    await expect(
      caller().rights.lookupResult({ lookupReference: "RGT-AAAAAAAAAAAA" })
    ).resolves.toEqual({
      state: "en_cours",
      suppressions: [],
      unreadable: false,
      robot: { presence: "silent", since: lastBeat.toISOString() },
    });
    expect(
      await refusal(
        caller().rights.export({
          email: "a@clinique.test",
          lookupReference: "RGT-AAAAAAAAAAAA",
        })
      )
    ).toEqual({ code: "PRECONDITION_FAILED", message: silent });
    expect(memory.rows(prospAuditLogs)).toHaveLength(0);
  });

  it("sans recherche RGT-…, l'export n'est permis qu'à un robot jamais vu", async () => {
    for (const marks of [
      { heartbeatAt: new Date() },
      { heartbeatAt: new Date(Date.now() - 60 * MINUTE_MS) },
    ]) {
      robotMarks(marks);
      expect(
        await refusal(
          caller().rights.export({
            email: "a@clinique.test",
            lookupReference: null,
          })
        )
      ).toEqual({
        code: "PRECONDITION_FAILED",
        message: RIGHTS_LOOKUP_REQUIRED_MESSAGE,
      });
    }
    expect(memory.rows(prospAuditLogs)).toHaveLength(0);
  });

  it("ligne d'état du robot absente : tenu pour silencieux, jamais pour jamais vu ; ni export sans sa liste d'exclusion, ni fichier de données accepté", async () => {
    // 0007 pose la ligne ; seul un geste à la main l'enlève, et le robot peut alors tourner sans elle.
    memory.rows(prospStatus).splice(0);
    expect(
      await refusal(
        caller().rights.export({
          email: "a@clinique.test",
          lookupReference: null,
        })
      )
    ).toEqual({
      code: "PRECONDITION_FAILED",
      message: RIGHTS_LOOKUP_REQUIRED_MESSAGE,
    });
    memory.seed(prospSources, [
      {
        reference: "SRC-AAAAAAAAAAAA",
        name: "Liste officielle",
        kind: "official_list",
        public_label: "Liste officielle",
        license_terms: "Licence ouverte",
        terms_ok: true,
        created_by: "admin:test",
      },
    ]);
    expect(
      await refusal(
        caller().imports.upload({
          kind: "establishments",
          sourceReference: "SRC-AAAAAAAAAAAA",
          csvText:
            "source;nom;type;pays\nListe officielle;Clinique;clinique;FR\n",
        })
      )
    ).toEqual({
      code: "PRECONDITION_FAILED",
      message: importRobotAbsentMessage("silent", null),
    });
    expect(memory.rows(prospImportFiles)).toHaveLength(0);
    expect(memory.rows(prospAuditLogs)).toHaveLength(0);
  });
});

describe("droits des personnes : effacement", () => {
  it("refuse une référence G… inconnue ou d'une autre adresse ; une référence de la même adresse vaut transmission", async () => {
    memory.seed(gdprRequests, [
      {
        tracking_id: "G-VICTIME",
        name: "V",
        email: "b@hopital.test",
        request_type: "objection",
      },
      {
        tracking_id: "G-MEME",
        name: "M",
        email: "A@Clinique-Autre.test",
        request_type: "deletion",
      },
    ]);
    const erase = (gdprRequestReference: string) =>
      caller().rights.erase({
        email: "a@clinique-autre.test",
        gdprRequestReference,
      });
    expect(await refusal(erase("G-VICTIME"))).toEqual({
      code: "BAD_REQUEST",
      message: GDPR_REQUEST_MISMATCH_MESSAGE,
    });
    expect(await refusal(erase("G-INCONNUE"))).toEqual({
      code: "NOT_FOUND",
      message: "Demande RGPD introuvable.",
    });
    expect(memory.rows(prospSuppressionInbox)).toHaveLength(0);
    await expect(erase("G-MEME")).resolves.toEqual({
      requested: true,
      override: false,
    });
    expect(
      memory
        .rows(prospSuppressionInbox)
        .map(row => [row.source_ref, row.origin, row.reason])
    ).toEqual([["G-MEME", "rights_request", "erasure"]]);
    // La demande de la victime reste à transmettre ; celle-ci est transmise.
    expect(
      (await caller().oppositions.pendingFromSite()).items.map(
        item => item.trackingId
      )
    ).toEqual(["G-VICTIME"]);
  });

  it("applique la règle patient à une adresse que la prospection ne détient pas", async () => {
    memory.seed(medicalQuestions, [
      {
        tracking_id: "QMED-2",
        first_name: "P",
        last_name: "Test",
        email: "patient@clinique.test",
        phone: "+33611111111",
        question: "Question santé",
        status: "answered",
      },
    ]);
    const OVERRIDE_REASON = "Adresse professionnelle confirmée par écrit";
    expect(
      await refusal(
        caller(OTHER_ADMIN).rights.erase({ email: "patient@clinique.test" })
      )
    ).toEqual({
      code: "PRECONDITION_FAILED",
      message: PATIENT_OVERRIDE_REQUIRED_MESSAGE,
    });
    expect(
      await refusal(
        caller(OTHER_ADMIN).rights.erase({
          email: "patient@clinique.test",
          override: { confirmed: true, reason: OVERRIDE_REASON },
        })
      )
    ).toEqual({
      code: "PRECONDITION_FAILED",
      message: PATIENT_OVERRIDE_REQUIRED_MESSAGE,
    });
    expect(memory.rows(prospSuppressionInbox)).toHaveLength(0);
    await expect(
      caller().rights.erase({
        email: "patient@clinique.test",
        override: { confirmed: true, reason: OVERRIDE_REASON },
      })
    ).resolves.toEqual({ requested: true, override: true });
    expect(memory.rows(prospAuditLogs).map(row => row.action)).toEqual([
      "opposition_override",
      "rights_erasure_requested",
    ]);
    // Une adresse que la prospection détient s'efface sans confirmation (son empreinte y est déjà).
    memory.seed(prospContacts, [
      {
        reference: "CTC-AAAAAAAAAAAA",
        establishment_id: 1,
        kind: "person",
        email: "rdv@clinique.test",
        status: "new",
        source_id: 1,
      },
    ]);
    memory.seed(appointments, [
      {
        tracking_id: "APT-2",
        customer_name: "R",
        customer_email: "rdv@clinique.test",
        customer_phone: "+33622222222",
        request_details: "Motif",
        appointment_date: new Date("2026-12-01T10:00:00Z"),
        base_price: "100.00",
        final_price: "100.00",
        payment_status: "completed",
        appointment_status: "completed",
      },
    ]);
    await expect(
      caller(OTHER_ADMIN).rights.erase({ email: "rdv@clinique.test" })
    ).resolves.toEqual({ requested: true, override: false });
  });
});

describe("oppositions ajoutées par l'administration", () => {
  const OVERRIDE_REASON = "Adresse professionnelle confirmée par téléphone";

  it("refuse une adresse connue comme patient sans la confirmation du propriétaire et un motif de 20 caractères", async () => {
    memory.seed(medicalQuestions, [
      {
        tracking_id: "QMED-1",
        first_name: "P",
        last_name: "Test",
        email: "Patient@Clinique.test",
        phone: "+33611111111",
        question: "Question santé",
        status: "answered",
      },
    ]);
    memory.seed(appointments, [
      {
        tracking_id: "APT-1",
        customer_name: "R",
        customer_email: "rdv@clinique.test",
        customer_phone: "+33622222222",
        request_details: "Motif",
        appointment_date: new Date("2026-12-01T10:00:00Z"),
        base_price: "100.00",
        final_price: "100.00",
        payment_status: "completed",
        appointment_status: "completed",
      },
    ]);
    const add = (
      openId: string,
      value: string,
      override?: { reason: string }
    ) =>
      caller(openId).oppositions.add({
        value,
        reason: "opposition",
        override: override
          ? { confirmed: true, reason: override.reason }
          : undefined,
      });
    for (const value of ["patient@clinique.test", "rdv@clinique.test"]) {
      expect(await refusal(add(OWNER, value))).toEqual({
        code: "PRECONDITION_FAILED",
        message: PATIENT_OVERRIDE_REQUIRED_MESSAGE,
      });
      // Un autre administrateur ne peut pas confirmer à la place du propriétaire.
      expect(
        await refusal(add(OTHER_ADMIN, value, { reason: OVERRIDE_REASON }))
      ).toEqual({
        code: "PRECONDITION_FAILED",
        message: PATIENT_OVERRIDE_REQUIRED_MESSAGE,
      });
    }
    expect(
      await refusal(
        add(OWNER, "patient@clinique.test", { reason: "trop court" })
      )
    ).toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await refusal(
        caller().oppositions.add({
          value: "patient@clinique.test",
          reason: "opposition",
          override: { confirmed: false, reason: OVERRIDE_REASON } as never,
        })
      )
    ).toMatchObject({ code: "BAD_REQUEST" });
    expect(memory.rows(prospSuppressionInbox)).toHaveLength(0);

    await expect(
      add(OWNER, "patient@clinique.test", { reason: OVERRIDE_REASON })
    ).resolves.toEqual({
      handedOff: true,
      scope: "email",
      origin: "admin_override",
    });
    const [row] = memory.rows(prospSuppressionInbox);
    expect(row).toMatchObject({
      origin: "admin_override",
      reason: "opposition",
    });
    expect(row!.sealed_address).toMatch(SEALED);
    const [line] = memory.rows(prospAuditLogs);
    expect(line).toMatchObject({
      action: "opposition_override",
      actor_kind: "admin",
    });
    expect(JSON.stringify(line!.metadata)).toContain(OVERRIDE_REASON);
  });

  it("reconnaît une autre écriture de l'adresse d'un patient (point final, pleine chasse, domaine accentué)", async () => {
    memory.seed(medicalQuestions, [
      {
        tracking_id: "QMED-3",
        first_name: "P",
        last_name: "Test",
        email: "patient@clinique.test",
        phone: "+33611111111",
        question: "Question santé",
        status: "answered",
      },
      {
        tracking_id: "QMED-4",
        first_name: "J",
        last_name: "Test",
        email: "jean@café.fr",
        phone: "+33611111112",
        question: "Question santé",
        status: "answered",
      },
    ]);
    for (const value of [
      "patient@clinique.test.",
      "ｐatient@clinique.test",
      "patient@clinique．test",
      " PATIENT@Clinique.Test ",
      "jean@xn--caf-dma.fr",
    ])
      expect(
        await refusal(
          caller(OTHER_ADMIN).oppositions.add({ value, reason: "opposition" })
        )
      ).toEqual({
        code: "PRECONDITION_FAILED",
        message: PATIENT_OVERRIDE_REQUIRED_MESSAGE,
      });
    expect(memory.rows(prospSuppressionInbox)).toHaveLength(0);
    // Une adresse qui ne fait que commencer pareil n'est pas celle du patient.
    await expect(
      caller(OTHER_ADMIN).oppositions.add({
        value: "patient@clinique-voisine.test",
        reason: "opposition",
      })
    ).resolves.toMatchObject({ origin: "admin_manual" });
  });

  it("retire du motif gardé au journal une adresse écrite avec ＠ ou ﹫", async () => {
    memory.seed(medicalQuestions, [
      {
        tracking_id: "QMED-5",
        first_name: "P",
        last_name: "Test",
        email: "patient@clinique.test",
        phone: "+33611111111",
        question: "Question santé",
        status: "answered",
      },
    ]);
    await caller().oppositions.add({
      value: "patient@clinique.test",
      reason: "opposition",
      override: {
        confirmed: true,
        reason:
          "Confirmée par jean＠clinique.fr et marie﹫clinique.fr au téléphone",
      },
    });
    const [line] = memory.rows(prospAuditLogs);
    const metadata = JSON.stringify(line!.metadata);
    expect(metadata).toContain("[adresse retirée]");
    expect(metadata).not.toMatch(/[@\uFF20\uFE6B]/);
  });

  it("ne bloque jamais une adresse vue seulement dans un message de contact ou une demande RGPD", async () => {
    memory.seed(contactMessages, [
      {
        tracking_id: "C-1",
        name: "M",
        email: "direction@clinique.test",
        phone: "+33600000000",
        message: "Ne plus me contacter",
      },
    ]);
    memory.seed(gdprRequests, [
      {
        tracking_id: "G-1",
        name: "N",
        email: "achats@clinique.test",
        request_type: "objection",
      },
    ]);
    for (const value of [
      "direction@clinique.test",
      "achats@clinique.test",
      "clinique.test",
    ])
      await expect(
        caller(OTHER_ADMIN).oppositions.add({ value, reason: "opposition" })
      ).resolves.toMatchObject({ handedOff: true, origin: "admin_manual" });
    expect(memory.rows(prospSuppressionInbox).map(row => row.scope)).toEqual([
      "email",
      "email",
      "domain",
    ]);
    expect(memory.rows(prospAuditLogs).map(row => row.action)).toEqual([
      "opposition_handed_off",
      "opposition_handed_off",
      "opposition_handed_off",
    ]);
  });
});

describe("export du journal", () => {
  it("neutralise chaque cellule pour un tableur et finit par l'empreinte de tête", async () => {
    const head = "f".repeat(64);
    memory.seed(prospAuditLogs, [
      {
        chain_seq: 1,
        created_at: new Date("2026-12-24T10:00:00Z"),
        actor_kind: "admin",
        actor_ref: '=HYPERLINK("x")',
        action: "stop_triggered",
        entity_type: "settings",
        metadata: { reason: "+arrêt" },
        prev_hash: "0".repeat(64),
        row_hash: "e".repeat(64),
      },
      {
        chain_seq: 2,
        created_at: new Date("2026-12-24T11:00:00Z"),
        actor_kind: "robot",
        actor_ref: "robot:tick",
        action: "opposition_recorded",
        entity_type: "suppression",
        entity_ref: "-OPP",
        metadata: {},
        prev_hash: "e".repeat(64),
        row_hash: head,
      },
    ]);
    const file = await caller().journal.export();
    expect(file).toMatchObject({ rows: 2, head, brokenAt: null });
    expect(file.filename).toMatch(
      /^journal-prospection-\d{4}-\d{2}-\d{2}\.csv$/
    );
    const lines = file.content.trimEnd().split("\r\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`);
    expect(lines[2]).toContain(`"'-OPP"`);
    for (const line of lines)
      for (const cell of line.split(";"))
        expect(cell).toMatch(/^"(?!=|\+|-|@).*"$/);
    expect(lines.at(-1)).toBe(`"tête de chaîne";"${head}";"chaîne intacte"`);
    // L'export entre lui-même au journal, sans adresse.
    expect(memory.rows(prospAuditLogs).at(-1)).toMatchObject({
      action: "journal_exported",
      actor_kind: "admin",
    });

    state.broken = 2;
    const broken = await caller().journal.export();
    expect(broken.content.trimEnd().split("\r\n").at(-1)).toBe(
      `"tête de chaîne";"${memory.rows(prospAuditLogs)[2]!.row_hash ?? ""}";"chaîne rompue au rang 2"`
    );
  });

  it("au-delà de 5 000 lignes, exporte par parties et donne toujours la tête réelle", async () => {
    const hash = (seq: number) => seq.toString(16).padStart(64, "0");
    memory.seed(
      prospAuditLogs,
      Array.from({ length: 5_002 }, (_, index) => ({
        chain_seq: index + 1,
        created_at: new Date("2026-12-24T10:00:00Z"),
        actor_kind: "robot",
        actor_ref: "robot:tick",
        action: "page_read",
        metadata: {},
        prev_hash: index === 0 ? null : hash(index),
        row_hash: hash(index + 1),
      }))
    );
    const first = await caller().journal.export();
    expect(first).toMatchObject({
      rows: 5_000,
      head: hash(5_002),
      headSeq: 5_002,
      nextFromSeq: 5_000,
    });
    const firstLines = first.content.trimEnd().split("\r\n");
    expect(firstLines.at(-2)).toBe(
      `"export partiel";"rangs 1 à 5000 sur 5002";"suite : exporter après le rang 5000"`
    );
    expect(firstLines.at(-1)).toBe(
      `"tête de chaîne";"${hash(5_002)}";"chaîne intacte"`
    );
    // Le rang et l'empreinte que le déclencheur de la base donne à la ligne de l'export.
    const exported = memory.rows(prospAuditLogs).at(-1)!;
    expect(exported.action).toBe("journal_exported");
    exported.chain_seq = 5_003;
    exported.prev_hash = hash(5_002);
    exported.row_hash = hash(5_003);
    // La suite s'arrête à la tête lue au début de l'export (sa propre ligne de journal n'y entre pas).
    const before = memory.rows(prospAuditLogs).length;
    const second = await caller().journal.export({ fromSeq: 5_000 });
    expect(memory.rows(prospAuditLogs)).toHaveLength(before + 1);
    expect(second).toMatchObject({
      rows: 3,
      head: hash(5_003),
      headSeq: 5_003,
      nextFromSeq: null,
    });
    expect(second.filename).toMatch(/-apres-5000\.csv$/);
    const secondLines = second.content.trimEnd().split("\r\n");
    expect(secondLines.at(-2)).toBe(
      `"export partiel";"rangs 5001 à 5003 sur 5003";"dernière partie"`
    );
  });
});

describe("saisie refusée : un message en français, jamais le JSON de zod (D3-01)", () => {
  const settings = (input: Record<string, unknown>) =>
    caller().control.setSettings(
      input as Parameters<
        ReturnType<typeof caller>["control"]["setSettings"]
      >[0]
    );

  it("réglages et plafonds : chaque borne dit la sienne", async () => {
    expect(await shownMessage(settings({ maxPagesPerEstablishment: 20 }))).toBe(
      "Pages lues par établissement : un nombre entier entre 1 et 10."
    );
    expect(await shownMessage(settings({ silenceMarginMinutes: 15 }))).toBe(
      `Marge de silence du séquenceur : un nombre entier de minutes, entre 30 et ${(2880).toLocaleString("fr-FR")} (48 heures).`
    );
    expect(await shownMessage(settings({ infoDeadlineDays: 2.5 }))).toBe(
      "Délai d'information : un nombre entier de jours, entre 1 et 30."
    );
    expect(
      await shownMessage(
        settings({
          sequencerSendWindow: { days: [], start: "09:00", end: "18:00" },
        })
      )
    ).toBe("Fenêtre d'envoi : cochez au moins un jour.");
    expect(
      await shownMessage(
        settings({
          sequencerSendWindow: { days: [1, 2], start: "19:00", end: "08:00" },
        })
      )
    ).toBe(
      "Fenêtre d'envoi : l'heure de fin doit venir après l'heure de début."
    );
    expect(
      await shownMessage(
        caller().control.setCaps({
          monthlyCapCents: 0,
          dailyCapCents: 0,
          establishmentCapCents: 0,
          softCapPercent: 40,
        })
      )
    ).toBe("Seuil d'alerte : un pourcentage entier entre 50 et 100.");
    expect(
      await shownMessage(
        caller().control.setCaps({
          monthlyCapCents: 150_000_000,
          dailyCapCents: 0,
          establishmentCapCents: 0,
          softCapPercent: 80,
        })
      )
    ).toBe(
      `Plafond du mois : un montant entre 0 et ${(1_000_000).toLocaleString("fr-FR")} €.`
    );
    expect(memory.statements).toHaveLength(0);
  });

  it("pays, référence d'un message de contact, levée sans confirmation : le message du schéma seul", async () => {
    expect(
      await shownMessage(
        caller().countries.addVersion({
          jurisdiction: "FRANCE",
          status: "to_review",
          b2bEmailRegime: "unknown_block",
          genericEmailAllowed: false,
          namesAllowed: false,
          legalNote: "Note de l'avocat sur ce pays.",
        })
      )
    ).toBe(
      "Pays invalide : un code de deux lettres (FR), suivi au besoin d'une région (AE-DIFC)."
    );
    expect(
      await shownMessage(
        caller().oppositions.fromContactMessage({ trackingId: "C_123 45" })
      )
    ).toBe(
      "Référence invalide : lettres, chiffres et tirets seulement, 40 caractères au plus."
    );
    expect(
      await shownMessage(
        caller().control.lift({
          reason: "Incident résolu, reprise.",
          confirmed: false as true,
        })
      )
    ).toBe("Cochez la case de confirmation de la levée de l'arrêt.");
    expect(
      await shownMessage(caller().control.stop({ reason: "x".repeat(501) }))
    ).toBe("Motif trop long (500 caractères au plus).");
    expect(memory.statements).toHaveLength(0);
  });

  it("une valeur que le formulaire n'envoie jamais (champ absent, choix inconnu) : « Saisie refusée : … » en français", async () => {
    for (const promise of [
      caller().control.stop({} as { reason: string }),
      caller().sources.add({
        name: "Annuaire",
        kind: "catalogue" as "official_list",
        publicLabel: "Annuaire public",
        licenseTerms: "Licence ouverte",
      }),
    ]) {
      const message = await shownMessage(promise);
      expect(message).toBe(INVALID_INPUT_MESSAGE);
      expect(message).not.toMatch(/^\[|Invalid|Too (big|small)|expected/);
    }
  });
});

describe("refus d'une adresse aussi connue comme patient : le début que l'onglet reconnaît (D3-07)", () => {
  it("chaque refus que le propriétaire peut lever commence par PATIENT_REFUSAL_PREFIX ; celui d'un fichier de contacts, qu'il ne lève pas, non", () => {
    expect(
      PATIENT_OVERRIDE_REQUIRED_MESSAGE.startsWith(PATIENT_REFUSAL_PREFIX)
    ).toBe(true);
    expect(
      patientOppositionsMessage([2, 5]).startsWith(PATIENT_REFUSAL_PREFIX)
    ).toBe(true);
    expect(patientContactsMessage([2]).startsWith(PATIENT_REFUSAL_PREFIX)).toBe(
      false
    );
  });
});
