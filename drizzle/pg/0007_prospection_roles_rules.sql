-- Schéma prospection : rôles, droits, déclencheurs, fonctions, vue et lignes initiales
-- (design § 5.4 et § 5.5). Migration écrite à la main (« pnpm db:generate --custom »), qui ne
-- change pas les tables : son instantané recopie celui de 0006.
--
-- Prérequis : le rôle qui applique les migrations a CREATEROLE (le rôle propriétaire de
-- Neon l'a ; en local, un superutilisateur ou un rôle CREATEROLE), sinon les deux
-- CREATE ROLE ci-dessous échouent. Ils sont idempotents : les rôles de groupe valent
-- pour tout le serveur et survivent à la suppression du schéma. Aucun rôle de connexion
-- n'est créé ici : le rôle du robot (prosp_robot) est créé par le propriétaire, par SQL,
-- avec son mot de passe (docs/robot/EXPLOITATION.md).
--
-- Les protections tiennent dans la base, pour tous les rôles, propriétaire compris :
--  - is_robot_role() reconnaît la session du robot (membre USAGE de prosp_worker, ni
--    superutilisateur ni CREATEROLE) ; toute autre session est « site » ;
--  - les changements d'état d'un message suivent shared/prospection/transitions.ts ;
--  - une approbation lie le texte et l'empreinte du destinataire ; send_allowed refuse
--    la mise en file sans elle, à l'arrêt, sans rapprochement récent, etc. ;
--  - erase_contact est la seule façon d'effacer une identité (rôle du robot seul), faits du
--    contact, adresse de la page source et pages d'où viennent les faits compris ; rien de
--    nouveau (fait, brouillon) ne se rattache ensuite au contact, même en concurrence ;
--  - journal en ajout seul, chaîné, sans aucun réglage de session qui le contourne, dont
--    l'attribution suit la session (robot ou site) ;
--  - l'arrêt général ne se lève que depuis le site, chaque fois avec son auteur et sa raison ;
--  - réservation des dépenses IA en centimes, refusée si un compteur manque ; une
--    réservation soldée ne change plus ;
--  - aucune date dans le futur ne repousse une échéance (jour 28, conservation, fraîcheur
--    du rapprochement, texte des pages lues) ;
--  - au plus max_pages_per_establishment pages demandées par établissement sur 24 heures ; le
--    texte d'une page ne s'écrit qu'à sa lecture, et aucun texte pour une page refusée ou
--    écartée (CHECK) ;
--  - les contrôles qui comptent ou relisent sous un verrou (plafonds, deux contacts actifs,
--    liste d'exclusion, effacement) exigent READ COMMITTED : le niveau d'isolation est un
--    réglage de session, la base refuse les autres.
-- Toutes les fonctions fixent « search_path = pg_catalog, pg_temp » et nomment leurs
-- tables avec le schéma ; aucune n'est exécutable par PUBLIC (une migration qui ajoute une
-- fonction répète le REVOKE EXECUTE … FROM PUBLIC : le défaut de PostgreSQL l'accorde).

DO $$ BEGIN CREATE ROLE prosp_worker NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN CREATE ROLE prosp_site NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
--> statement-breakpoint

-- Identité de la session -------------------------------------------------------------------

-- USAGE (et non MEMBER) : PostgreSQL 16 donne au rôle CREATEROLE qui crée prosp_worker une
-- appartenance sans héritage ; NOT rolcreaterole : avec createrole_self_grant = 'set, inherit',
-- ce rôle aurait USAGE ; NOT rolsuper : pg_has_role est vrai pour un superutilisateur ;
-- session_user : la réponse reste juste dans une fonction SECURITY DEFINER.
CREATE FUNCTION prospection.is_robot_role() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT pg_has_role(r.oid, 'prosp_worker', 'USAGE') AND NOT r.rolsuper AND NOT r.rolcreaterole
                   FROM pg_roles r WHERE r.rolname = session_user), false)
$$;
--> statement-breakpoint
CREATE FUNCTION prospection.actor_class() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN prospection.is_robot_role() THEN 'robot' ELSE 'site' END
$$;
--> statement-breakpoint

-- Références publiques : préfixe + 12 caractères de l'alphabet de secureReference, tirés des
-- octets aléatoires de deux UUID v4 (octets 6 et 8, qui portent la version et la variante, écartés).
CREATE FUNCTION prospection.new_reference(p_prefix text) RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_bytes bytea := decode(replace(gen_random_uuid()::text, '-', ''), 'hex')
                || decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
  v_positions integer[] := ARRAY[0, 1, 2, 3, 4, 5, 7, 9, 10, 11, 12, 13];
  v_result text := '';
  v_position integer;
BEGIN
  IF p_prefix IS NULL OR NOT (p_prefix = ANY (ARRAY['ETAB-', 'CTC-', 'MSG-', 'OPP-', 'SRC-', 'IMP-', 'EVD-', 'ALR-', 'AIC-', 'REC-', 'RGT-'])) THEN
    RAISE EXCEPTION 'reference_refused:prefix';
  END IF;
  FOREACH v_position IN ARRAY v_positions LOOP
    v_result := v_result || substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (get_byte(v_bytes, v_position) & 31) + 1, 1);
  END LOOP;
  RETURN p_prefix || v_result;
END $$;
--> statement-breakpoint

-- Empreinte d'un message : sha256(objet || "\n" || corps), comme server/robot/messageHash.ts.
CREATE FUNCTION prospection.message_body_sha256(p_subject text, p_body text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT encode(sha256(convert_to(p_subject || E'\n' || p_body, 'UTF8')), 'hex')
$$;
--> statement-breakpoint

-- Alerte dédoublonnée tant qu'elle n'est pas résolue ; urgente exactement pour la liste de
-- URGENT_ALERT_KINDS (le CHECK prosp_alerts_urgent_check refuse tout écart).
CREATE FUNCTION prospection.raise_alert(p_kind text, p_dedupe_key text, p_entity_ref text, p_details jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO prospection.prosp_alerts (reference, kind, severity, dedupe_key, entity_ref, details)
  VALUES (
    prospection.new_reference('ALR-'), p_kind,
    CASE WHEN p_kind = ANY (ARRAY['general_stop', 'reconciliation_gap', 'message_not_sent', 'recipient_mismatch',
      'region_violation', 'complaint', 'pepper_mismatch', 'handoff_unreadable', 'role_check_failed',
      'configuration_refused', 'opposition_forward_failed', 'compliance_counter', 'exclusion_bypass_attempt',
      'push_failed']) THEN 'urgent' ELSE 'warning' END,
    p_dedupe_key, p_entity_ref, coalesce(p_details, '{}'::jsonb))
  ON CONFLICT (dedupe_key) WHERE resolved_at IS NULL
  DO UPDATE SET occurrences = prospection.prosp_alerts.occurrences + 1, last_seen_at = now();
END $$;
--> statement-breakpoint

-- Dates et lignes en ajout seul ---------------------------------------------------------------

CREATE FUNCTION prospection.touch_updated_at() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Aucun paramètre, aucun réglage lu : rien ne la contourne, sinon désactiver le déclencheur,
-- ce que seuls le propriétaire et un superutilisateur peuvent (compteurs quotidiens, chaîne).
CREATE FUNCTION prospection.refuse_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only:%', TG_TABLE_NAME;
END $$;
--> statement-breakpoint

-- Journal chaîné ------------------------------------------------------------------------------

CREATE FUNCTION prospection.audit_row_hash(
  p_prev text, p_seq bigint, p_created timestamptz, p_actor_kind text, p_actor_ref text, p_action text,
  p_entity_type text, p_entity_ref text, p_rule_version text, p_metadata jsonb)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT encode(sha256(convert_to(coalesce(p_prev, '') || '|' || jsonb_build_array(
    p_seq, to_char(p_created AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), p_actor_kind, p_actor_ref,
    p_action, p_entity_type, p_entity_ref, p_rule_version, p_metadata)::text, 'UTF8')), 'hex')
$$;
--> statement-breakpoint
-- La tête n'a aucun droit pour personne : seule cette fonction (propriétaire) la change.
-- Une insertion au journal est la dernière instruction de son lot (verrou de la tête).
-- L'attribution suit la session : une session du robot écrit robot ou system, avec une
-- référence de lettres, chiffres et « _:.- », jamais une référence admin (quelle que soit la
-- casse) ni un acte du seul site ; une session du site n'écrit qu'admin (system est réservé
-- au robot, comme dans trigger_stop), jamais une référence robot ou system ni un acte du
-- seul robot.
CREATE FUNCTION prospection.audit_chain() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_seq bigint;
  v_hash text;
  -- shared/prospection/constants.ts : SITE_ONLY_AUDIT_ACTIONS, puis ROBOT_ONLY_AUDIT_ACTIONS.
  v_site_only constant text[] := ARRAY['stop_lifted', 'settings_changed', 'caps_changed', 'country_rule_added',
    'country_closed', 'source_created', 'source_terms_reviewed', 'import_uploaded', 'fact_confirmed', 'fact_rejected',
    'message_drafted', 'message_corrected', 'message_approved', 'message_rejected', 'opposition_handed_off',
    'opposition_override', 'reconciliation_requested', 'reconciliation_gap_acknowledged', 'rights_lookup',
    'rights_exported', 'rights_erasure_requested', 'alert_resolved', 'journal_exported', 'job_retried',
    'exclusions_exported'];
  v_robot_only constant text[] := ARRAY['pepper_check_written', 'import_processed', 'page_read', 'message_queued',
    'message_pushed', 'message_failed', 'message_event', 'contact_erased', 'opposition_recorded',
    'opposition_forwarded', 'sequencer_paused', 'reconciliation_run', 'purge_day28', 'purge_contacts', 'purge_pages'];
BEGIN
  IF prospection.is_robot_role() THEN
    IF NEW.actor_kind NOT IN ('robot', 'system') THEN RAISE EXCEPTION 'audit_refused:actor_kind'; END IF;
    IF NEW.actor_ref !~ '^[A-Za-z0-9_:.-]{1,160}$' OR NEW.actor_ref ~* '^admin(:|$)' THEN
      RAISE EXCEPTION 'audit_refused:actor_ref';
    END IF;
    IF NEW.action = ANY (v_site_only) THEN RAISE EXCEPTION 'audit_refused:site_action'; END IF;
  ELSE
    IF NEW.actor_kind IS DISTINCT FROM 'admin' THEN RAISE EXCEPTION 'audit_refused:actor_kind'; END IF;
    IF NEW.actor_ref ~* '^(robot|system)(:|$)' THEN RAISE EXCEPTION 'audit_refused:actor_ref'; END IF;
    IF NEW.action = ANY (v_robot_only) THEN RAISE EXCEPTION 'audit_refused:robot_action'; END IF;
  END IF;
  SELECT last_seq, last_hash INTO v_seq, v_hash FROM prospection.prosp_audit_chain_head WHERE id = 1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'audit_refused:chain_head_missing'; END IF;
  NEW.chain_seq := v_seq + 1;
  NEW.created_at := clock_timestamp();
  NEW.prev_hash := v_hash;
  NEW.metadata := coalesce(NEW.metadata, '{}'::jsonb);
  NEW.row_hash := prospection.audit_row_hash(NEW.prev_hash, NEW.chain_seq, NEW.created_at, NEW.actor_kind,
    NEW.actor_ref, NEW.action, NEW.entity_type, NEW.entity_ref, NEW.rule_version, NEW.metadata);
  UPDATE prospection.prosp_audit_chain_head SET last_seq = NEW.chain_seq, last_hash = NEW.row_hash WHERE id = 1;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- NULL quand la chaîne est intacte ; sinon le premier chain_seq faux ; -1 quand la tête ne
-- désigne pas la dernière ligne (ligne finale supprimée, tête modifiée).
CREATE FUNCTION prospection.verify_audit_chain() RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r record;
  v_expected bigint := 1;
  v_prev text := NULL;
  v_head record;
BEGIN
  FOR r IN SELECT * FROM prospection.prosp_audit_logs ORDER BY chain_seq LOOP
    IF r.chain_seq <> v_expected THEN RETURN v_expected; END IF;
    IF r.prev_hash IS DISTINCT FROM v_prev OR r.row_hash IS DISTINCT FROM prospection.audit_row_hash(
         r.prev_hash, r.chain_seq, r.created_at, r.actor_kind, r.actor_ref, r.action, r.entity_type,
         r.entity_ref, r.rule_version, r.metadata) THEN
      RETURN r.chain_seq;
    END IF;
    v_prev := r.row_hash;
    v_expected := v_expected + 1;
  END LOOP;
  SELECT last_seq, last_hash INTO v_head FROM prospection.prosp_audit_chain_head WHERE id = 1;
  IF NOT FOUND OR v_head.last_seq <> v_expected - 1 OR v_head.last_hash IS DISTINCT FROM v_prev THEN
    RETURN -1;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

-- Réglages, arrêt général, pays ---------------------------------------------------------------

CREATE FUNCTION prospection.settings_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_robot boolean := prospection.is_robot_role();
  v_robot_columns text[] := ARRAY['sequencer_cursor', 'sequencer_polled_at', 'sequencer_paused_at', 'pepper_check',
    'general_stop', 'stop_reason', 'stopped_by', 'stopped_at', 'updated_at'];
  v_stopping boolean := NOT OLD.general_stop AND NEW.general_stop;
BEGIN
  IF NEW.id <> OLD.id THEN RAISE EXCEPTION 'settings_refused:id'; END IF;
  IF OLD.pepper_check IS NOT NULL AND NEW.pepper_check IS DISTINCT FROM OLD.pepper_check THEN
    RAISE EXCEPTION 'settings_refused:pepper_check_write_once';
  END IF;
  IF NEW.schema_version < OLD.schema_version THEN RAISE EXCEPTION 'settings_refused:schema_version'; END IF;
  IF v_robot THEN
    -- Le robot n'écrit que son curseur, sa pause, le contrôle du poivre, et l'arrêt (jamais la levée).
    IF OLD.general_stop AND NOT NEW.general_stop THEN RAISE EXCEPTION 'settings_refused:robot_cannot_lift'; END IF;
    IF (to_jsonb(NEW) - v_robot_columns) IS DISTINCT FROM (to_jsonb(OLD) - v_robot_columns) THEN
      RAISE EXCEPTION 'settings_refused:robot_column';
    END IF;
    IF NOT v_stopping AND (NEW.stop_reason IS DISTINCT FROM OLD.stop_reason OR NEW.stopped_by IS DISTINCT FROM OLD.stopped_by
        OR NEW.stopped_at IS DISTINCT FROM OLD.stopped_at) THEN
      RAISE EXCEPTION 'settings_refused:robot_column';
    END IF;
  END IF;
  -- Chaque levée porte son auteur et sa raison, écrits dans la même instruction : un arrêt
  -- efface ceux de la levée précédente, qui ne changent pas autrement.
  IF OLD.general_stop AND NOT NEW.general_stop THEN
    IF NEW.lifted_by IS NULL OR char_length(btrim(coalesce(NEW.lift_reason, ''))) < 10 THEN
      RAISE EXCEPTION 'settings_refused:lift_reason';
    END IF;
    NEW.lifted_at := now();
  ELSIF v_stopping THEN
    IF char_length(btrim(NEW.stop_reason)) = 0 OR char_length(btrim(NEW.stopped_by)) = 0 THEN
      RAISE EXCEPTION 'settings_refused:stop_reason';
    END IF;
    NEW.stopped_at := now();
    NEW.lifted_by := NULL;
    NEW.lift_reason := NULL;
    NEW.lifted_at := NULL;
  ELSIF NEW.lifted_by IS DISTINCT FROM OLD.lifted_by OR NEW.lift_reason IS DISTINCT FROM OLD.lift_reason
        OR NEW.lifted_at IS DISTINCT FROM OLD.lifted_at THEN
    RAISE EXCEPTION 'settings_refused:lift_columns';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Arrêter : une session du robot écrit robot ou system, une session du site admin ; la
-- référence suit les règles du journal (audit_chain), vérifiées ici pour un refus clair.
-- Renvoie false quand le robot était déjà arrêté (rien ne change alors).
CREATE FUNCTION prospection.trigger_stop(p_actor_kind text, p_actor_ref text, p_reason text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_robot boolean := prospection.is_robot_role();
  v_stopped boolean;
BEGIN
  IF v_robot AND p_actor_kind IS DISTINCT FROM 'robot' AND p_actor_kind IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'stop_refused:actor_kind';
  END IF;
  IF NOT v_robot AND p_actor_kind IS DISTINCT FROM 'admin' THEN RAISE EXCEPTION 'stop_refused:actor_kind'; END IF;
  IF p_actor_ref IS NULL OR char_length(btrim(p_actor_ref)) = 0 OR char_length(p_actor_ref) > 150 OR p_actor_ref ~ '@'
     OR (v_robot AND (p_actor_ref !~ '^[A-Za-z0-9_:.-]+$' OR p_actor_ref ~* '^admin(:|$)'))
     OR (NOT v_robot AND p_actor_ref ~* '^(robot|system)(:|$)') THEN
    RAISE EXCEPTION 'stop_refused:actor_ref';
  END IF;
  IF p_reason IS NULL OR char_length(btrim(p_reason)) = 0 OR char_length(p_reason) > 500 THEN
    RAISE EXCEPTION 'stop_refused:reason';
  END IF;
  SELECT general_stop INTO v_stopped FROM prospection.prosp_settings WHERE id = 1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'stop_refused:settings_missing'; END IF;
  IF v_stopped THEN RETURN false; END IF;
  UPDATE prospection.prosp_settings
  SET general_stop = true, stop_reason = p_reason, stopped_by = p_actor_kind || ':' || p_actor_ref
  WHERE id = 1;
  PERFORM prospection.raise_alert('general_stop', 'general_stop', NULL, jsonb_build_object('by', p_actor_kind));
  INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, entity_type, metadata)
  VALUES (p_actor_kind, p_actor_ref, 'stop_triggered', 'settings', '{}'::jsonb);
  RETURN true;
END $$;
--> statement-breakpoint
-- Lever : depuis le site seulement (le droit d'exécuter n'est donné qu'à prosp_site), avec
-- une raison d'au moins 10 caractères. Ne relance jamais le séquenceur.
CREATE FUNCTION prospection.lift_stop(p_open_id text, p_reason text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_stopped boolean;
BEGIN
  IF prospection.is_robot_role() THEN RAISE EXCEPTION 'lift_refused:robot'; END IF;
  IF p_open_id IS NULL OR char_length(btrim(p_open_id)) = 0 OR char_length(p_open_id) > 120 OR p_open_id ~ '@'
     OR p_open_id ~* '^(robot|system)(:|$)' THEN
    RAISE EXCEPTION 'lift_refused:open_id';
  END IF;
  IF char_length(btrim(coalesce(p_reason, ''))) < 10 OR char_length(p_reason) > 500 THEN
    RAISE EXCEPTION 'lift_refused:reason';
  END IF;
  SELECT general_stop INTO v_stopped FROM prospection.prosp_settings WHERE id = 1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'lift_refused:settings_missing'; END IF;
  IF NOT v_stopped THEN RETURN false; END IF;
  UPDATE prospection.prosp_settings
  SET general_stop = false, lift_reason = p_reason, lifted_by = 'admin:' || p_open_id
  WHERE id = 1;
  INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, entity_type, metadata)
  VALUES ('admin', p_open_id, 'stop_lifted', 'settings', '{}'::jsonb);
  RETURN true;
END $$;
--> statement-breakpoint
-- Règles pays : chaque version suit la précédente ; une session du robot n'en ajoute aucune.
CREATE FUNCTION prospection.country_rules_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF prospection.is_robot_role() THEN RAISE EXCEPTION 'country_rule_refused:robot'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('prospection.country_rules:' || NEW.jurisdiction));
  IF NEW.version <> coalesce((SELECT max(version) FROM prospection.prosp_country_rules
                              WHERE jurisdiction = NEW.jurisdiction), 0) + 1 THEN
    RAISE EXCEPTION 'country_rule_refused:version';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE VIEW prospection.v_current_country_rules AS
SELECT DISTINCT ON (r.jurisdiction)
  r.id, r.jurisdiction, r.version, r.status, r.b2b_email_regime, r.generic_email_allowed, r.names_allowed,
  r.legal_note, r.reviewed_by, r.reviewed_at, r.created_by, r.created_at,
  (r.status = 'active' AND r.b2b_email_regime IN ('opt_out_with_info', 'soft_opt_in')) AS sendable
FROM prospection.prosp_country_rules r
ORDER BY r.jurisdiction, r.version DESC;
--> statement-breakpoint
-- « Fermer le pays » (n'importe quel administrateur) : une version bloquée, les messages
-- approuvés de ce pays annulés, l'alerte country_closed_pushed_messages pour ceux déjà en
-- file ou poussés (à arrêter au séquenceur). Rouvrir, une nouvelle version active, est
-- réservé au propriétaire (contrôlé par le site).
CREATE FUNCTION prospection.close_country(p_jurisdiction text, p_open_id text, p_reason text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_current record;
  v_id integer;
  v_version integer;
  v_cancelled integer;
  v_live integer;
BEGIN
  IF prospection.is_robot_role() THEN RAISE EXCEPTION 'close_country_refused:robot'; END IF;
  IF p_jurisdiction IS NULL OR p_jurisdiction !~ '^[A-Z]{2}(-[A-Z0-9]{2,6})?$' THEN
    RAISE EXCEPTION 'close_country_refused:jurisdiction';
  END IF;
  IF p_open_id IS NULL OR char_length(btrim(p_open_id)) = 0 OR char_length(p_open_id) > 120 OR p_open_id ~ '@'
     OR p_open_id ~* '^(robot|system)(:|$)' THEN
    RAISE EXCEPTION 'close_country_refused:open_id';
  END IF;
  IF char_length(btrim(coalesce(p_reason, ''))) < 10 OR char_length(p_reason) > 1000 THEN
    RAISE EXCEPTION 'close_country_refused:reason';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('prospection.country_rules:' || p_jurisdiction));
  SELECT * INTO v_current FROM prospection.prosp_country_rules
  WHERE jurisdiction = p_jurisdiction ORDER BY version DESC LIMIT 1;
  v_version := coalesce(v_current.version, 0) + 1;
  INSERT INTO prospection.prosp_country_rules
    (jurisdiction, version, status, b2b_email_regime, generic_email_allowed, names_allowed, legal_note, created_by)
  VALUES (p_jurisdiction, v_version, 'blocked', coalesce(v_current.b2b_email_regime, 'unknown_block'),
    coalesce(v_current.generic_email_allowed, false), coalesce(v_current.names_allowed, false), p_reason,
    'admin:' || p_open_id)
  RETURNING id INTO v_id;
  UPDATE prospection.prosp_messages m SET status = 'cancelled'
  FROM prospection.prosp_establishments e
  WHERE e.id = m.establishment_id AND e.jurisdiction = p_jurisdiction AND m.status = 'approved';
  GET DIAGNOSTICS v_cancelled = ROW_COUNT;
  SELECT count(*) INTO v_live FROM prospection.prosp_messages m
  JOIN prospection.prosp_establishments e ON e.id = m.establishment_id
  WHERE e.jurisdiction = p_jurisdiction AND m.status IN ('queued', 'pushed');
  IF v_live > 0 THEN
    PERFORM prospection.raise_alert('country_closed_pushed_messages',
      'country_closed_pushed_messages:' || p_jurisdiction || ':' || v_version, p_jurisdiction,
      jsonb_build_object('jurisdiction', p_jurisdiction, 'version', v_version, 'count', v_live));
  END IF;
  INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, entity_type, entity_ref, rule_version, metadata)
  VALUES ('admin', p_open_id, 'country_closed', 'country_rule', p_jurisdiction, p_jurisdiction || ':v' || v_version,
    jsonb_build_object('version', v_version, 'cancelled', v_cancelled, 'queued_or_pushed', v_live));
  RETURN v_id;
END $$;
--> statement-breakpoint

-- Contacts ------------------------------------------------------------------------------------

-- Les contrôles sous verrou relisent ce que d'autres transactions viennent de valider : en
-- REPEATABLE READ ou SERIALIZABLE, l'instantané pris avant le verrou ne le verrait pas
-- (contact_refused:isolation). Le niveau est un réglage de session : la base le vérifie.
CREATE FUNCTION prospection.contacts_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_establishment record;
  v_rule record;
  v_days smallint;
  v_active integer;
  v_fingerprint text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'contact_refused:isolation';
    END IF;
    -- Le verrou de l'établissement range les insertions concurrentes : deux contacts actifs au plus.
    SELECT * INTO v_establishment FROM prospection.prosp_establishments WHERE id = NEW.establishment_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'contact_refused:establishment_missing'; END IF;
    -- Contrôle n° 1 : la liste d'exclusion, sous le verrou de chaque empreinte (dans l'ordre),
    -- que prend aussi l'inscription d'une exclusion (suppressions_guard) : une exclusion
    -- validée pendant l'insertion est vue.
    FOR v_fingerprint IN
      SELECT DISTINCT f FROM unnest(ARRAY[NEW.email_fingerprint, NEW.domain_fingerprint,
                                          v_establishment.domain_fingerprint]) AS f
      WHERE f IS NOT NULL ORDER BY f
    LOOP
      PERFORM pg_advisory_xact_lock(hashtext('prospection.fingerprint:' || v_fingerprint));
    END LOOP;
    IF EXISTS (SELECT 1 FROM prospection.prosp_suppressions s
               WHERE (s.scope = 'email' AND s.fingerprint = NEW.email_fingerprint)
                  OR (s.scope = 'domain' AND (s.fingerprint = NEW.domain_fingerprint
                                              OR s.fingerprint = v_establishment.domain_fingerprint))) THEN
      RAISE EXCEPTION 'contact_excluded';
    END IF;
    SELECT * INTO v_rule FROM prospection.v_current_country_rules WHERE jurisdiction = v_establishment.jurisdiction;
    IF NOT FOUND OR v_rule.id <> NEW.country_rule_id THEN RAISE EXCEPTION 'contact_refused:country_rule_not_current'; END IF;
    IF v_rule.status <> 'active' THEN RAISE EXCEPTION 'contact_refused:country_not_active'; END IF;
    IF NEW.kind = 'person' AND (NEW.first_name IS NOT NULL OR NEW.last_name IS NOT NULL) AND NOT v_rule.names_allowed THEN
      RAISE EXCEPTION 'contact_refused:names_not_allowed';
    END IF;
    IF NEW.status <> 'new' THEN RAISE EXCEPTION 'contact_refused:status'; END IF;
    -- Une date future repousserait l'échéance du jour 28 et la conservation (5 minutes d'écart d'horloge admises).
    IF NEW.collected_at > now() + interval '5 minutes' THEN RAISE EXCEPTION 'contact_refused:collected_at_future'; END IF;
    IF NEW.last_inbound_at > now() + interval '5 minutes' THEN RAISE EXCEPTION 'contact_refused:last_inbound_at'; END IF;
    SELECT count(*) INTO v_active FROM prospection.prosp_contacts
    WHERE establishment_id = NEW.establishment_id AND status IN ('new', 'in_sequence', 'replied');
    IF v_active >= 2 THEN RAISE EXCEPTION 'contact_refused:too_many_contacts'; END IF;
    SELECT info_deadline_days INTO v_days FROM prospection.prosp_settings WHERE id = 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'contact_refused:settings_unreadable'; END IF;
    NEW.info_deadline_at := CASE WHEN NEW.kind = 'person' THEN NEW.collected_at + make_interval(days => v_days) END;
    IF NEW.kind = 'person' AND NEW.info_deadline_at <= now() THEN RAISE EXCEPTION 'contact_refused:too_old_to_inform'; END IF;
    NEW.info_notice_sent_at := NULL;
    NEW.erased_at := NULL;
    NEW.created_at := now();
  ELSE
    IF NEW.id <> OLD.id OR NEW.reference <> OLD.reference OR NEW.establishment_id <> OLD.establishment_id
       OR NEW.kind <> OLD.kind OR NEW.collected_at <> OLD.collected_at OR NEW.source_id <> OLD.source_id
       OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'contact_refused:immutable';
    END IF;
    IF OLD.status = 'erased' AND NEW.status <> 'erased' THEN RAISE EXCEPTION 'contact_refused:erased_is_terminal'; END IF;
    -- « Ne plus contacter » ne se lève pas : seul l'effacement peut suivre.
    IF OLD.status = 'do_not_contact' AND NEW.status NOT IN ('do_not_contact', 'erased') THEN
      RAISE EXCEPTION 'contact_refused:do_not_contact_is_final';
    END IF;
    -- Un contact qui redevient actif (après un échec d'adresse, par exemple) compte, sous le
    -- même verrou qu'une insertion, dans les deux contacts actifs de l'établissement.
    IF OLD.status NOT IN ('new', 'in_sequence', 'replied') AND NEW.status IN ('new', 'in_sequence', 'replied') THEN
      IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'contact_refused:isolation';
      END IF;
      PERFORM 1 FROM prospection.prosp_establishments WHERE id = NEW.establishment_id FOR UPDATE;
      SELECT count(*) INTO v_active FROM prospection.prosp_contacts
      WHERE establishment_id = NEW.establishment_id AND id <> NEW.id AND status IN ('new', 'in_sequence', 'replied');
      IF v_active >= 2 THEN RAISE EXCEPTION 'contact_refused:too_many_contacts'; END IF;
    END IF;
    -- Effacer passe par erase_contact (rôle du robot seul), qui annule, marque et journalise ;
    -- le robot n'a aucun droit sur les colonnes d'identité, le CHECK d'effacement l'arrête seul.
    IF OLD.status <> 'erased' AND NEW.status = 'erased' AND NOT prospection.is_robot_role() THEN
      RAISE EXCEPTION 'contact_refused:erase_through_erase_contact';
    END IF;
    -- Le dernier message reçu ne recule pas et n'est jamais dans le futur (il fixe la conservation).
    IF NEW.last_inbound_at IS DISTINCT FROM OLD.last_inbound_at
       AND (NEW.last_inbound_at IS NULL OR NEW.last_inbound_at > now() + interval '5 minutes'
            OR NEW.last_inbound_at < OLD.last_inbound_at) THEN
      RAISE EXCEPTION 'contact_refused:last_inbound_at';
    END IF;
    IF OLD.info_notice_sent_at IS NOT NULL AND NEW.info_notice_sent_at IS DISTINCT FROM OLD.info_notice_sent_at THEN
      RAISE EXCEPTION 'contact_refused:info_notice_write_once';
    END IF;
    IF NEW.info_deadline_at IS DISTINCT FROM OLD.info_deadline_at AND NEW.status <> 'erased' THEN
      RAISE EXCEPTION 'contact_refused:info_deadline';
    END IF;
    -- Verrou du destinataire, pour tous les rôles : une fois un message approuvé, en file ou
    -- poussé, l'adresse ne change plus que vers NULL (erase_contact).
    IF ((NEW.email IS DISTINCT FROM OLD.email AND NEW.email IS NOT NULL)
        OR (NEW.email_fingerprint IS DISTINCT FROM OLD.email_fingerprint AND NEW.email_fingerprint IS NOT NULL)
        OR (NEW.domain_fingerprint IS DISTINCT FROM OLD.domain_fingerprint AND NEW.domain_fingerprint IS NOT NULL))
       AND EXISTS (SELECT 1 FROM prospection.prosp_messages
                   WHERE contact_id = NEW.id AND status IN ('approved', 'queued', 'pushed')) THEN
      RAISE EXCEPTION 'recipient_locked';
    END IF;
  END IF;
  NEW.retention_until := greatest(NEW.collected_at, coalesce(NEW.last_inbound_at, NEW.collected_at)) + interval '3 years';
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Porte d'envoi -------------------------------------------------------------------------------

-- Lève send_refused:<code> au premier contrôle qui échoue. Étape 'approval' (contrôle n° 2,
-- à l'approbation) ou 'queue' (approved → queued) ; le code répète chaque contrôle pour
-- donner des codes clairs (shared/prospection/sendChecks.ts), la base décide.
CREATE FUNCTION prospection.send_allowed(m prospection.prosp_messages, p_stage text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_contact record;
  v_establishment record;
  v_rule record;
  v_approval record;
  v_stopped boolean;
  v_run record;
BEGIN
  IF p_stage IS NULL OR p_stage NOT IN ('approval', 'queue') THEN RAISE EXCEPTION 'send_refused:stage'; END IF;
  SELECT * INTO v_contact FROM prospection.prosp_contacts WHERE id = m.contact_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'send_refused:contact_missing'; END IF;
  SELECT * INTO v_establishment FROM prospection.prosp_establishments WHERE id = m.establishment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'send_refused:establishment_missing'; END IF;
  IF p_stage = 'queue' THEN
    SELECT * INTO v_approval FROM prospection.prosp_message_approvals WHERE message_id = m.id;
    IF NOT FOUND OR v_approval.body_sha256 <> m.body_sha256 THEN RAISE EXCEPTION 'send_refused:approval_missing'; END IF;
    IF v_approval.recipient_fingerprint IS DISTINCT FROM v_contact.email_fingerprint THEN
      RAISE EXCEPTION 'send_refused:recipient_changed';
    END IF;
    SELECT general_stop INTO v_stopped FROM prospection.prosp_settings WHERE id = 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'send_refused:settings_unreadable'; END IF;
    IF v_stopped THEN RAISE EXCEPTION 'send_refused:general_stop'; END IF;
  END IF;
  IF v_contact.status NOT IN ('new', 'in_sequence') THEN RAISE EXCEPTION 'send_refused:contact_status'; END IF;
  IF v_contact.email IS NULL OR v_contact.email_fingerprint IS NULL THEN RAISE EXCEPTION 'send_refused:email_missing'; END IF;
  IF v_contact.email_status <> 'valid' THEN RAISE EXCEPTION 'send_refused:email_not_valid'; END IF;
  IF EXISTS (SELECT 1 FROM prospection.prosp_suppressions
             WHERE scope = 'email' AND fingerprint = v_contact.email_fingerprint) THEN
    RAISE EXCEPTION 'send_refused:suppressed_email';
  END IF;
  IF EXISTS (SELECT 1 FROM prospection.prosp_suppressions
             WHERE scope = 'domain' AND fingerprint = v_contact.domain_fingerprint) THEN
    RAISE EXCEPTION 'send_refused:suppressed_domain';
  END IF;
  IF v_establishment.domain_fingerprint IS NOT NULL AND EXISTS (SELECT 1 FROM prospection.prosp_suppressions
             WHERE scope = 'domain' AND fingerprint = v_establishment.domain_fingerprint) THEN
    RAISE EXCEPTION 'send_refused:suppressed_establishment_domain';
  END IF;
  IF v_establishment.pipeline_state IN ('excluded', 'quarantine') OR v_establishment.site_access = 'site_blocked' THEN
    RAISE EXCEPTION 'send_refused:establishment_blocked';
  END IF;
  SELECT * INTO v_rule FROM prospection.v_current_country_rules WHERE jurisdiction = v_establishment.jurisdiction;
  IF NOT FOUND OR v_rule.id <> m.country_rule_id THEN RAISE EXCEPTION 'send_refused:country_rule_not_current'; END IF;
  IF NOT v_rule.sendable THEN RAISE EXCEPTION 'send_refused:country_not_sendable'; END IF;
  IF v_contact.kind = 'generic_mailbox' AND NOT v_rule.generic_email_allowed THEN
    RAISE EXCEPTION 'send_refused:contact_kind_not_allowed';
  END IF;
  -- Fraîcheur du rapprochement : dès qu'un message a pu être poussé, le dernier rapprochement
  -- terminé doit être ok (ou sans objet) et dater de moins de 26 heures. « A pu être poussé » :
  -- pushed_at (posé à l'entrée en pushed, puis figé pour tout rôle), pushed ou sent, ou un
  -- message mis en file puis clos (échec ou annulation après un délai dépassé : le séquenceur
  -- peut l'avoir reçu ; queued_at ne redevient jamais NULL).
  IF p_stage = 'queue' AND EXISTS (SELECT 1 FROM prospection.prosp_messages
                                   WHERE pushed_at IS NOT NULL OR status IN ('pushed', 'sent')
                                      OR (queued_at IS NOT NULL AND status IN ('failed', 'cancelled'))) THEN
    SELECT outcome, started_at INTO v_run FROM prospection.prosp_reconciliation_runs
    WHERE outcome <> 'running' ORDER BY started_at DESC LIMIT 1;
    IF NOT FOUND OR v_run.outcome NOT IN ('ok', 'not_applicable') OR v_run.started_at <= now() - interval '26 hours' THEN
      RAISE EXCEPTION 'send_refused:reconciliation_stale';
    END IF;
  END IF;
END $$;
--> statement-breakpoint

-- Messages ------------------------------------------------------------------------------------

CREATE FUNCTION prospection.messages_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := prospection.actor_class();
  v_marker constant text := '[contenu effacé]';
  -- shared/prospection/transitions.ts, sous la forme acteur:de>vers.
  v_transitions constant text[] := ARRAY[
    'site:draft>approved', 'site:draft>rejected', 'site:draft>cancelled', 'site:approved>cancelled',
    'robot:draft>cancelled', 'robot:approved>cancelled', 'robot:approved>queued', 'robot:queued>pushed',
    'robot:queued>approved', 'robot:queued>failed', 'robot:queued>cancelled', 'robot:pushed>sent',
    'robot:pushed>failed', 'robot:pushed>cancelled'];
  -- Ce que le robot peut encore écrire sur un message envoyé ou clos : dates et compteur.
  v_closed_columns constant text[] := ARRAY['sent_at', 'replied_at', 'bounced_at', 'unsubscribed_at', 'followups_seen',
    'updated_at', 'subject', 'body', 'body_sha256', 'content_erased_at'];
  v_contact record;
  v_rule_id integer;
  v_content_changed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF v_actor = 'robot' THEN RAISE EXCEPTION 'message_refused:robot_insert'; END IF;
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'message_refused:insert_not_draft'; END IF;
    -- Verrou partagé du contact : un brouillon écrit pendant erase_contact attend sa fin, puis
    -- voit l'effacement ; rien de nouveau ne se rédige pour un contact effacé.
    SELECT * INTO v_contact FROM prospection.prosp_contacts WHERE id = NEW.contact_id FOR SHARE;
    IF NOT FOUND OR v_contact.establishment_id <> NEW.establishment_id THEN
      RAISE EXCEPTION 'message_refused:establishment_mismatch';
    END IF;
    IF v_contact.status = 'erased' THEN RAISE EXCEPTION 'message_refused:contact_erased'; END IF;
    SELECT r.id INTO v_rule_id FROM prospection.v_current_country_rules r
    JOIN prospection.prosp_establishments e ON e.jurisdiction = r.jurisdiction
    WHERE e.id = NEW.establishment_id;
    IF v_rule_id IS DISTINCT FROM NEW.country_rule_id THEN RAISE EXCEPTION 'message_refused:country_rule_not_current'; END IF;
    IF NEW.content_erased_at IS NOT NULL THEN RAISE EXCEPTION 'message_refused:content_erased_at'; END IF;
    NEW.body_sha256 := prospection.message_body_sha256(NEW.subject, NEW.body);
    NEW.push_attempts := 0;
    NEW.sequencer_lead_ref := NULL;
    NEW.pushed_sha256 := NULL;
    NEW.decided_at := NULL;
    NEW.queued_at := NULL;
    NEW.pushed_at := NULL;
    NEW.sent_at := NULL;
    NEW.created_at := now();
    RETURN NEW;
  END IF;

  IF NEW.id <> OLD.id OR NEW.reference <> OLD.reference OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at
     OR NEW.retention_until <> OLD.retention_until THEN
    RAISE EXCEPTION 'message_refused:immutable';
  END IF;

  v_content_changed := NEW.subject IS DISTINCT FROM OLD.subject OR NEW.body IS DISTINCT FROM OLD.body;
  IF v_content_changed AND NEW.subject = v_marker AND NEW.body = v_marker
     AND (SELECT status FROM prospection.prosp_contacts WHERE id = OLD.contact_id) = 'erased' THEN
    -- Règle du marqueur, dictée par les données : contact effacé, tout état ; l'empreinte reste.
    -- Seuls l'objet, le corps et la date d'effacement changent alors.
    IF NEW.contact_id <> OLD.contact_id OR NEW.establishment_id <> OLD.establishment_id
       OR NEW.message_language <> OLD.message_language OR NEW.country_rule_id <> OLD.country_rule_id
       OR NEW.evidence_ids IS DISTINCT FROM OLD.evidence_ids OR NEW.legal_footer_version <> OLD.legal_footer_version
       OR NEW.corrected_by_validator <> OLD.corrected_by_validator THEN
      RAISE EXCEPTION 'message_refused:marker_only';
    END IF;
    NEW.body_sha256 := OLD.body_sha256;
    NEW.content_erased_at := coalesce(OLD.content_erased_at, now());
  ELSE
    IF NEW.body_sha256 IS DISTINCT FROM OLD.body_sha256 AND NOT v_content_changed THEN
      RAISE EXCEPTION 'message_refused:hash_locked';
    END IF;
    IF NEW.content_erased_at IS DISTINCT FROM OLD.content_erased_at THEN
      RAISE EXCEPTION 'message_refused:content_erased_at';
    END IF;
    IF v_content_changed OR NEW.contact_id <> OLD.contact_id OR NEW.establishment_id <> OLD.establishment_id
       OR NEW.message_language <> OLD.message_language OR NEW.country_rule_id <> OLD.country_rule_id
       OR NEW.evidence_ids IS DISTINCT FROM OLD.evidence_ids OR NEW.legal_footer_version <> OLD.legal_footer_version
       OR NEW.corrected_by_validator <> OLD.corrected_by_validator THEN
      IF v_actor = 'robot' THEN RAISE EXCEPTION 'message_refused:robot_content'; END IF;
      IF OLD.status <> 'draft' OR OLD.content_erased_at IS NOT NULL THEN
        RAISE EXCEPTION 'message_refused:content_locked';
      END IF;
      IF NEW.contact_id <> OLD.contact_id OR NEW.establishment_id <> OLD.establishment_id THEN
        RAISE EXCEPTION 'message_refused:recipient_immutable';
      END IF;
      IF NEW.country_rule_id <> OLD.country_rule_id THEN
        SELECT r.id INTO v_rule_id FROM prospection.v_current_country_rules r
        JOIN prospection.prosp_establishments e ON e.jurisdiction = r.jurisdiction
        WHERE e.id = NEW.establishment_id;
        IF v_rule_id IS DISTINCT FROM NEW.country_rule_id THEN
          RAISE EXCEPTION 'message_refused:country_rule_not_current';
        END IF;
      END IF;
      NEW.body_sha256 := prospection.message_body_sha256(NEW.subject, NEW.body);
    END IF;
  END IF;

  IF NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason AND OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'message_refused:rejection_reason';
  END IF;
  -- Ce dont send_allowed déduit qu'un message a pu être poussé ne s'efface pour aucun rôle :
  -- pushed_at, une fois posé, ne change plus ; queued_at ne redevient jamais NULL.
  IF OLD.pushed_at IS NOT NULL AND NEW.pushed_at IS DISTINCT FROM OLD.pushed_at THEN
    RAISE EXCEPTION 'message_refused:pushed_at_write_once';
  END IF;
  IF OLD.queued_at IS NOT NULL AND NEW.queued_at IS NULL THEN RAISE EXCEPTION 'message_refused:queued_at'; END IF;
  -- Les compteurs de conformité mesurent un envoi à ces dates : elles ne changent qu'à l'entrée
  -- dans « queued » et dans « pushed », où ce déclencheur les pose lui-même ; aucun rôle ne les
  -- réécrit autrement.
  IF NEW.queued_at IS DISTINCT FROM OLD.queued_at
     AND NOT (NEW.status = 'queued' AND OLD.status IS DISTINCT FROM 'queued') THEN
    RAISE EXCEPTION 'message_refused:queued_at';
  END IF;
  IF NEW.pushed_at IS DISTINCT FROM OLD.pushed_at
     AND NOT (NEW.status = 'pushed' AND OLD.status IS DISTINCT FROM 'pushed') THEN
    RAISE EXCEPTION 'message_refused:pushed_at';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((v_actor || ':' || OLD.status || '>' || NEW.status) = ANY (v_transitions)) THEN
      RAISE EXCEPTION 'transition_refused:%>%', OLD.status, NEW.status;
    END IF;
    IF OLD.status = 'draft' AND NEW.status = 'approved' THEN
      IF NOT EXISTS (SELECT 1 FROM prospection.prosp_message_approvals a
                     WHERE a.message_id = NEW.id AND a.body_sha256 = NEW.body_sha256
                       AND a.country_rule_id = NEW.country_rule_id) THEN
        RAISE EXCEPTION 'transition_refused:approval_missing';
      END IF;
      NEW.decided_at := now();
    ELSIF NEW.status = 'rejected' THEN
      NEW.decided_at := now();
    ELSIF NEW.status = 'queued' THEN
      PERFORM prospection.send_allowed(NEW, 'queue');
      NEW.queued_at := now();
    ELSIF NEW.status = 'pushed' THEN
      NEW.pushed_at := coalesce(OLD.pushed_at, now());
    END IF;
  ELSIF v_actor = 'robot' AND OLD.status IN ('sent', 'rejected', 'cancelled', 'failed')
        AND (to_jsonb(NEW) - v_closed_columns) IS DISTINCT FROM (to_jsonb(OLD) - v_closed_columns) THEN
    RAISE EXCEPTION 'message_refused:closed';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Approbation : du site seul, d'un brouillon dont le texte n'a pas changé ; l'empreinte du
-- destinataire vient du contact, jamais de l'appelant ; puis le contrôle n° 2.
CREATE FUNCTION prospection.approvals_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  m prospection.prosp_messages;
  v_fingerprint text;
BEGIN
  IF prospection.is_robot_role() THEN RAISE EXCEPTION 'approval_refused:robot'; END IF;
  SELECT * INTO m FROM prospection.prosp_messages WHERE id = NEW.message_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'approval_refused:message_missing'; END IF;
  IF m.status <> 'draft' THEN RAISE EXCEPTION 'approval_refused:not_draft'; END IF;
  IF NEW.body_sha256 IS DISTINCT FROM m.body_sha256 THEN RAISE EXCEPTION 'approval_text_changed'; END IF;
  IF NEW.country_rule_id IS DISTINCT FROM m.country_rule_id THEN RAISE EXCEPTION 'approval_refused:country_rule'; END IF;
  SELECT email_fingerprint INTO v_fingerprint FROM prospection.prosp_contacts WHERE id = m.contact_id;
  IF v_fingerprint IS NULL THEN RAISE EXCEPTION 'recipient_missing'; END IF;
  NEW.recipient_fingerprint := v_fingerprint;
  NEW.approved_at := now();
  PERFORM prospection.send_allowed(m, 'approval');
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Autres gardes -------------------------------------------------------------------------------

-- Un fait garde sa citation ; le robot ne confirme ni ne rejette jamais (il périme seulement).
-- Seule exception, dictée par les données comme pour les messages : le fait d'un contact
-- effacé voit sa valeur et sa citation remplacées par le marqueur (erase_contact).
CREATE FUNCTION prospection.evidence_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_robot boolean := prospection.is_robot_role();
  v_marker constant text := '[contenu effacé]';
  v_contact_status text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF v_robot AND (NEW.status <> 'extracted' OR NEW.extractor <> 'robot') THEN
      RAISE EXCEPTION 'evidence_refused:robot_insert';
    END IF;
    IF NOT v_robot AND NEW.extractor <> 'admin' THEN RAISE EXCEPTION 'evidence_refused:extractor'; END IF;
    -- Verrou partagé du contact : un fait inséré pendant erase_contact attend sa fin, puis voit
    -- l'effacement (sans verrou, il serait validé après, identité en clair).
    IF NEW.contact_id IS NOT NULL THEN
      SELECT status INTO v_contact_status FROM prospection.prosp_contacts WHERE id = NEW.contact_id FOR SHARE;
      IF v_contact_status = 'erased' THEN RAISE EXCEPTION 'evidence_refused:contact_erased'; END IF;
    END IF;
    IF NEW.status = 'confirmed' THEN NEW.confirmed_at := now(); END IF;
    RETURN NEW;
  END IF;
  IF (NEW.value <> OLD.value OR NEW.excerpt <> OLD.excerpt)
     AND NOT (NEW.value = v_marker AND NEW.excerpt = v_marker AND OLD.contact_id IS NOT NULL
              AND (SELECT status FROM prospection.prosp_contacts WHERE id = OLD.contact_id) = 'erased') THEN
    RAISE EXCEPTION 'evidence_refused:immutable';
  END IF;
  IF NEW.reference <> OLD.reference OR NEW.establishment_id <> OLD.establishment_id OR NEW.field <> OLD.field
     OR NEW.excerpt_start IS DISTINCT FROM OLD.excerpt_start
     OR NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.extractor <> OLD.extractor
     OR NEW.contact_id IS DISTINCT FROM OLD.contact_id THEN
    RAISE EXCEPTION 'evidence_refused:immutable';
  END IF;
  IF v_robot AND NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'outdated' THEN
    RAISE EXCEPTION 'evidence_refused:robot_status';
  END IF;
  IF NEW.status = 'confirmed' AND OLD.status <> 'confirmed' THEN NEW.confirmed_at := now(); END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Une exclusion ne change plus, sauf la trace de sa transmission au séquenceur. Son
-- inscription prend le verrou de son empreinte, comme le contrôle n° 1 (contacts_guard).
CREATE FUNCTION prospection.suppressions_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_mutable constant text[] := ARRAY['sequencer_required', 'forwarded_at'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtext('prospection.fingerprint:' || NEW.fingerprint));
    NEW.created_at := now();
  ELSIF (to_jsonb(NEW) - v_mutable) IS DISTINCT FROM (to_jsonb(OLD) - v_mutable) THEN
    RAISE EXCEPTION 'suppression_refused:immutable';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Une ligne scellée arrive « pending » ; ce qui la décrit ne change plus. Une ligne en
-- attente est une opposition non traitée (design § 7.5.2) : elle ne devient « registered »
-- ou « forwarded » qu'avec son exclusion inscrite (suppression_id, qui ne change plus
-- ensuite), et elle ne se supprime qu'ensuite (« registered » sans rien à transmettre, ou
-- « forwarded »), pour tout rôle.
CREATE FUNCTION prospection.inbox_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'pending' OR OLD.suppression_id IS NULL THEN RAISE EXCEPTION 'inbox_refused:not_recorded'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.suppression_id IS NOT NULL OR NEW.claimed_at IS NOT NULL
       OR NEW.processed_at IS NOT NULL OR NEW.forwarded_at IS NOT NULL OR NEW.forward_attempts <> 0 THEN
      RAISE EXCEPTION 'inbox_refused:not_pending';
    END IF;
    NEW.created_at := now();
  ELSIF NEW.sealed_address <> OLD.sealed_address OR NEW.scope <> OLD.scope OR NEW.reason <> OLD.reason
        OR NEW.origin <> OLD.origin OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
        OR NEW.requested_by <> OLD.requested_by OR NEW.created_at <> OLD.created_at
        OR (OLD.suppression_id IS NOT NULL AND NEW.suppression_id IS DISTINCT FROM OLD.suppression_id) THEN
    RAISE EXCEPTION 'inbox_refused:immutable';
  ELSIF NEW.status <> 'pending' AND NEW.suppression_id IS NULL THEN
    RAISE EXCEPTION 'inbox_refused:not_recorded';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- L'adresse scellée d'une demande de droits ne change que vers NULL, avec processed_at.
CREATE FUNCTION prospection.rights_lookups_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.processed_at IS NOT NULL OR NEW.result IS NOT NULL THEN RAISE EXCEPTION 'rights_lookup_refused:not_pending'; END IF;
    NEW.created_at := now();
  ELSE
    IF NEW.reference <> OLD.reference OR NEW.requested_by <> OLD.requested_by OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'rights_lookup_refused:immutable';
    END IF;
    IF NEW.sealed_address IS DISTINCT FROM OLD.sealed_address
       AND (NEW.sealed_address IS NOT NULL OR NEW.processed_at IS NULL) THEN
      RAISE EXCEPTION 'rights_lookup_refused:sealed_address';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Acquitter un écart : jamais le robot ; la clé doit figurer parmi les écarts du rapprochement cité.
CREATE FUNCTION prospection.reconciliation_acks_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF prospection.is_robot_role() THEN RAISE EXCEPTION 'ack_refused:robot'; END IF;
  IF NOT EXISTS (SELECT 1 FROM prospection.prosp_reconciliation_runs r
                 CROSS JOIN LATERAL jsonb_array_elements(r.gaps) AS g(gap)
                 WHERE r.id = NEW.run_id AND g.gap->>'gap_key' = NEW.gap_key
                   AND g.gap->>'kind' = NEW.gap_kind AND g.gap->>'entity_ref' = NEW.entity_ref) THEN
    RAISE EXCEPTION 'ack_refused:gap_not_in_run';
  END IF;
  NEW.acknowledged_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Un rapprochement fixe la fraîcheur exigée par send_allowed : il ne commence jamais dans le
-- futur (5 minutes d'écart d'horloge admises), sa date de début ne change pas, et une fois
-- terminé son issue, sa fin, ses comptes et ses écarts ne changent plus.
CREATE FUNCTION prospection.reconciliation_runs_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.started_at > now() + interval '5 minutes' THEN RAISE EXCEPTION 'reconciliation_refused:started_at'; END IF;
  ELSE
    IF NEW.id <> OLD.id OR NEW.reference <> OLD.reference OR NEW.trigger <> OLD.trigger
       OR NEW.started_at <> OLD.started_at THEN
      RAISE EXCEPTION 'reconciliation_refused:immutable';
    END IF;
    IF OLD.outcome <> 'running' AND (NEW.outcome <> OLD.outcome OR NEW.finished_at IS DISTINCT FROM OLD.finished_at
                                     OR NEW.counts <> OLD.counts OR NEW.gaps <> OLD.gaps) THEN
      RAISE EXCEPTION 'reconciliation_refused:finished';
    END IF;
  END IF;
  IF NEW.finished_at IS NOT NULL
     AND (NEW.finished_at > now() + interval '5 minutes' OR NEW.finished_at < NEW.started_at) THEN
    RAISE EXCEPTION 'reconciliation_refused:finished_at';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Une réservation IA ne se solde qu'une fois, et son montant réservé ne change pas. Soldée
-- (completed, failed, released, expired), la ligne ne change plus : son coût compte dans
-- les plafonds (reserve_ai_spend), le baisser libérerait du budget. « released » (compté à
-- 0) n'est que pour un appel jamais parti : ni coût, ni génération, ni fournisseur, ni jetons.
CREATE FUNCTION prospection.ai_calls_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.reference <> OLD.reference OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id
     OR NEW.purpose <> OLD.purpose OR NEW.model <> OLD.model OR NEW.reserved_cents <> OLD.reserved_cents
     OR NEW.reserved_at <> OLD.reserved_at OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'ai_call_refused:immutable';
  END IF;
  IF OLD.status <> 'reserved' AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
    RAISE EXCEPTION 'ai_call_refused:settled';
  END IF;
  -- Rendue, la réservation n'a payé aucun appel : rien de ce qu'un appel rapporte (I8).
  IF NEW.status = 'released' AND (NEW.cost_cents IS NOT NULL OR NEW.generation_id IS NOT NULL
     OR NEW.served_provider IS NOT NULL OR NEW.input_tokens IS NOT NULL OR NEW.output_tokens IS NOT NULL
     OR NEW.model_served IS NOT NULL OR NEW.region_verified IS NOT NULL OR NEW.cost_source IS NOT NULL
     OR NEW.cost_micro_usd IS NOT NULL) THEN
    RAISE EXCEPTION 'ai_call_refused:released_after_call';
  END IF;
  -- La source d'un coût (AI_COST_SOURCES) ne va pas sans le coût.
  IF NEW.cost_source IS NOT NULL AND NEW.cost_cents IS NULL THEN
    RAISE EXCEPTION 'ai_call_refused:cost_source';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Pages lues -----------------------------------------------------------------------------------

-- Le journal de lecture (EX-M3-02, EX-M3-03, ENF-26) : au plus max_pages_per_establishment
-- pages demandées par établissement sur 24 heures (une page « not_read » n'a coûté aucune
-- requête au site), comptées par leur date d'écriture (created_at, toujours now() : une date
-- de lecture ancienne n'y échappe pas) sous le verrou de l'établissement, en READ COMMITTED
-- (le niveau est un réglage de session) ; aucune date dans le futur ne repousse l'échéance du
-- texte (90 jours au plus après la lecture, CHECK) ; un texte écrit sans issue prend l'issue
-- « stored » (et ses CHECK) ; le texte ne s'écrit qu'à la lecture, une mise à jour ne peut que
-- l'effacer ; ce que dit le journal d'une page (date, empreinte, décision, issue) ne change
-- plus, son adresse seule peut se réduire (erase_contact) ; une ligne du journal ne s'efface
-- pas (ni le budget ni le journal ne se contournent par une suppression).
CREATE FUNCTION prospection.documents_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_budget smallint;
  v_read integer;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'document_refused:journal_kept'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.fetched_at > now() + interval '5 minutes' THEN RAISE EXCEPTION 'document_refused:fetched_at_future'; END IF;
    NEW.created_at := now();
    IF NEW.outcome IS NULL AND NEW.text IS NOT NULL THEN NEW.outcome := 'stored'; END IF;
    IF NEW.outcome IS DISTINCT FROM 'not_read' THEN
      IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'document_refused:isolation';
      END IF;
      PERFORM 1 FROM prospection.prosp_establishments WHERE id = NEW.establishment_id FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'document_refused:establishment_missing'; END IF;
      SELECT max_pages_per_establishment INTO v_budget FROM prospection.prosp_settings WHERE id = 1;
      IF NOT FOUND THEN RAISE EXCEPTION 'document_refused:settings_unreadable'; END IF;
      SELECT count(*) INTO v_read FROM prospection.prosp_documents
      WHERE establishment_id = NEW.establishment_id AND outcome IS DISTINCT FROM 'not_read'
        AND created_at > now() - interval '24 hours';
      IF v_read >= v_budget THEN RAISE EXCEPTION 'document_refused:page_budget'; END IF;
    END IF;
  ELSE
    IF NEW.id <> OLD.id OR NEW.establishment_id <> OLD.establishment_id OR NEW.domain <> OLD.domain
       OR NEW.http_status IS DISTINCT FROM OLD.http_status OR NEW.content_type IS DISTINCT FROM OLD.content_type
       OR NEW.content_sha256 IS DISTINCT FROM OLD.content_sha256 OR NEW.access_decision <> OLD.access_decision
       OR NEW.outcome IS DISTINCT FROM OLD.outcome OR NEW.text_stored <> OLD.text_stored
       OR NEW.fetched_at <> OLD.fetched_at OR NEW.text_purge_at <> OLD.text_purge_at
       OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'document_refused:immutable';
    END IF;
    IF NEW.text IS NOT NULL AND NEW.text IS DISTINCT FROM OLD.text THEN
      RAISE EXCEPTION 'document_refused:text_after_reading';
    END IF;
    IF OLD.text IS NOT NULL AND NEW.text IS NULL THEN NEW.text_purged_at := coalesce(NEW.text_purged_at, now()); END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Effacement d'un contact ---------------------------------------------------------------------

-- Seule façon d'effacer une identité, exécutable par le rôle du robot seul. Garde l'empreinte
-- (la liste d'exclusion), les dates d'événements, les empreintes des approbations et les
-- références ; l'adresse de la page source disparaît avec l'identité ; le texte des messages,
-- la valeur et la citation des faits du contact deviennent le marqueur (les faits sont
-- périmés) ; les pages d'où viennent ces faits, et celle de sa source, perdent leur texte et
-- leur adresse se réduit au schéma et à l'hôte (une page d'équipe partagée perd aussi son
-- chemin ; chaque autre contact garde l'adresse de sa propre source). Le verrou du contact
-- fait attendre un fait ou un brouillon concurrent, qui voit ensuite l'effacement ; en READ
-- COMMITTED seulement, pour que chaque mise à jour voie ce qui a été validé pendant
-- l'attente (erase_refused:isolation). Renvoie false si déjà effacé.
CREATE FUNCTION prospection.erase_contact(p_contact_id integer, p_reason text, p_actor text,
                                          p_suppression_reason text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  c prospection.prosp_contacts;
  v_cancelled integer;
  v_marked integer;
  v_evidence integer;
  v_documents integer;
  v_live integer;
  v_origin constant text := '^(https?)://(?:[^/?#@]*@)?([A-Za-z0-9.-]+)(?:[:/?#]|$)';
BEGIN
  IF NOT prospection.is_robot_role() THEN RAISE EXCEPTION 'erase_refused:robot_only'; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'erase_refused:isolation'; END IF;
  IF p_reason IS NULL OR NOT (p_reason = ANY (ARRAY['day28', 'opposition', 'erasure', 'rights_request', 'unsubscribe',
      'complaint', 'retention', 'manual'])) THEN
    RAISE EXCEPTION 'erase_refused:reason';
  END IF;
  IF p_actor IS NULL OR p_actor !~ '^(robot|system):[a-z0-9_:.-]{1,60}$' THEN RAISE EXCEPTION 'erase_refused:actor'; END IF;
  SELECT * INTO c FROM prospection.prosp_contacts WHERE id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'erase_refused:contact_missing'; END IF;
  IF c.status = 'erased' THEN RETURN false; END IF;
  -- Jour 28 : la base revérifie elle-même (personne, non informée, échéance passée, rien d'envoyé en cours).
  IF p_reason = 'day28' THEN
    IF c.kind <> 'person' THEN RAISE EXCEPTION 'erase_refused:day28_not_person'; END IF;
    IF c.info_notice_sent_at IS NOT NULL THEN RAISE EXCEPTION 'erase_refused:day28_informed'; END IF;
    IF c.info_deadline_at IS NULL OR c.info_deadline_at > now() THEN RAISE EXCEPTION 'erase_refused:day28_not_due'; END IF;
    IF EXISTS (SELECT 1 FROM prospection.prosp_messages WHERE contact_id = c.id AND status IN ('queued', 'pushed')) THEN
      RAISE EXCEPTION 'erase_refused:day28_message_pushed';
    END IF;
  END IF;
  IF p_suppression_reason IS NOT NULL AND c.email_fingerprint IS NOT NULL THEN
    INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, reason, origin, source_ref)
    VALUES (prospection.new_reference('OPP-'), 'email', c.email_fingerprint, p_suppression_reason, 'robot', c.reference)
    ON CONFLICT (scope, fingerprint) DO NOTHING;
  END IF;
  UPDATE prospection.prosp_documents d
  SET text = NULL, text_purged_at = coalesce(d.text_purged_at, now()),
      url = coalesce((SELECT lower(o[1] || '://' || o[2]) || '/' FROM regexp_match(d.url, v_origin, 'i') AS o),
                     'https://' || d.domain || '/'),
      final_url = CASE WHEN d.final_url IS NOT NULL THEN
        coalesce((SELECT lower(o[1] || '://' || o[2]) || '/' FROM regexp_match(d.final_url, v_origin, 'i') AS o),
                 'https://' || d.domain || '/') END
  WHERE d.id IN (SELECT e.document_id FROM prospection.prosp_evidence e WHERE e.contact_id = c.id)
     OR (d.establishment_id = c.establishment_id AND c.source_url IS NOT NULL
         AND (d.url = c.source_url OR d.final_url = c.source_url));
  GET DIAGNOSTICS v_documents = ROW_COUNT;
  UPDATE prospection.prosp_contacts
  SET first_name = NULL, last_name = NULL, job_title = NULL, email = NULL, email_fingerprint = NULL,
      domain_fingerprint = NULL, source_url = NULL, status = 'erased', erased_at = now()
  WHERE id = c.id;
  UPDATE prospection.prosp_messages SET status = 'cancelled'
  WHERE contact_id = c.id AND status IN ('draft', 'approved');
  GET DIAGNOSTICS v_cancelled = ROW_COUNT;
  UPDATE prospection.prosp_messages SET subject = '[contenu effacé]', body = '[contenu effacé]'
  WHERE contact_id = c.id AND content_erased_at IS NULL;
  GET DIAGNOSTICS v_marked = ROW_COUNT;
  UPDATE prospection.prosp_evidence SET value = '[contenu effacé]', excerpt = '[contenu effacé]', status = 'outdated'
  WHERE contact_id = c.id AND (value <> '[contenu effacé]' OR excerpt <> '[contenu effacé]' OR status <> 'outdated');
  GET DIAGNOSTICS v_evidence = ROW_COUNT;
  SELECT count(*) INTO v_live FROM prospection.prosp_messages WHERE contact_id = c.id AND status IN ('queued', 'pushed');
  IF v_live > 0 THEN
    PERFORM prospection.raise_alert('pushed_message_contact_erased', 'pushed_message_contact_erased:' || c.reference,
      c.reference, jsonb_build_object('count', v_live));
  END IF;
  INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, entity_type, entity_ref, metadata)
  VALUES (split_part(p_actor, ':', 1), p_actor, 'contact_erased', 'contact', c.reference,
    jsonb_build_object('reason', p_reason, 'messages_cancelled', v_cancelled, 'messages_marked', v_marked,
      'evidence_marked', v_evidence, 'documents_purged', v_documents, 'suppression', p_suppression_reason IS NOT NULL));
  RETURN true;
END $$;
--> statement-breakpoint

-- Dépenses IA ---------------------------------------------------------------------------------

-- Réserve p_cents avant un appel IA, sous le verrou de la ligne des réglages : refus
-- (spend_100) au-delà du plafond du mois ou du jour (Europe/Paris), (spend_80) au-delà de leur
-- seuil souple, où seules réponses et oppositions passent, et (spend_establishment) au-delà du
-- plafond d'un établissement sur toute sa vie ou de son seuil souple. Arrêt général ou
-- réglages illisibles : refus. Renvoie la référence AIC-, ou le code du refus.
-- En READ COMMITTED seulement (spend_refused:isolation) : plus haut, la somme lirait
-- l'instantané pris avant le verrou, sans les réservations validées pendant l'attente.
CREATE FUNCTION prospection.reserve_ai_spend(p_establishment_id integer, p_purpose text, p_model text, p_cents integer)
RETURNS TABLE (reference text, refusal text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s prospection.prosp_settings;
  v_now timestamptz := now();
  v_today date := (now() AT TIME ZONE 'Europe/Paris')::date;
  v_month date := date_trunc('month', now() AT TIME ZONE 'Europe/Paris')::date;
  v_used_month bigint;
  v_used_day bigint;
  v_used_establishment bigint := 0;
  v_reference text;
BEGIN
  IF p_cents IS NULL OR p_cents < 1 OR p_cents > 500 THEN RAISE EXCEPTION 'spend_refused:amount'; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'spend_refused:isolation'; END IF;
  SELECT * INTO s FROM prospection.prosp_settings WHERE id = 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::text, 'settings_unreadable'::text; RETURN; END IF;
  IF s.general_stop THEN RETURN QUERY SELECT NULL::text, 'general_stop'::text; RETURN; END IF;
  -- Réservé ou expiré : le montant réservé ; soldé : le coût réel (sinon le montant réservé) ; libéré : rien.
  SELECT
    coalesce(sum(spent) FILTER (WHERE (a.reserved_at AT TIME ZONE 'Europe/Paris')::date >= v_month), 0),
    coalesce(sum(spent) FILTER (WHERE (a.reserved_at AT TIME ZONE 'Europe/Paris')::date = v_today), 0)
  INTO v_used_month, v_used_day
  FROM (SELECT ai.reserved_at, CASE ai.status WHEN 'released' THEN 0
          WHEN 'completed' THEN coalesce(ai.cost_cents, ai.reserved_cents)
          WHEN 'failed' THEN coalesce(ai.cost_cents, ai.reserved_cents)
          ELSE ai.reserved_cents END AS spent
        FROM prospection.prosp_ai_calls ai
        WHERE ai.reserved_at >= (v_month::timestamp AT TIME ZONE 'Europe/Paris')) a;
  IF p_establishment_id IS NOT NULL THEN
    SELECT coalesce(sum(CASE ai.status WHEN 'released' THEN 0
          WHEN 'completed' THEN coalesce(ai.cost_cents, ai.reserved_cents)
          WHEN 'failed' THEN coalesce(ai.cost_cents, ai.reserved_cents)
          ELSE ai.reserved_cents END), 0)
    INTO v_used_establishment
    FROM prospection.prosp_ai_calls ai WHERE ai.establishment_id = p_establishment_id;
  END IF;
  IF v_used_month + p_cents > s.monthly_cap_cents OR v_used_day + p_cents > s.daily_cap_cents THEN
    RETURN QUERY SELECT NULL::text, 'spend_100'::text; RETURN;
  END IF;
  IF (v_used_month + p_cents) * 100 > s.monthly_cap_cents::bigint * s.soft_cap_percent
     OR (v_used_day + p_cents) * 100 > s.daily_cap_cents::bigint * s.soft_cap_percent THEN
    RETURN QUERY SELECT NULL::text, 'spend_80'::text; RETURN;
  END IF;
  -- Le plafond d'un établissement (sur toute sa vie) et son seuil souple ne refusent que cet établissement (I8).
  IF p_establishment_id IS NOT NULL
     AND (v_used_establishment + p_cents > s.establishment_cap_cents
          OR (v_used_establishment + p_cents) * 100 > s.establishment_cap_cents::bigint * s.soft_cap_percent) THEN
    RETURN QUERY SELECT NULL::text, 'spend_establishment'::text; RETURN;
  END IF;
  v_reference := prospection.new_reference('AIC-');
  INSERT INTO prospection.prosp_ai_calls (reference, establishment_id, purpose, model, reserved_cents, status, reserved_at, expires_at)
  VALUES (v_reference, p_establishment_id, p_purpose, p_model, p_cents, 'reserved', v_now, v_now + interval '15 minutes');
  RETURN QUERY SELECT v_reference, NULL::text;
END $$;
--> statement-breakpoint

-- Déclencheurs --------------------------------------------------------------------------------

CREATE TRIGGER prosp_settings_guard BEFORE UPDATE ON prospection.prosp_settings
  FOR EACH ROW EXECUTE FUNCTION prospection.settings_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_settings_touch_updated_at BEFORE UPDATE ON prospection.prosp_settings
  FOR EACH ROW EXECUTE FUNCTION prospection.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER prosp_settings_refuse_delete BEFORE DELETE ON prospection.prosp_settings
  FOR EACH ROW EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_settings_refuse_truncate BEFORE TRUNCATE ON prospection.prosp_settings
  FOR EACH STATEMENT EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_status_touch_updated_at BEFORE UPDATE ON prospection.prosp_status
  FOR EACH ROW EXECUTE FUNCTION prospection.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER prosp_country_rules_guard BEFORE INSERT ON prospection.prosp_country_rules
  FOR EACH ROW EXECUTE FUNCTION prospection.country_rules_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_country_rules_refuse_change BEFORE UPDATE OR DELETE ON prospection.prosp_country_rules
  FOR EACH ROW EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_country_rules_refuse_truncate BEFORE TRUNCATE ON prospection.prosp_country_rules
  FOR EACH STATEMENT EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_sources_touch_updated_at BEFORE UPDATE ON prospection.prosp_sources
  FOR EACH ROW EXECUTE FUNCTION prospection.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER prosp_establishments_touch_updated_at BEFORE UPDATE ON prospection.prosp_establishments
  FOR EACH ROW EXECUTE FUNCTION prospection.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER prosp_contacts_guard BEFORE INSERT OR UPDATE ON prospection.prosp_contacts
  FOR EACH ROW EXECUTE FUNCTION prospection.contacts_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_contacts_touch_updated_at BEFORE UPDATE ON prospection.prosp_contacts
  FOR EACH ROW EXECUTE FUNCTION prospection.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER prosp_ai_calls_guard BEFORE UPDATE ON prospection.prosp_ai_calls
  FOR EACH ROW EXECUTE FUNCTION prospection.ai_calls_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_documents_guard BEFORE INSERT OR UPDATE OR DELETE ON prospection.prosp_documents
  FOR EACH ROW EXECUTE FUNCTION prospection.documents_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_evidence_guard BEFORE INSERT OR UPDATE ON prospection.prosp_evidence
  FOR EACH ROW EXECUTE FUNCTION prospection.evidence_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_evidence_touch_updated_at BEFORE UPDATE ON prospection.prosp_evidence
  FOR EACH ROW EXECUTE FUNCTION prospection.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER prosp_messages_guard BEFORE INSERT OR UPDATE ON prospection.prosp_messages
  FOR EACH ROW EXECUTE FUNCTION prospection.messages_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_messages_touch_updated_at BEFORE UPDATE ON prospection.prosp_messages
  FOR EACH ROW EXECUTE FUNCTION prospection.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER prosp_message_approvals_guard BEFORE INSERT ON prospection.prosp_message_approvals
  FOR EACH ROW EXECUTE FUNCTION prospection.approvals_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_message_approvals_refuse_change BEFORE UPDATE OR DELETE ON prospection.prosp_message_approvals
  FOR EACH ROW EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_message_approvals_refuse_truncate BEFORE TRUNCATE ON prospection.prosp_message_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_message_events_refuse_change BEFORE UPDATE OR DELETE ON prospection.prosp_message_events
  FOR EACH ROW EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_message_events_refuse_truncate BEFORE TRUNCATE ON prospection.prosp_message_events
  FOR EACH STATEMENT EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_suppressions_guard BEFORE INSERT OR UPDATE ON prospection.prosp_suppressions
  FOR EACH ROW EXECUTE FUNCTION prospection.suppressions_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_suppressions_refuse_delete BEFORE DELETE ON prospection.prosp_suppressions
  FOR EACH ROW EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_suppressions_refuse_truncate BEFORE TRUNCATE ON prospection.prosp_suppressions
  FOR EACH STATEMENT EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_suppression_inbox_guard BEFORE INSERT OR UPDATE OR DELETE ON prospection.prosp_suppression_inbox
  FOR EACH ROW EXECUTE FUNCTION prospection.inbox_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_suppression_inbox_refuse_truncate BEFORE TRUNCATE ON prospection.prosp_suppression_inbox
  FOR EACH STATEMENT EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_rights_lookups_guard BEFORE INSERT OR UPDATE ON prospection.prosp_rights_lookups
  FOR EACH ROW EXECUTE FUNCTION prospection.rights_lookups_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_jobs_touch_updated_at BEFORE UPDATE ON prospection.prosp_jobs
  FOR EACH ROW EXECUTE FUNCTION prospection.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER prosp_reconciliation_runs_guard BEFORE INSERT OR UPDATE ON prospection.prosp_reconciliation_runs
  FOR EACH ROW EXECUTE FUNCTION prospection.reconciliation_runs_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_reconciliation_acks_guard BEFORE INSERT ON prospection.prosp_reconciliation_acks
  FOR EACH ROW EXECUTE FUNCTION prospection.reconciliation_acks_guard();
--> statement-breakpoint
CREATE TRIGGER prosp_reconciliation_acks_refuse_change BEFORE UPDATE OR DELETE ON prospection.prosp_reconciliation_acks
  FOR EACH ROW EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_reconciliation_acks_refuse_truncate BEFORE TRUNCATE ON prospection.prosp_reconciliation_acks
  FOR EACH STATEMENT EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_audit_logs_chain BEFORE INSERT ON prospection.prosp_audit_logs
  FOR EACH ROW EXECUTE FUNCTION prospection.audit_chain();
--> statement-breakpoint
CREATE TRIGGER prosp_audit_logs_refuse_change BEFORE UPDATE OR DELETE ON prospection.prosp_audit_logs
  FOR EACH ROW EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint
CREATE TRIGGER prosp_audit_logs_refuse_truncate BEFORE TRUNCATE ON prospection.prosp_audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION prospection.refuse_change();
--> statement-breakpoint

-- Droits (server/robot/testing/rightsMatrix.ts ; aucun droit hors du schéma) ------------------

REVOKE ALL ON SCHEMA prospection FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA prospection TO prosp_worker, prosp_site;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA prospection FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL SEQUENCES IN SCHEMA prospection FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA prospection FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_settings TO prosp_worker, prosp_site;
--> statement-breakpoint
GRANT UPDATE (sequencer_cursor, sequencer_polled_at, sequencer_paused_at, pepper_check)
  ON prospection.prosp_settings TO prosp_worker;
--> statement-breakpoint
GRANT UPDATE (monthly_cap_cents, daily_cap_cents, establishment_cap_cents, soft_cap_percent, info_deadline_days,
  day28_writes_suppression, max_pages_per_establishment, daily_push_cap, sequencer_send_window, silence_margin_minutes,
  extraction_min_fill_percent, authorized_references, sender_signature, rights_contact_email, sequencer_campaigns,
  reconciliation_requested_at, reconciliation_requested_by) ON prospection.prosp_settings TO prosp_site;
--> statement-breakpoint
GRANT SELECT, UPDATE ON prospection.prosp_status TO prosp_worker;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_status TO prosp_site;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_country_rules, prospection.v_current_country_rules TO prosp_worker, prosp_site;
--> statement-breakpoint
GRANT INSERT ON prospection.prosp_country_rules TO prosp_site;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_sources TO prosp_worker, prosp_site;
--> statement-breakpoint
GRANT INSERT, UPDATE (terms_ok, terms_reviewed_by, terms_reviewed_at, public_label, license_terms)
  ON prospection.prosp_sources TO prosp_site;
--> statement-breakpoint
GRANT SELECT, UPDATE (status, csv_text, row_count, accepted_count, refused_count, refusal_summary, processed_at)
  ON prospection.prosp_import_files TO prosp_worker;
--> statement-breakpoint
GRANT SELECT, INSERT ON prospection.prosp_import_files TO prosp_site;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (pipeline_state, site_access, failure_count, website_url)
  ON prospection.prosp_establishments TO prosp_worker;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_establishments TO prosp_site;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (status, email_status, info_notice_sent_at, last_inbound_at)
  ON prospection.prosp_contacts TO prosp_worker;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_contacts TO prosp_site;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (text, text_purged_at), DELETE ON prospection.prosp_documents TO prosp_worker;
--> statement-breakpoint
GRANT SELECT (id, establishment_id, url, final_url, domain, http_status, content_type, content_sha256, access_decision,
  outcome, text_stored, fetched_at, text_purge_at, text_purged_at, created_at) ON prospection.prosp_documents TO prosp_site;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_ai_calls TO prosp_worker, prosp_site;
--> statement-breakpoint
GRANT UPDATE (cost_cents, status, generation_id, served_provider, model_served, region_verified, prompt_version,
    input_tokens, output_tokens, cost_source, cost_micro_usd, error_code, completed_at)
  ON prospection.prosp_ai_calls TO prosp_worker;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (status) ON prospection.prosp_evidence TO prosp_worker;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (status, confirmed_by, confirmed_at) ON prospection.prosp_evidence TO prosp_site;
--> statement-breakpoint
GRANT SELECT, UPDATE (status, push_attempts, batch_ref, sending_mailbox, sequencer_lead_ref, pushed_sha256,
  expected_send_by, queued_at, pushed_at, sent_at, replied_at, bounced_at, unsubscribed_at, followups_seen, failure_code)
  ON prospection.prosp_messages TO prosp_worker;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (subject, body, status, rejection_reason, corrected_by_validator, opened_for_review_at,
  decided_at, evidence_ids, country_rule_id, legal_footer_version) ON prospection.prosp_messages TO prosp_site;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_message_approvals TO prosp_worker;
--> statement-breakpoint
GRANT SELECT, INSERT ON prospection.prosp_message_approvals TO prosp_site;
--> statement-breakpoint
GRANT SELECT, INSERT ON prospection.prosp_message_events TO prosp_worker;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_message_events TO prosp_site;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (sequencer_required, forwarded_at) ON prospection.prosp_suppressions TO prosp_worker;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_suppressions TO prosp_site;
--> statement-breakpoint
GRANT SELECT, UPDATE (status, suppression_id, claimed_at, processed_at, forwarded_at, forward_attempts, next_forward_at,
  last_forward_error), DELETE ON prospection.prosp_suppression_inbox TO prosp_worker;
--> statement-breakpoint
GRANT INSERT, SELECT (id, scope, reason, origin, source_ref, requested_by, status, suppression_id, claimed_at,
  processed_at, forwarded_at, forward_attempts, next_forward_at, last_forward_error, created_at)
  ON prospection.prosp_suppression_inbox TO prosp_site;
--> statement-breakpoint
GRANT SELECT, UPDATE (sealed_address, processed_at, result), DELETE ON prospection.prosp_rights_lookups TO prosp_worker;
--> statement-breakpoint
GRANT INSERT (reference, sealed_address, requested_by), SELECT (id, reference, requested_by, created_at, processed_at,
  result) ON prospection.prosp_rights_lookups TO prosp_site;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON prospection.prosp_jobs TO prosp_worker;
--> statement-breakpoint
GRANT SELECT, UPDATE (status, attempts, scheduled_for) ON prospection.prosp_jobs TO prosp_site;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (occurrences, last_seen_at, urgent_sent_at) ON prospection.prosp_alerts TO prosp_worker;
--> statement-breakpoint
GRANT SELECT, UPDATE (resolved_at, resolved_by) ON prospection.prosp_alerts TO prosp_site;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON prospection.prosp_reconciliation_runs TO prosp_worker;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_reconciliation_runs TO prosp_site;
--> statement-breakpoint
GRANT SELECT ON prospection.prosp_reconciliation_acks TO prosp_worker;
--> statement-breakpoint
GRANT SELECT, INSERT ON prospection.prosp_reconciliation_acks TO prosp_site;
--> statement-breakpoint
GRANT SELECT, INSERT (actor_kind, actor_ref, action, entity_type, entity_ref, rule_version, metadata)
  ON prospection.prosp_audit_logs TO prosp_worker, prosp_site;
--> statement-breakpoint
-- Les numéros des lignes que chaque rôle insère.
GRANT USAGE ON SEQUENCE prospection.prosp_establishments_id_seq, prospection.prosp_contacts_id_seq,
  prospection.prosp_documents_id_seq, prospection.prosp_evidence_id_seq, prospection.prosp_message_events_id_seq,
  prospection.prosp_suppressions_id_seq, prospection.prosp_jobs_id_seq, prospection.prosp_alerts_id_seq,
  prospection.prosp_reconciliation_runs_id_seq, prospection.prosp_audit_logs_id_seq TO prosp_worker;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE prospection.prosp_country_rules_id_seq, prospection.prosp_sources_id_seq,
  prospection.prosp_import_files_id_seq, prospection.prosp_evidence_id_seq, prospection.prosp_messages_id_seq,
  prospection.prosp_message_approvals_id_seq, prospection.prosp_suppression_inbox_id_seq,
  prospection.prosp_rights_lookups_id_seq, prospection.prosp_reconciliation_acks_id_seq,
  prospection.prosp_audit_logs_id_seq TO prosp_site;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION prospection.trigger_stop(text, text, text), prospection.verify_audit_chain(),
  prospection.new_reference(text), prospection.is_robot_role(), prospection.actor_class() TO prosp_worker, prosp_site;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION prospection.reserve_ai_spend(integer, text, text, integer),
  prospection.erase_contact(integer, text, text, text) TO prosp_worker;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION prospection.lift_stop(text, text), prospection.close_country(text, text, text) TO prosp_site;
--> statement-breakpoint

-- Lignes initiales : arrêt général, plafonds à 0 (OD-16), état précalculé, tête de chaîne ------

INSERT INTO prospection.prosp_settings (id, general_stop, stop_reason, stopped_by, schema_version)
VALUES (1, true, 'Installation : arrêt initial, à lever par le propriétaire', 'system:migration', 1);
--> statement-breakpoint
INSERT INTO prospection.prosp_status (id) VALUES (1);
--> statement-breakpoint
INSERT INTO prospection.prosp_audit_chain_head (id, last_seq, last_hash) VALUES (1, 0, NULL);
