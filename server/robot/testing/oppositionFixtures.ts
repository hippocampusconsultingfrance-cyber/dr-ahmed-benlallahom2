import { randomBytes } from "node:crypto";
import { fingerprint } from "../exclusion";
import type { TestPool } from "./robotTestDb";

/**
 * Les données des tests de la voie des oppositions sur PostgreSQL
 * (oppositions.pg.test.ts, sequencer/webhook.test.ts) : source, règle de
 * pays, établissement, contact dont les empreintes sont prises avec le
 * poivre du test, message déjà poussé au séquenceur. Les états que seul le
 * robot atteint au fil des passes (message poussé) sont posés sous le
 * superutilisateur, déclencheurs suspendus : ces tests éprouvent la suite.
 */
export type OppositionFixtures = ReturnType<typeof oppositionFixtures>;

export type FixtureContact = {
  id: number;
  reference: string;
  email: string;
  domain: string;
  establishmentId: number;
};

export type FixtureMessage = {
  id: number;
  reference: string;
  leadRef: string;
};

async function one<Row>(
  pool: TestPool,
  text: string,
  values: unknown[] = []
): Promise<Row> {
  const result = await pool.query<Row>(text, values);
  if (result.rows.length !== 1)
    throw new Error(`expected one row, got ${result.rows.length}`);
  return result.rows[0]!;
}

export function oppositionFixtures(pools: {
  superuser: TestPool;
  robot: TestPool;
  site: TestPool;
  pepper: Buffer;
}) {
  const { superuser, robot, site, pepper } = pools;
  let counter = 0;
  const unique = () => `${++counter}${randomBytes(3).toString("hex")}`;
  let sourceId: number | null = null;
  let ruleId: number | null = null;

  /** Sous le superutilisateur, sans déclencheurs (préparer un état). */
  async function asReplica(text: string, values?: unknown[]) {
    const client = await superuser.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(text, values);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function source(): Promise<number> {
    sourceId ??= (
      await one<{ id: number }>(
        site,
        `INSERT INTO prospection.prosp_sources (reference, name, kind, public_label, license_terms, created_by)
         VALUES (prospection.new_reference('SRC-'), 'Liste officielle de test', 'official_list', 'Liste officielle', 'Licence ouverte', 'admin:test')
         RETURNING id`
      )
    ).id;
    return sourceId;
  }

  /** Une version de la règle d'un pays (active par défaut). */
  async function countryRule(
    jurisdiction = "FR",
    status: "active" | "blocked" = "active"
  ): Promise<number> {
    const { version } = await one<{ version: number }>(
      site,
      "SELECT coalesce(max(version), 0) + 1 AS version FROM prospection.prosp_country_rules WHERE jurisdiction = $1",
      [jurisdiction]
    );
    const reviewed = status === "active";
    const { id } = await one<{ id: number }>(
      site,
      `INSERT INTO prospection.prosp_country_rules
         (jurisdiction, version, status, b2b_email_regime, generic_email_allowed, names_allowed,
          legal_note, reviewed_by, reviewed_at, created_by)
       VALUES ($1, $2, $3, 'opt_out_with_info', true, true, 'Note juridique de test', $4, $5, 'admin:test') RETURNING id`,
      [
        jurisdiction,
        version,
        status,
        reviewed ? "admin:test" : null,
        reviewed ? new Date() : null,
      ]
    );
    if (status === "active") ruleId = id;
    return id;
  }

  /** Un contact (personne) d'un nouvel établissement, ses empreintes prises avec le poivre du test. */
  async function contact(
    options: { email?: string; domain?: string } = {}
  ): Promise<FixtureContact> {
    const tag = unique();
    const domain = options.domain ?? `clinique-${tag}.test`;
    const email = options.email ?? `direction.${tag}@${domain}`;
    const domainPrint = fingerprint(pepper, "domain", domain);
    const establishment = await one<{ id: number }>(
      robot,
      `INSERT INTO prospection.prosp_establishments
         (reference, name, establishment_type, jurisdiction, primary_domain, domain_fingerprint, dedupe_key, source_id)
       VALUES (prospection.new_reference('ETAB-'), $1, 'clinic', 'FR', $2, $3, $4, $5)
       RETURNING id`,
      [`Clinique ${tag}`, domain, domainPrint, `FR:${domain}`, await source()]
    );
    const row = await one<{ id: number; reference: string }>(
      robot,
      `INSERT INTO prospection.prosp_contacts
         (reference, establishment_id, kind, first_name, last_name, job_title, email, email_fingerprint,
          domain_fingerprint, email_status, source_id, collected_at, country_rule_id, retention_until)
       VALUES (prospection.new_reference('CTC-'), $1, 'person', 'Prénom', 'Nom', 'Direction', $2, $3, $4,
               'valid', $5, now(), $6, now() + interval '3 years')
       RETURNING id, reference`,
      [
        establishment.id,
        email,
        fingerprint(pepper, "email", email),
        domainPrint,
        await source(),
        ruleId ?? (await countryRule()),
      ]
    );
    return { ...row, email, domain, establishmentId: establishment.id };
  }

  /** Un message de ce contact, déjà poussé au séquenceur (le séquenceur connaît l'adresse). */
  async function pushedMessage(
    target: FixtureContact,
    status: "pushed" | "draft" = "pushed"
  ): Promise<FixtureMessage> {
    const message = await one<{ id: number; reference: string }>(
      site,
      `INSERT INTO prospection.prosp_messages
         (reference, contact_id, establishment_id, message_language, subject, body, body_sha256,
          country_rule_id, legal_footer_version, idempotency_key, created_by, retention_until)
       SELECT prospection.new_reference('MSG-'), c.id, c.establishment_id, 'fr', 'Objet du message', 'Corps du message.',
              repeat('0', 64), c.country_rule_id, 'v1', $2, 'admin:test', now() + interval '3 years'
       FROM prospection.prosp_contacts c WHERE c.id = $1
       RETURNING id, reference`,
      [target.id, `idem-${unique()}`]
    );
    const leadRef = `lead-${unique()}`;
    if (status === "pushed")
      await asReplica(
        `UPDATE prospection.prosp_messages
         SET status = 'pushed', queued_at = now(), pushed_at = now(), sequencer_lead_ref = $2,
             push_attempts = 1, expected_send_by = now() + interval '1 day'
         WHERE id = $1`,
        [message.id, leadRef]
      );
    return { ...message, leadRef };
  }

  /** Les tables du schéma prospection dont une ligne contient ce texte (adresse en clair). */
  async function tablesHolding(text: string): Promise<string[]> {
    const tables = (
      await superuser.query<{ name: string }>(
        "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'prospection' ORDER BY tablename"
      )
    ).rows.map(row => row.name);
    const holding: string[] = [];
    for (const table of tables) {
      const { found } = await one<{ found: boolean }>(
        superuser,
        `SELECT EXISTS (SELECT 1 FROM prospection.${table} t WHERE position(lower($1) IN lower(t::text)) > 0) AS found`,
        [text]
      );
      if (found) holding.push(table);
    }
    return holding;
  }

  return {
    asReplica,
    source,
    countryRule,
    contact,
    pushedMessage,
    tablesHolding,
    one: <Row>(pool: TestPool, text: string, values?: unknown[]) =>
      one<Row>(pool, text, values),
    async rows<Row>(pool: TestPool, text: string, values: unknown[] = []) {
      return (await pool.query<Row>(text, values)).rows;
    },
  };
}
