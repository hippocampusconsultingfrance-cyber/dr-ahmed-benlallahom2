import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  candidateDocumentAuditLogs,
  candidateDocumentProcessingJobs,
  candidateDocuments,
} from "../drizzle/schema";
import {
  CANDIDATE_AI_ANALYSIS_CATEGORIES,
  CANDIDATE_DOCUMENT_CATEGORIES,
  CANDIDATE_UPLOADABLE_DOCUMENT_CATEGORIES,
  candidateDocumentAllowsAiAnalysis,
} from "../shared/candidateDocumentCategories";
import { canRequestCandidateDocumentReanalysis } from "../shared/candidateDocumentReanalysis";
import { hiddenTextFlagLabel } from "../shared/candidateDocumentHiddenText";
import {
  CANDIDATE_DOCUMENT_MAX_BYTES,
  CANDIDATE_DOCUMENT_TOO_LARGE_MESSAGE,
} from "../shared/candidateDocumentLimits";
import { candidatePortalCopy } from "../client/src/pages/CandidatePortalPage";
import {
  createInMemoryDrizzle,
  type InMemoryDrizzle,
} from "./testSupport/inMemoryDrizzle";
import { TEST_PEPPER } from "./testSupport/candidatePortal";
import {
  listen,
  seedVerifiedCandidate,
  uploadDocument,
  validPdfBuffer,
} from "./testSupport/candidateUploadApp";
import {
  libreOfficeCvPdf,
  packPdfIntoObjectStream,
} from "./testing/pdfFixture";
import { buildZip } from "./testing/zipFixture";
import { candidateDocumentRefusalMessage } from "../client/src/lib/candidateDocumentUploadErrors";

const state = vi.hoisted(() => {
  process.env.VERCEL = "1";
  return {
    db: null as unknown,
    stored: [] as string[],
    blobs: new Map<string, Buffer>(),
    analyses: [] as string[],
    storageReads: [] as string[],
  };
});
process.env.CANDIDATE_AUTH_PEPPER ||= TEST_PEPPER;
process.env.CANDIDATE_DOCUMENT_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString(
  "base64"
);

vi.mock("./db", () => ({ getDb: async () => state.db }));
vi.mock("./_core/notification", () => ({
  notifyOwner: vi.fn(async () => true),
}));
vi.mock("./candidateTurnstile", () => ({
  verifyCandidateTurnstile: vi.fn(async () => undefined),
  candidateRequestIp: () => "203.0.113.9",
}));
vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) =>
    next(),
  getAuth: () => ({ userId: null }),
  clerkClient: { users: { getUser: vi.fn() } },
}));
vi.mock("./storage", () => ({
  storagePut: vi.fn(async (key: string, data: Buffer) => {
    state.stored.push(key);
    state.blobs.set(key, Buffer.from(data));
    return { key, url: `https://blob.test/${key}` };
  }),
  storageGetSignedUrl: vi.fn(async (key: string) => {
    state.storageReads.push(key);
    return `https://blob.test/${key}`;
  }),
  storageDelete: vi.fn(async (keys: string[]) => {
    keys.forEach(key => state.blobs.delete(key));
    return keys.length;
  }),
}));
vi.mock("./candidateDocumentAnalysis", async importOriginal => ({
  ...(await importOriginal<typeof import("./candidateDocumentAnalysis")>()),
  analyzeCandidateDocument: vi.fn(
    async (input: { declaredCategory: string }) => {
      state.analyses.push(input.declaredCategory);
      return {
        model: "test-model",
        analysis: {
          documentKind: "Diplôme",
          summary: "Synthèse de test",
          issuingOrganization: null,
          issueDate: null,
          expiryDate: null,
          confidence: 80,
          flags: [],
          missingInformation: [],
        },
      };
    }
  ),
}));

const { createApp } = await import("./_core/index");
const { candidatePortalRouter } = await import("./candidatePortalRouter");
const realFetch = globalThis.fetch;
// The private Blob store is faked: signed URLs resolve to the bytes stored by storagePut.
globalThis.fetch = (async (
  input: string | URL | Request,
  init?: RequestInit
) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  if (url.startsWith("https://blob.test/")) {
    const blob = state.blobs.get(
      decodeURIComponent(url.slice("https://blob.test/".length))
    );
    return blob
      ? new Response(new Uint8Array(blob))
      : new Response("missing", { status: 404 });
  }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;
const {
  enqueueCandidateDocumentAnalysis,
  processDueCandidateDocumentAnalysisJobs,
} = await import("./candidateDocumentProcessing");
const { analyzeCandidateDocument, CandidateDocumentTextSetAsideError } =
  await import("./candidateDocumentAnalysis");
const { runCandidateDocumentProcessingWorker } = await import(
  "./scheduledJobs"
);

const sessionToken = "candidate-session-token-for-upload-tests";
let baseUrl = "";
let close: () => Promise<void> = async () => undefined;

function db() {
  return state.db as InMemoryDrizzle;
}

beforeAll(async () => {
  const app = await createApp();
  const listening = await listen(app as never);
  baseUrl = listening.baseUrl;
  close = () => new Promise(resolve => listening.server.close(() => resolve()));
});
afterAll(async () => {
  await close();
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  state.db = createInMemoryDrizzle();
  state.stored.length = 0;
  state.analyses.length = 0;
  state.storageReads.length = 0;
  state.blobs.clear();
  seedVerifiedCandidate(db(), { email: "vera@example.test", sessionToken });
});

describe("LEGAL-12 — catégories sensibles et analyse IA des documents candidats", () => {
  it("ne propose plus le casier judiciaire ni la vaccination et réserve l’IA aux documents professionnels", () => {
    expect(CANDIDATE_DOCUMENT_CATEGORIES).toContain("criminal_record");
    expect(CANDIDATE_DOCUMENT_CATEGORIES).toContain("vaccination_record");
    expect(CANDIDATE_UPLOADABLE_DOCUMENT_CATEGORIES).not.toContain(
      "criminal_record" as never
    );
    expect(CANDIDATE_UPLOADABLE_DOCUMENT_CATEGORIES).not.toContain(
      "vaccination_record" as never
    );
    expect([...CANDIDATE_AI_ANALYSIS_CATEGORIES].sort()).toEqual([
      "certificate",
      "diploma",
      "employment_evidence",
      "medical_license",
      "professional_insurance",
    ]);
    for (const category of [
      "identity_document",
      "proof_of_address",
      "other",
      "criminal_record",
      "vaccination_record",
      "unknown",
      null,
    ]) {
      expect(
        candidateDocumentAllowsAiAnalysis(category),
        String(category)
      ).toBe(false);
    }
    expect(
      canRequestCandidateDocumentReanalysis({
        status: "needs_review",
        analysisStatus: "needs_review",
        category: "identity_document",
      })
    ).toBe(false);
    expect(
      canRequestCandidateDocumentReanalysis({
        status: "needs_review",
        analysisStatus: "needs_review",
        category: "diploma",
      })
    ).toBe(true);
  });

  it.each(["criminal_record", "vaccination_record"])(
    "refuse le dépôt d’un document %s sans rien stocker",
    async category => {
      const result = await uploadDocument(baseUrl, sessionToken, {
        category,
        buffer: validPdfBuffer(),
      });
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("candidate_document_category_retired");
      expect(String(result.body.error)).toContain("n’est pas collecté");
      expect(state.stored).toHaveLength(0);
      expect(db().rows(candidateDocuments)).toHaveLength(0);
    }
  );

  it("accepte une pièce d’identité en revue humaine seule, sans tâche d’analyse IA", async () => {
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "identity_document",
      buffer: validPdfBuffer(),
      name: "passeport.pdf",
    });
    expect(result.status).toBe(201);
    const [document] = db().rows(candidateDocuments);
    expect(document).toMatchObject({
      category: "identity_document",
      analysisStatus: "needs_review",
      status: "needs_review",
      aiFlags: JSON.stringify(["human_review_only"]),
      aiConfidence: null,
    });
    expect(db().rows(candidateDocumentProcessingJobs)).toHaveLength(0);
    await expect(
      enqueueCandidateDocumentAnalysis(Number(document.id))
    ).rejects.toThrow("candidate_document_human_review_only");
    expect(db().rows(candidateDocumentProcessingJobs)).toHaveLength(0);
  });

  it("met en file l’analyse IA d’un diplôme", async () => {
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(),
      name: "diplome.pdf",
    });
    expect(result.status).toBe(201);
    expect(db().rows(candidateDocuments)[0]).toMatchObject({
      category: "diploma",
      analysisStatus: "queued",
    });
    expect(db().rows(candidateDocumentProcessingJobs)).toHaveLength(1);
  });

  it("un diplôme enregistré sans sa tâche d’analyse (dépôt interrompu) la reçoit du traitement planifié, puis est analysé (DATA-02)", async () => {
    // The document is stored, then its analysis job is refused.
    const insert = db().insert.bind(db());
    const refusal = vi.spyOn(db(), "insert").mockImplementation((table =>
      table === candidateDocumentProcessingJobs
        ? {
            values: () =>
              Promise.reject(
                new Error(
                  'Failed query: insert into "candidate_document_processing_jobs"'
                )
              ),
          }
        : insert(table)) as typeof insert);
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(),
      name: "diplome.pdf",
    });
    refusal.mockRestore();
    error.mockRestore();
    // DATA-06: the document is stored and listed: the candidate is not told to send it again.
    expect(result.status).toBe(201);
    const [document] = db().rows(candidateDocuments);
    expect(result.body).toEqual({ success: true, documentId: document!.id });
    expect(document).toMatchObject({
      category: "diploma",
      analysisStatus: "queued",
    });
    expect(db().rows(candidateDocumentProcessingJobs)).toHaveLength(0);

    // Left to the upload a little longer, in case it is still running; then the run gives the job.
    const worker = () =>
      runCandidateDocumentProcessingWorker({
        batchSize: 1,
        maxBatches: 6,
        budgetMs: 20_000,
      });
    await expect(worker()).resolves.toMatchObject({
      jobsRecreated: 0,
      processed: 0,
    });
    document.createdAt = new Date(Date.now() - 20 * 60_000);
    await expect(worker()).resolves.toMatchObject({
      jobsRecreated: 1,
      processed: 1,
      completed: 1,
    });
    expect(state.analyses).toEqual(["diploma"]);
    expect(document).toMatchObject({
      analysisStatus: "completed",
      status: "needs_review",
    });
    expect(
      db()
        .rows(candidateDocumentAuditLogs)
        .map(log => log.action)
    ).toEqual(["upload", "analysis_requested", "analysis_completed"]);
    await expect(worker()).resolves.toMatchObject({
      jobsRecreated: 0,
      processed: 0,
    });
  });

  it("un journal de dépôt refusé après l’enregistrement du document ne fait pas échouer le dépôt (DATA-06)", async () => {
    const insert = db().insert.bind(db());
    const refusal = vi.spyOn(db(), "insert").mockImplementation((table =>
      table === candidateDocumentAuditLogs
        ? {
            values: () =>
              Promise.reject(
                new Error(
                  'Failed query: insert into "candidate_document_audit_logs"'
                )
              ),
          }
        : insert(table)) as typeof insert);
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(),
      name: "diplome.pdf",
    });
    refusal.mockRestore();
    error.mockRestore();

    expect(result.status).toBe(201);
    expect(db().rows(candidateDocuments)).toHaveLength(1);
    expect(db().rows(candidateDocumentProcessingJobs)).toMatchObject([
      { documentId: result.body.documentId, status: "queued" },
    ]);
  });

  it("refuse au-delà de 4 Mo avec un message clair et accepte un fichier à la limite (OPS-09 / CAND-06)", async () => {
    expect(CANDIDATE_DOCUMENT_MAX_BYTES).toBe(4 * 1024 * 1024);
    const tooLarge = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(CANDIDATE_DOCUMENT_MAX_BYTES + 1),
    });
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body).toMatchObject({
      code: "candidate_document_too_large",
      error: CANDIDATE_DOCUMENT_TOO_LARGE_MESSAGE,
    });
    expect(String(tooLarge.body.error)).toContain("4 Mo");
    expect(state.stored).toHaveLength(0);
    const atLimit = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(CANDIDATE_DOCUMENT_MAX_BYTES),
    });
    expect(atLimit.status).toBe(201);
    for (const language of ["fr", "en", "de", "zh"] as const) {
      expect(
        candidatePortalCopy[language].uploadDescription,
        language
      ).toContain("4 M");
      expect(candidatePortalCopy[language].fileTooLarge, language).toContain(
        "4 M"
      );
    }
  });

  it("ne montre au candidat que le statut de revue et ne sert ses fichiers qu’à lui, déchiffrés (CAND-20 / CAND-17)", async () => {
    const source = validPdfBuffer(4096);
    const upload = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: source,
      name: "diplome.pdf",
    });
    const id = Number(upload.body.documentId);
    Object.assign(db().rows(candidateDocuments)[0], {
      aiSummary: "Synthèse IA",
      aiConfidence: 80,
      aiFlags: '["flag"]',
      reviewNotes: "Note interne : authenticité douteuse",
      status: "rejected",
      reviewedAt: new Date(),
    });

    const caller = candidatePortalRouter.createCaller({
      user: null,
      req: {
        protocol: "https",
        headers: { cookie: `candidate_portal_session=${sessionToken}` },
      },
      res: { cookie: () => undefined, clearCookie: () => undefined },
    } as never);
    const [document] = await caller.documents();
    expect(document).toMatchObject({
      id,
      status: "rejected",
      originalName: "diplome.pdf",
    });
    for (const hidden of [
      "aiSummary",
      "aiConfidence",
      "aiFlags",
      "aiExtractedData",
      "reviewNotes",
      "storageKey",
    ])
      expect(document, hidden).not.toHaveProperty(hidden);
    expect(Object.keys(candidatePortalRouter._def.procedures)).not.toContain(
      "documentDownload"
    );

    const own = await fetch(
      `${baseUrl}/api/candidate/documents/${id}/download`,
      { headers: { cookie: `candidate_portal_session=${sessionToken}` } }
    );
    expect(own.status).toBe(200);
    expect(Buffer.from(await own.arrayBuffer()).equals(source)).toBe(true);
    seedVerifiedCandidate(db(), {
      email: "other@example.test",
      sessionToken: "another-candidate-session-token-value",
    });
    const other = await fetch(
      `${baseUrl}/api/candidate/documents/${id}/download`,
      {
        headers: {
          cookie:
            "candidate_portal_session=another-candidate-session-token-value",
        },
      }
    );
    expect(other.status).toBe(404);
  });

  it("le traitement planifié n’envoie jamais une pièce d’identité (ou une catégorie retirée déjà stockée) à l’IA", async () => {
    const legacy = [
      "identity_document",
      "criminal_record",
      "vaccination_record",
      "proof_of_address",
    ].map(category =>
      db().seed(candidateDocuments, {
        candidateId: 1,
        category,
        originalName: `${category}.pdf`,
        storageKey: `candidate-documents/quarantine/1/${category}.pdf.enc`,
        mimeType: "application/pdf",
        sizeBytes: 2048,
        checksum: "0".repeat(64),
        encryptionAlgorithm: "aes-256-gcm",
        encryptionIv: "iv",
        encryptionAuthTag: "tag",
      })
    );
    for (const document of legacy)
      db().seed(candidateDocumentProcessingJobs, {
        documentId: document.id,
        status: "queued",
        scheduledFor: new Date(Date.now() - 1000),
      });

    const result = await processDueCandidateDocumentAnalysisJobs(10);
    expect(result).toMatchObject({
      processed: 4,
      completed: 0,
      needsReview: 4,
    });
    expect(state.analyses).toEqual([]);
    expect(state.storageReads).toEqual([]);
    for (const row of db().rows(candidateDocuments)) {
      expect(row).toMatchObject({
        analysisStatus: "needs_review",
        aiFlags: JSON.stringify(["human_review_only"]),
      });
    }
    expect(
      db()
        .rows(candidateDocumentProcessingJobs)
        .every(
          job =>
            job.status === "completed" && job.lastError === "human_review_only"
        )
    ).toBe(true);
    expect(
      db()
        .rows(candidateDocumentAuditLogs)
        .filter(log => String(log.metadata).includes("human_review_only"))
    ).toHaveLength(4);
  });

  it("document dont tout le texte est écarté comme non vérifiable (IA-01) : revue humaine dès la première tentative, la raison gardée dans la fiche", async () => {
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(),
      name: "diplome.pdf",
    });
    expect(result.status).toBe(201);
    const excerpt = "Diplôme d’État infirmier, Institut de Tunis (2022)";
    const hiddenText = {
      characters: 0,
      excerpt: "",
      unverifiable: {
        characters: 412,
        excerpt,
        reasons: ["layout_unfinished" as const],
        share: 1,
      },
    };
    vi.mocked(analyzeCandidateDocument).mockRejectedValueOnce(
      new CandidateDocumentTextSetAsideError(hiddenText)
    );

    await expect(
      processDueCandidateDocumentAnalysisJobs(5)
    ).resolves.toMatchObject({ processed: 1, retried: 0, needsReview: 1 });

    const [document] = db().rows(candidateDocuments);
    expect(document).toMatchObject({
      analysisStatus: "needs_review",
      status: "needs_review",
      analysisAttempts: 1,
      analysisLastError: "candidate_document_text_set_aside",
    });
    const flags = JSON.parse(String(document!.aiFlags)) as string[];
    expect(flags).toEqual([
      "ai_analysis_unavailable",
      "candidate_document_text_set_aside",
      "unverifiable_text_set_aside:412",
    ]);
    // The admin's card says what was left out, with its excerpt.
    const wording = {
      invisible: "{count} invisible",
      unverifiable: "{count} non vérifiable(s)",
      excerpt: "extrait : {excerpt}",
      compare: "à comparer",
    };
    expect(
      hiddenTextFlagLabel(flags[2]!, String(document!.aiExtractedData), wording)
    ).toBe(`412 non vérifiable(s) (extrait : ${excerpt}), à comparer`);
    expect(db().rows(candidateDocumentProcessingJobs)).toMatchObject([
      {
        status: "completed",
        attempts: 1,
        lastError: "candidate_document_text_set_aside",
      },
    ]);
  });
});

describe("nom de fichier très long déposé dans le coffre", () => {
  it("raccourcit le nom en gardant son extension : le document est accepté, pas refusé comme d’un autre type", async () => {
    const name = `${"Attestation_de_travail_CHU_service_anesthesie_".repeat(5)}signee.pdf`;
    expect(name.length).toBeGreaterThan(180);

    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(),
      name,
    });

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    const stored = String(db().rows(candidateDocuments)[0]!.originalName);
    expect(stored).toHaveLength(180);
    expect(stored.endsWith(".pdf")).toBe(true);
    expect(name.startsWith(stored.slice(0, -".pdf".length))).toBe(true);
  });

  it("lit le nom envoyé en UTF-8 par le navigateur et le garde tel quel, accents compris (INTL-07)", async () => {
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(),
      name: "Diplôme d’État.pdf",
    });

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(db().rows(candidateDocuments)[0]!.originalName).toBe(
      "Diplôme d’État.pdf"
    );
  });

  it("garde un nom chinois, range le fichier sous une clé ASCII et le rend sous son nom, sans erreur 500 (INTL-07)", async () => {
    const name = "执业证书.pdf";
    const source = validPdfBuffer(4096);
    const upload = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: source,
      name,
    });
    expect(upload.status, JSON.stringify(upload.body)).toBe(201);
    const [document] = db().rows(candidateDocuments);
    expect(document!.originalName).toBe(name);
    expect(String(document!.storageKey)).toMatch(
      /^candidate-documents\/quarantine\/\d+\/\d+-document\.pdf\.enc$/
    );

    const download = await fetch(
      `${baseUrl}/api/candidate/documents/${upload.body.documentId}/download`,
      { headers: { cookie: `candidate_portal_session=${sessionToken}` } }
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toBe(
      `attachment; filename="document.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`
    );
    expect(Buffer.from(await download.arrayBuffer()).equals(source)).toBe(true);
  });
});

describe("REC-02 — PDF réels et PDF piégés déposés dans le coffre", () => {
  it("accepte un PDF LibreOffice et un PDF à flux d’objets", async () => {
    for (const buffer of [
      libreOfficeCvPdf(),
      packPdfIntoObjectStream(libreOfficeCvPdf()),
    ]) {
      const result = await uploadDocument(baseUrl, sessionToken, {
        category: "diploma",
        buffer,
        name: "diplome.pdf",
      });
      expect(result.status, JSON.stringify(result.body)).toBe(201);
    }
    expect(db().rows(candidateDocuments)).toHaveLength(2);
  });

  it("refuse un JavaScript caché dans un flux d’objets avec le motif et la marche à suivre, sans rien stocker", async () => {
    const trapped = packPdfIntoObjectStream(libreOfficeCvPdf(), {
      edit: source =>
        source.replace(
          "/OpenAction[1 0 R /XYZ null null 0]",
          "/OpenAction <</S/JavaScript/JS(app.alert\\(1\\))>>"
        ),
    });
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: trapped,
      name: "diplome.pdf",
    });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("candidate_document_pdf_active_content");
    expect(result.body.error).not.toBe(
      "Le document est refusé par le contrôle de sécurité."
    );
    expect(result.body.error).toContain(
      "imprimez-le en PDF depuis votre navigateur"
    );
    expect(candidateDocumentRefusalMessage(result.body, "fr")).toBe(
      result.body.error
    );
    expect(candidateDocumentRefusalMessage(result.body, "en")).toContain(
      "print it to PDF from your browser"
    );
    expect(state.stored).toHaveLength(0);
    expect(db().rows(candidateDocuments)).toHaveLength(0);
  });
});

describe("DATA-01 — document envoyé pendant l’effacement du compte", () => {
  it("ne garde ni le document ni son fichier chiffré quand la clé étrangère refuse un compte effacé pendant l’envoi", async () => {
    const memory = db();
    const insert = memory.insert.bind(memory);
    const refusal = Object.assign(
      new Error('Failed query: insert into "candidate_documents" (…)'),
      {
        cause: Object.assign(
          new Error(
            'insert or update on table "candidate_documents" violates foreign key constraint "candidate_documents_candidate_id_fk"'
          ),
          { code: "23503", constraint: "candidate_documents_candidate_id_fk" }
        ),
      }
    );
    memory.insert = ((table: Parameters<typeof insert>[0]) =>
      table === candidateDocuments
        ? { values: () => ({ returning: () => Promise.reject(refusal) }) }
        : insert(table)) as typeof memory.insert;

    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(),
      name: "diplome.pdf",
    });

    expect(result).toEqual({
      status: 401,
      body: { error: "Votre session a expiré. Veuillez vous reconnecter." },
    });
    expect(state.stored).toHaveLength(1);
    expect(state.blobs.size).toBe(0);
    expect(db().rows(candidateDocumentProcessingJobs)).toHaveLength(0);
    expect(db().rows(candidateDocumentAuditLogs)).toHaveLength(0);
  });
});

describe("REC-15 — document Word ancien (.doc) déposé dans le coffre", () => {
  it("le refuse avec le code stable que le portail traduit, sans rien stocker, et accepte le même document en DOCX", async () => {
    const doc = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.alloc(2048, 0),
    ]);
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: doc,
      name: "diplome.doc",
      type: "application/msword",
    });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("candidate_document_type_mismatch");
    expect(String(result.body.error)).toContain("Réenregistrez-le en DOCX");
    expect(candidateDocumentRefusalMessage(result.body, "fr")).toBe(
      result.body.error
    );
    expect(candidateDocumentRefusalMessage(result.body, "en")).toContain(
      "Save it again as a DOCX"
    );
    expect(state.stored).toHaveLength(0);
    expect(db().rows(candidateDocuments)).toHaveLength(0);

    // The same diploma saved again as a DOCX goes through.
    const docx = buildZip([
      {
        name: "[Content_Types].xml",
        content:
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
      },
      {
        name: "word/document.xml",
        content:
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Diplôme</w:t></w:r></w:p></w:body></w:document>',
      },
    ]);
    const resaved = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: docx,
      name: "diplome.docx",
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    expect(resaved.status).toBe(201);
    expect(db().rows(candidateDocuments)).toHaveLength(1);
  });
});

describe("REC-6 — jeton anti-robot refusé ou déjà utilisé", () => {
  it("refuse l’envoi avec le code stable que le portail traduit, sans rien stocker", async () => {
    const { verifyCandidateTurnstile } = await import("./candidateTurnstile");
    // A second request with the token of the first: Cloudflare answers timeout-or-duplicate.
    vi.mocked(verifyCandidateTurnstile).mockRejectedValueOnce(
      new Error("candidate_turnstile_invalid")
    );
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(),
    });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      error: "La vérification de sécurité doit être renouvelée avant l’envoi.",
      code: "candidate_document_security_check_required",
    });
    expect(state.stored).toHaveLength(0);
    expect(db().rows(candidateDocuments)).toHaveLength(0);
  });
});

describe("REC-6 (revue) — limite d’envois et vérification indisponible", () => {
  it("dit la limite de l’heure, et non de renouveler l’anti-robot, au 13e envoi en une heure, fichiers refusés compris", async () => {
    // The limit is counted before the file is opened: refused files count too.
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      const refused = await uploadDocument(baseUrl, sessionToken, {
        category: "diploma",
        buffer: Buffer.from("not a pdf at all"),
      });
      expect(refused.status).toBe(400);
      expect(refused.body.code).not.toBe(
        "candidate_document_security_check_required"
      );
    }
    const result = await uploadDocument(baseUrl, sessionToken, {
      category: "diploma",
      buffer: validPdfBuffer(),
    });
    expect(result.status).toBe(429);
    expect(result.body).toEqual({
      error: "Trop d’envois en peu de temps. Réessayez dans une heure.",
      code: "candidate_document_rate_limited",
    });
    expect(state.stored).toHaveLength(0);
    expect(db().rows(candidateDocuments)).toHaveLength(0);
  });

  it.each([
    ["Cloudflare n’a pas pu juger le jeton", "candidate_turnstile_unavailable"],
    ["la clé secrète manque", "candidate_turnstile_required"],
  ])(
    "dit la vérification momentanément indisponible quand %s",
    async (_case, reason) => {
      const { verifyCandidateTurnstile } = await import("./candidateTurnstile");
      vi.mocked(verifyCandidateTurnstile).mockRejectedValueOnce(
        new Error(reason)
      );
      const result = await uploadDocument(baseUrl, sessionToken, {
        category: "diploma",
        buffer: validPdfBuffer(),
      });
      expect(result.status).toBe(503);
      expect(result.body).toEqual({
        error:
          "La vérification de sécurité est momentanément indisponible. Votre document n’a pas été envoyé : réessayez dans quelques minutes.",
        code: "candidate_document_security_check_unavailable",
      });
      expect(state.stored).toHaveLength(0);
      expect(db().rows(candidateDocuments)).toHaveLength(0);
    }
  );
});
