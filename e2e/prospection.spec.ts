import { createHash, randomBytes } from "node:crypto";
import { E2E } from "./support/doubles";
import {
  adminSessionToken,
  doublesState,
  emailsTo,
  expect,
  test,
  trpc,
} from "./support/fixtures";

// Prospection, côté administration : l'arrêt général et sa levée, la file de validation
// (rédaction, aperçu, empreinte périmée refusée, approbation liée au destinataire), le
// journal chaîné intact. Le robot ne tourne pas ici : ce qu'il aurait collecté
// (établissement, contact) est posé directement dans la base, déclencheurs suspendus.
// Aucun séquenceur réel : rien ne quitte la machine (fixture noRealService).

const SUBJECT = "Recrutement de médecins pour votre établissement";
const BODY = [
  "Bonjour,",
  "",
  "Nous accompagnons des établissements de santé dans leurs recrutements médicaux.",
  "Votre service recherche-t-il un médecin en ce moment ?",
  "",
  "Si le sujet vous intéresse, répondez simplement à ce message.",
].join("\n");

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

test("arrête puis lève la prospection, rédige, relit et approuve un message lié à son destinataire, journal intact", async ({
  request,
  db,
}) => {
  const session = { authorization: `Bearer ${adminSessionToken()}` };
  // Le code de sécurité de cette session : le dernier envoyé au propriétaire.
  const earlier = (await doublesState()).emails.filter(email =>
    [email.to ?? []]
      .flat()
      .map(address => String(address).toLowerCase())
      .includes(E2E.ownerEmail)
  ).length;
  expect(
    (await trpc(request, "adminSecurity.begin", undefined, session)).data
  ).toEqual({ success: true });
  const codeEmail = (await emailsTo(E2E.ownerEmail, earlier + 1)).at(-1);
  const code = /Code : (\d{6})/.exec(codeEmail?.text ?? "")?.[1];
  expect(code).toMatch(/^\d{6}$/);
  expect(
    await trpc(request, "adminSecurity.verify", { code }, session)
  ).toMatchObject({ status: 200, data: { success: true } });
  const call = <T>(procedure: string, input?: unknown) =>
    trpc<T>(request, `admin.prospection.${procedure}`, input, session);

  // Ce que le robot aurait collecté : une source, la règle du pays, un établissement, un contact.
  const tag = randomBytes(4).toString("hex");
  const domain = `clinique-${tag}.test`;
  const email = `direction.${tag}@${domain}`;
  const contactFingerprint = sha256(`e2e:email:${email}`);
  const client = await db.connect();
  let contactReference: string;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const {
      rows: [source],
    } = await client.query<{ id: number }>(
      `INSERT INTO prospection.prosp_sources (reference, name, kind, public_label, license_terms, created_by)
       VALUES (prospection.new_reference('SRC-'), $1, 'official_list', 'Liste officielle', 'Licence ouverte', 'admin:e2e')
       RETURNING id`,
      [`Liste officielle ${tag}`]
    );
    const {
      rows: [rule],
    } = await client.query<{ id: number }>(
      `INSERT INTO prospection.prosp_country_rules
         (jurisdiction, version, status, b2b_email_regime, generic_email_allowed, names_allowed,
          legal_note, reviewed_by, reviewed_at, created_by)
       SELECT 'FR', coalesce(max(version), 0) + 1, 'active', 'opt_out_with_info', true, true,
         'Note juridique de test', 'admin:e2e', now(), 'admin:e2e'
       FROM prospection.prosp_country_rules WHERE jurisdiction = 'FR'
       RETURNING id`
    );
    const {
      rows: [establishment],
    } = await client.query<{ id: number }>(
      `INSERT INTO prospection.prosp_establishments
         (reference, name, establishment_type, jurisdiction, primary_domain, domain_fingerprint, dedupe_key, source_id)
       VALUES (prospection.new_reference('ETAB-'), $1, 'clinic', 'FR', $2, $3, $4, $5)
       RETURNING id`,
      [
        `Clinique ${tag}`,
        domain,
        sha256(`e2e:domain:${domain}`),
        `FR:${domain}`,
        source!.id,
      ]
    );
    const {
      rows: [contact],
    } = await client.query<{ reference: string }>(
      `INSERT INTO prospection.prosp_contacts
         (reference, establishment_id, kind, first_name, last_name, job_title, email, email_fingerprint,
          domain_fingerprint, email_status, source_id, collected_at, country_rule_id, retention_until,
          info_deadline_at)
       VALUES (prospection.new_reference('CTC-'), $1, 'person', 'Prénom', 'Nom', 'Direction', $2, $3, $4,
         'valid', $5, now(), $6, now() + interval '3 years', now() + interval '30 days')
       RETURNING reference`,
      [
        establishment!.id,
        email,
        contactFingerprint,
        sha256(`e2e:domain:${domain}`),
        source!.id,
        rule!.id,
      ]
    );
    contactReference = contact!.reference;
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  // La base s'installe arrêtée : lever, arrêter, lever de nouveau (propriétaire, motif).
  expect(
    (
      await call("control.lift", {
        reason: "Levée après installation",
        confirmed: true,
      })
    ).data
  ).toEqual({ changed: true });
  expect(
    (await call("control.stop", { reason: "Arrêt pour essai" })).data
  ).toEqual({ changed: true });
  expect(
    (
      await call("control.lift", {
        reason: "Levée après vérification",
        confirmed: true,
      })
    ).data
  ).toEqual({ changed: true });
  // Le pied des messages : signature et adresse des droits. Le plafond d'envoi reste à 0.
  expect(
    (
      await call("control.setSettings", {
        senderSignature: "L'équipe de recrutement médical",
        rightsContactEmail: "droits@cabinet-exemple.fr",
      })
    ).error
  ).toBeNull();

  // Rédiger, puis relire : le texte enregistré, son empreinte, le destinataire par sa référence.
  const created = await call<{ reference: string; bodySha256: string }>(
    "drafts.create",
    { contact: contactReference, language: "fr", subject: SUBJECT, body: BODY }
  );
  expect(created.error).toBeNull();
  const reference = created.data!.reference;
  const preview = await call<{
    subject: string;
    body: string;
    bodySha256: string;
    checks: unknown[];
    recipient: { label: string };
    outgoing: { text: string } | null;
  }>("queue.preview", { reference });
  expect(preview.data).toMatchObject({
    subject: SUBJECT,
    body: BODY,
    bodySha256: sha256(`${SUBJECT}\n${BODY}`),
    checks: [],
    recipient: {
      label: `Destinataire : ${contactReference} (adresse vérifiée)`,
    },
  });
  expect(JSON.stringify(preview.data)).not.toContain(email);
  expect(preview.data!.outgoing!.text).toContain("{{unsubscribe_url}}");
  expect(
    (await call<{ drafts: Array<{ reference: string }> }>("queue.list")).data!
      .drafts
  ).toContainEqual(expect.objectContaining({ reference }));

  // Une correction change l'empreinte : le texte affiché avant ne s'approuve plus.
  const corrected = await call<{ bodySha256: string }>("drafts.correct", {
    reference,
    bodySha256: preview.data!.bodySha256,
    subject: SUBJECT,
    body: BODY.replace("Bonjour,", "Madame, Monsieur,"),
  });
  expect(corrected.error).toBeNull();
  expect(
    (
      await call("approve", {
        reference,
        bodySha256: preview.data!.bodySha256,
      })
    ).error
  ).toEqual({
    code: "CONFLICT",
    message:
      "Le texte a changé depuis son affichage : relisez-le avant de continuer.",
  });
  expect(
    (
      await call("approve", {
        reference,
        bodySha256: corrected.data!.bodySha256,
      })
    ).data
  ).toEqual({ ok: true, reference });

  // L'approbation porte l'empreinte du contact, posée par la base.
  const {
    rows: [approval],
  } = await db.query<{
    status: string;
    recipient_fingerprint: string;
    body_sha256: string;
  }>(
    `SELECT m.status, a.recipient_fingerprint, a.body_sha256
     FROM prospection.prosp_messages m
     JOIN prospection.prosp_message_approvals a ON a.message_id = m.id
     WHERE m.reference = $1`,
    [reference]
  );
  expect(approval).toEqual({
    status: "approved",
    recipient_fingerprint: contactFingerprint,
    body_sha256: corrected.data!.bodySha256,
  });

  // Le journal : chaque geste a sa ligne, la chaîne est intacte.
  const { rows: lines } = await db.query<{
    action: string;
    actor_kind: string;
  }>(
    `SELECT action, actor_kind FROM prospection.prosp_audit_logs
     WHERE action IN ('stop_lifted', 'stop_triggered', 'settings_changed')
        OR (entity_ref = $1 AND action IN ('message_drafted', 'message_corrected', 'message_approved'))
     ORDER BY chain_seq`,
    [reference]
  );
  expect(lines.map(line => line.action)).toEqual([
    "stop_lifted",
    "stop_triggered",
    "stop_lifted",
    "settings_changed",
    "message_drafted",
    "message_corrected",
    "message_approved",
  ]);
  expect(lines.every(line => line.actor_kind === "admin")).toBe(true);
  const {
    rows: [chain],
  } = await db.query<{ intact: boolean }>(
    "SELECT prospection.verify_audit_chain() IS NULL AS intact"
  );
  expect(chain!.intact).toBe(true);
});
