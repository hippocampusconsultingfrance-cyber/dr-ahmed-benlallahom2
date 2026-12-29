# Procédure : traiter une demande RGPD

Pour le responsable du site (administration, onglet **RGPD**). Elle couvre les
demandes d’un patient, d’un contact, d’une personne ayant posé une question
santé, d’un candidat ou d’un employeur, reçues par le formulaire `/gdpr` ou par
email. Ce qui touche la prospection (onglet **Prospection**) est au § 6.

## 1. Délai

- Réponse due **un mois après la réception** (RGPD, art. 12.3), au plus tard à
  la fin du jour d’échéance : le même jour du mois suivant, ou son dernier jour
  s’il est plus court (règlement 1182/71). L’onglet RGPD affiche l’échéance de
  chaque demande ouverte, comptée en jours de Paris quel que soit le fuseau du
  navigateur, en rouge une fois ce jour terminé.
- Le délai peut être prolongé de deux mois pour une demande complexe ou en cas
  de demandes nombreuses, à condition d’en informer la personne, avec les
  raisons, **avant la fin du premier mois**.
- Une demande reçue par email peut être saisie dans le formulaire `/gdpr` (à
  l’adresse de la personne) pour apparaître dans l’onglet ; l’échéance
  affichée part alors de la saisie : noter dans la note la date de réception
  de l’email et compter le délai depuis celle-ci.

## 2. Étapes dans l’administration

1. Onglet **RGPD** : ouvrir la demande, cliquer **En cours**.
2. En cas de doute raisonnable sur l’identité, la vérifier (réponse depuis la
   même adresse email, ou justificatif limité au nécessaire, non conservé).
3. Cliquer **Ses données** (ou saisir l’adresse dans « Rechercher une personne
   par email ») : la recherche ignore la casse et liste les messages de
   contact, questions santé, demandes RGPD, rendez-vous (avec le numéro de
   facture), le suivi des emails qui lui ont été envoyés hors recrutement
   (confirmation, facture, rappel, remboursement), les missions employeur
   dont elle est le contact et les dossiers de recrutement de cette adresse.
   Chaque liste affiche au plus les 200 plus récents, avec le nombre total ;
   l’export et l’effacement portent sur tous.
4. Selon la demande :
   - **Accès / portabilité** : **Exporter (JSON)**, puis transmettre le fichier
     à la personne par un canal sûr. Il contient aussi les notes internes de
     ses demandes RGPD (dont le motif d’un refus) : les relire avant l’envoi. Le dossier de recrutement n’est pas dans
     cet export : le rassembler depuis la fiche du candidat (onglet
     Candidatures). Si la personne a pu être contactée ou repérée par la
     prospection (un professionnel d’un établissement de santé, par
     exemple), faire aussi la recherche « Droits des personnes » de l’onglet
     Prospection et joindre son export (§ 6).
   - **Effacement** : **Effacer / anonymiser** (voir § 4), puis, pour chaque
     dossier de recrutement listé, **Effacer le dossier candidat** (même
     effacement complet que « Effacer RGPD + preuve » de l’onglet
     Candidatures). Un rendez-vous **à venir encore en cours** n’est pas
     touché : confirmé, en attente de paiement, ou payé après la libération
     de son créneau et à rembourser. L’annuler ou le rembourser dans l’onglet
     Réservations (un créneau en attente de paiement est libéré à son
     expiration, au plus tard par le nettoyage de la nuit), puis relancer
     l’effacement. Un rendez-vous annulé ou un créneau
     abandonné, même à une date future, est anonymisé comme un rendez-vous
     passé. Quand il ne reste rien à effacer (seulement des demandes RGPD,
     des rendez-vous à venir encore en cours ou des dossiers de recrutement),
     **Effacer / anonymiser** est désactivé et le panneau dit ce qui reste.
     Si l’adresse est le contact d’une mission employeur, la dernière partie
     du compte rendu dit ce qui a été transmis au robot de prospection (§ 6).
     Pour une personne que la prospection détient, ou peut détenir, effacer
     aussi depuis l’onglet Prospection, « Droits des personnes » (§ 6).
   - **Rectification** : il n’y a pas d’écran de modification ; corriger la
     ligne dans Neon (tables du § 3) ou, pour une donnée devenue inutile,
     l’effacer. Noter ce qui a été fait.
   - **Opposition** : cesser le traitement concerné (par exemple désinscription
     des campagnes de recrutement) et le noter. Une demande d’opposition,
     d’effacement, de limitation ou de retrait du consentement reçue par
     `/gdpr` se transmet aussi au robot de prospection, depuis l’onglet
     Prospection (§ 6), même si la personne n’a jamais été prospectée ; un
     message de contact qui vaut opposition se transmet de même, par sa
     référence `C…`.
   - Un message ou une question santé seule peut aussi être supprimé depuis
     l’onglet Messages ou Questions santé (bouton **Supprimer**), par exemple
     après un retrait de consentement.
5. Écrire dans la note de la demande ce qui a été fait et quand (« Enregistrer
   la note »), puis **Traité**. Pour un **refus** (identité non vérifiable,
   demande manifestement infondée ou excessive, obligation de conservation),
   le motif est obligatoire dans la note avant **Refuser** ; le communiquer à
   la personne avec la possibilité de saisir la CNIL. Tant que la demande est
   ouverte, vider la note puis « Enregistrer la note » l’efface (par exemple
   une note saisie par erreur).
6. Répondre à la personne par email. La date de réponse est enregistrée au
   passage en « Traitée » ou « Refusée ».

Chaque suppression, export et effacement est tracé dans le journal de sécurité
(onglet Sécurité, par exemple « Effacement des données d’une personne
(RGPD) ») : qui (l’administrateur), quand, combien de lignes, **sans donnée
personnelle** de la personne.

## 3. Où se trouvent les données d’une adresse email

Comparer toujours l’adresse sans tenir compte de la casse (`lower(email)`).

Base de données (Neon) :

| Table                                                             | Colonne                    | Données                                                                                                                                                                                                                               | Effacement                                                                                                                                                                                               |
| ----------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contact_messages`                                                | `email`                    | nom, email, téléphone, message                                                                                                                                                                                                        | « Effacer / anonymiser » ou « Supprimer »                                                                                                                                                                |
| `medical_questions`                                               | `email`                    | identité, coordonnées, question, réponse, version publique                                                                                                                                                                            | « Effacer / anonymiser » ou « Supprimer »                                                                                                                                                                |
| `medical_question_audit_logs`                                     | `medical_question_id`      | journal de la question                                                                                                                                                                                                                | avec la question                                                                                                                                                                                         |
| `gdpr_requests`                                                   | `email`                    | la demande elle-même                                                                                                                                                                                                                  | conservée (§ 4)                                                                                                                                                                                          |
| `appointments`                                                    | `customer_email`           | identité, coordonnées, motif, date, montant, statuts                                                                                                                                                                                  | anonymisation des rendez-vous passés, annulés ou abandonnés                                                                                                                                              |
| `appointment_invoices`                                            | `appointment_id`           | numéro et dates de facture                                                                                                                                                                                                            | conservé (§ 4)                                                                                                                                                                                           |
| `recruitment_email_events` sans `application_id`                  | `recipient_email`          | suivi Resend des emails hors recrutement (confirmation, facture, rappel, remboursement) : adresse, sujet avec la référence du rendez-vous                                                                                             | « Effacer / anonymiser » ; purgé 90 jours après l’événement ; ceux d’une candidature partent avec son dossier                                                                                            |
| `appointment_fulfillment_jobs`                                    | `appointment_id`           | état des envois après paiement, sans identité, sauf l’adresse essayée par un email au patient que garde l’alerte de son échec tant qu’elle attend de partir                                                                           | purgé 30 jours après l’envoi ; l’adresse disparaît dès que l’alerte part, abandonne ou est close (remboursement, effacement)                                                                             |
| `cv_applications` et tables liées                                 | `email`                    | candidature, CV, analyses, historique                                                                                                                                                                                                 | « Effacer le dossier candidat »                                                                                                                                                                          |
| `candidate_accounts`, `candidate_sessions`, `candidate_documents` | `email` / `candidate_id`   | espace candidat et coffre                                                                                                                                                                                                             | avec le dossier candidat ; un espace sans candidature est effacé après 2 ans d’inactivité, sinon le supprimer dans Neon                                                                                  |
| `client_briefs`                                                   | `email`                    | besoin d’un employeur (contact, organisation)                                                                                                                                                                                         | « Effacer / anonymiser » : contact (nom, email, téléphone, notes) anonymisé ; mission et présélection gardées                                                                                            |
| `security_events`                                                 | `actor_reference`          | journal technique, parfois une empreinte ou une adresse                                                                                                                                                                               | purgé après 90 jours                                                                                                                                                                                     |
| `prospection.prosp_contacts` et tables liées                      | `email`                    | contact professionnel de la prospection : identité, fonction, provenance, messages, événements du séquenceur (aucun tant que le robot n’est pas déployé : lui seul en inscrit)                                                        | « Effacer » de « Droits des personnes » (onglet Prospection, § 6)                                                                                                                                        |
| `prospection.prosp_suppression_inbox`                             | aucune lisible             | adresses scellées confiées au robot (opposition, effacement), que seule sa clé privée rouvre                                                                                                                                          | par le robot, une fois l’adresse inscrite dans sa liste d’exclusion (une empreinte) et, s’il y a lieu, transmise au séquenceur ; une ligne en attente ne peut pas être supprimée à la main               |
| `prospection.prosp_rights_lookups`                                | `sealed_address` (scellée) | adresse scellée d’une recherche « Rechercher » de « Droits des personnes » (référence `RGT-…`), que seule la clé privée du robot rouvre ; aucune tant que le robot n’a jamais fonctionné sur cette base (la recherche n’en écrit pas) | effacée par le robot quand il répond (le résultat garde les références, portées, motifs, origines et dates des exclusions trouvées, jamais l’adresse) ; la ligne est supprimée 30 jours après la réponse |
| `prospection.prosp_import_files`                                  | `csv_text`                 | fichier CSV déposé et pas encore traité : adresses en clair                                                                                                                                                                           | effacé par le traitement du robot, ou par « Annuler le dépôt » tant qu’il est « Déposé » (§ 6)                                                                                                           |
| `users`                                                           | `email`                    | comptes administrateurs uniquement                                                                                                                                                                                                    | sans objet pour un patient                                                                                                                                                                               |

Stockage de fichiers (Vercel Blob) :

| Préfixe                                          | Contenu                   | Effacement                                                                           |
| ------------------------------------------------ | ------------------------- | ------------------------------------------------------------------------------------ |
| `invoices/<numéro>-<référence>.pdf`              | factures PDF émises       | conservées 10 ans (§ 4) ; aucune suppression automatique n’est encore prévue au-delà |
| `recruitment/quarantine/`, `recruitment/cv/`     | CV déposés                | par l’effacement du dossier candidat                                                 |
| `candidate-documents/quarantine/<id du compte>/` | coffre candidat (chiffré) | par l’effacement du dossier candidat                                                 |

La liste d’exclusion de la prospection (`prospection.prosp_suppressions`)
ne garde que des empreintes, des domaines et des références, jamais une
adresse : c’est elle qui empêche de prospecter de nouveau la personne.

Hors du site : Resend (historique des emails envoyés), Stripe (paiements),
Google Drive (copies de CV, effacées avec le dossier candidat) et les
sauvegardes Neon (l’historique de restauration garde l’état antérieur pendant
sa durée de conservation). Les vérifier si la personne le demande
expressément.

## 4. Ce qui est gardé, et pourquoi

- **Facture et minimum comptable d’un rendez-vous** : la facture PDF dans Blob
  et, en base, la date, les montants, les statuts, les références de paiement
  et le numéro de facture, pour l’obligation de conservation comptable de
  10 ans. Après anonymisation, le nom, l’email, le téléphone et le motif sont
  effacés ; une facture régénérée depuis l’administration ne porte donc plus
  l’identité : la facture d’origine reste celle stockée dans Blob. Aucune
  règle ne supprime encore ces factures (PDF et `appointment_invoices`) ni
  les rendez-vous anonymisés après 10 ans : suppression à prévoir. Dans
  l’onglet Réservations, un tel rendez-vous porte le badge « Données
  effacées » : il peut encore être remboursé, mais le patient n’est plus
  joignable par le site et ne reçoit aucun email ; il ne peut plus être
  remis en confirmé. À l’effacement, ses emails au patient pas encore partis
  (confirmation, facture, remboursement) sont marqués « non envoyée :
  données du patient effacées (RGPD) » et quittent « À traiter » ;
  « Renvoyer » ne relance plus que vos propres alertes. Un remboursement
  fait ensuite dans Stripe n’écrit pas au patient, et votre alerte le dit.
- **Demandes RGPD** : gardées comme preuve du traitement (registre des
  traitements, politique de confidentialité), puis supprimées
  automatiquement la nuit qui suit le premier anniversaire de leur clôture
  (réponse ou refus). Une demande d’opposition, d’effacement, de limitation
  ou de retrait du consentement venant d’une adresse professionnelle, non
  refusée, n’est pas supprimée avant d’avoir été transmise, scellée, au
  robot de prospection (§ 6), qui l’inscrit dans sa liste d’exclusion à son
  passage suivant : tant qu’elle ne l’est pas, elle est gardée, même close
  et même après un an ; une fois transmise, elle part la nuit suivante si
  son année est passée. Soit : 1 an après sa clôture, et pas avant sa
  transmission. Ne refuser que ce qui est réellement refusé (§ 2, étape 5).
  Une demande d’une adresse connue comme patient (rien n’est transmis
  d’office, § 6) ou d’une adresse dans un format que le robot refuse part
  un an après sa clôture, comme les autres.
- **Empreinte d’une personne qui s’est opposée** : la liste d’exclusion de la
  prospection garde une empreinte de son adresse (jamais l’adresse), sans
  limite de durée, pour ne plus jamais la prospecter.
- **Rendez-vous à venir encore en cours** (confirmés, en attente de paiement,
  ou payés et à rembourser) : jusqu’à leur annulation ou leur remboursement.
- **Preuve d’effacement d’un dossier candidat** : anonymisée (empreintes,
  nombres), dans le journal de recrutement.
- **Trace des actions de l’administration** : sans donnée personnelle de la
  personne, 90 jours.
- **Suivi d’un email signalé après l’effacement** : Resend peut signaler
  plus tard un email parti avant (livré en retard, ouvert, lien cliqué) ; ce
  suivi est alors enregistré à nouveau avec l’adresse et le sujet (référence
  du rendez-vous). Il est supprimé 90 jours après l’événement, ou tout de
  suite par un nouvel **Effacer / anonymiser**.
- **Mission employeur dont le contact est effacé** : seuls le nom, l’email,
  le téléphone et les notes du contact sont effacés. La référence,
  l’organisation, les exigences, le statut, les dates et la présélection
  restent, avec la date d’accord de chaque candidat présenté, preuve qu’il
  avait accepté d’être présenté pour cette mission. Aucune durée de
  conservation n’est encore fixée pour les missions (à décider par le
  responsable) : aucune suppression automatique ne les vise. La recherche,
  l’export et l’effacement ne trouvent une mission que par l’adresse email
  actuelle de son contact : un ancien contact, remplacé depuis dans le
  formulaire de la mission, ne la retrouve plus par son adresse.

## 5. Suppressions automatiques

Chaque nuit, la tâche `security-posture` applique les durées de la politique
de confidentialité (`server/personalDataRetention.ts`), par lots et dans un
budget de temps ; ce qui reste passe la nuit suivante :

| Données                                                           | Durée                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Journal de sécurité, codes et sessions de double authentification | 90 jours (ou dès expiration pour les codes et sessions)                                                                                                                                                                                     |
| Sessions de l’espace candidat                                     | dès expiration                                                                                                                                                                                                                              |
| Envois après paiement terminés                                    | 30 jours après l’envoi                                                                                                                                                                                                                      |
| Suivi des emails envoyés hors recrutement                         | 90 jours après l’événement (choix du responsable du 13 décembre 2026)                                                                                                                                                                       |
| Demandes RGPD closes                                              | 1 an après la réponse, sauf une opposition, un effacement, une limitation ou un retrait du consentement d’une adresse professionnelle, non refusé et pas encore transmis au robot de prospection : gardé jusqu’à sa transmission (§ 4, § 6) |
| Messages de contact                                               | 3 ans après le dernier message de la personne                                                                                                                                                                                               |
| Questions santé et leur journal                                   | 3 ans après le dernier échange ; une question publiée avec accord ne garde que sa version publique anonymisée                                                                                                                               |
| Rendez-vous                                                       | réduits au minimum comptable 3 ans après la consultation                                                                                                                                                                                    |
| Motif de la consultation (`request_details`)                      | vidé 90 jours après la consultation (durée à confirmer par le responsable)                                                                                                                                                                  |

Le résumé de la nuit (journal Vercel, ligne `[PersonalDataRetention] run
summary`) donne le nombre de demandes RGPD gardées au-delà de leur année
parce qu’elles restent à transmettre (`gdprRequestsKeptUnforwarded`), sans
référence ni adresse. Sur une base sans le schéma de la prospection, toute
demande close part au bout d’un an. Si la lecture de la prospection échoue
pour une autre raison, aucune demande close n’est supprimée cette nuit-là
(`gdprRequestsSkipped`, résumé incomplet, code de l’erreur seul au
journal) ; les autres durées s’appliquent, et la nuit suivante réessaie.
La tâche répond alors en échec (`gdpr_request_purge_skipped`) : sa
surveillance externe prévient le propriétaire dès cette nuit-là.

Le recrutement a sa propre tâche (`recruitment-retention`) : 2 ans après la
dernière activité du candidat.

## 6. Prospection (onglet Prospection)

Le robot de prospection et l’onglet sont décrits dans
`docs/robot/EXPLOITATION.md` (« Onglet Prospection »). **État actuel** : les
tables de la prospection sont en production depuis le 2026-12-28, mais le
robot n’est pas encore déployé. Il n’a donc encore prospecté personne : la
prospection ne détient aucun contact, et ce que le site lui confie
(oppositions, effacements) attend, scellé, son premier passage. Les étapes
ci-dessous valent dès maintenant.

**Effacement d’un contact employeur.** Quand l’adresse effacée dans l’onglet
RGPD (« Effacer / anonymiser ») est le contact d’une mission employeur, le
site la transmet aussi au robot, scellée, dans le même geste, pour sa liste
d’exclusion. La dernière partie du compte rendu le dit :

- « adresse professionnelle transmise sous forme scellée au robot de
  prospection, pour sa liste d'exclusion » : rien d’autre à faire ;
- « adresse aussi connue comme patient : rien n'a été transmis au robot de
  prospection », avec l’avis « Adresse aussi connue comme patient
  (consultation ou question santé) : aucune transmission automatique. Si la
  personne s'oppose aussi à la prospection, inscrivez-la depuis l'onglet
  Prospection en confirmant qu'il s'agit de son adresse professionnelle. » :
  si la personne s’oppose aussi à la prospection, le propriétaire l’inscrit
  depuis l’onglet Prospection, « Oppositions », en confirmant qu’il s’agit
  de son adresse professionnelle ;
- « adresse dans un format que le robot de prospection refuse : rien ne lui
  a été transmis » : aucune prospection ne peut viser cette adresse, rien à
  faire.

**Opposition reçue par le site.** Onglet Prospection, section
« Oppositions », liste « Oppositions reçues par le site » : chaque demande
RGPD d’opposition, d’effacement, de limitation ou de retrait du
consentement pas encore transmise, ouverte ou close (clore la demande dans
l’onglet RGPD ne suffit pas). Cliquer **Transmettre au robot** : l’adresse
part scellée, sous la référence `G…` de la demande, et la demande quitte la
liste. Une demande refusée n’y figure pas. Un message de contact qui vaut
opposition se transmet sous la liste, par sa référence `C…` (« Transmettre
le message »). La demande d’une adresse connue comme patient est listée à
part (« Demandes d'une adresse connue comme patient »), sans bouton
« Transmettre au robot » direct : seul le propriétaire la transmet, par
« Adresse professionnelle ? (propriétaire) », s’il s’agit aussi d’une
adresse professionnelle et que la personne s’oppose aussi à la
prospection, en le confirmant (case à cocher) et en écrivant un motif,
puis « Transmettre au robot ». Sinon, elle reste
dans cette liste jusqu’à sa suppression, un an après sa clôture (§ 4) ; ne
pas la refuser pour autant si elle a été traitée. Une demande à transmettre
(adresse professionnelle) qui n’est ni transmise ni refusée est gardée
au-delà de son année (§ 4 et § 5) : la transmettre suffit à la laisser
partir, robot déployé ou non.

**Accès : « Droits des personnes ».** Onglet Prospection, section
« Droits des personnes » : rechercher l’adresse, puis **Exporter la réponse
(JSON)** et remettre le fichier `donnees-prospection-AAAA-MM-JJ.json` à la
personne, avec l’export de l’onglet RGPD. L’export dit ce que la prospection
détient (identité, fonction, provenance, messages, événements, pages de
l’établissement lues) et les inscriptions de son adresse dans la liste
d’exclusion. Tant que le robot n’est pas déployé, l’écran le dit (« Liste
d'exclusion non consultée : le robot de prospection n'a encore jamais
fonctionné sur cette base… ») et l’export se fait aussitôt : il indique que
la liste d’exclusion n’a pas été consultée et pourquoi (`noteListeExclusion` :
la liste est vide, une opposition transmise attend, scellée, le premier
passage du robot). Une fois le robot en service, l’export attend sa réponse
sur la liste d’exclusion (une minute environ) ; robot silencieux, elle
viendra à son prochain passage. Si le robot reste silencieux à l’approche
du délai d’un mois, répondre dans le délai avec l’export de l’onglet RGPD
et ce que montre l’onglet Prospection (la recherche « Droits des
personnes »), en précisant que la vérification de la liste d’exclusion
suivra (ou prolonger le délai selon le § 1), et remettre le robot en
service (`docs/robot/EXPLOITATION.md`, « État du robot »). L’export est
inscrit au journal de la prospection, sans adresse.

**Fichiers déposés pas encore traités.** La recherche « Droits des
personnes » signale aussi, en rouge, les fichiers CSV déposés et pas encore
traités dont le texte contient l’adresse (références `IMP-…` seulement,
jamais leur contenu) ; l’export les compte (`fichiersDeposesNonTraites`),
car leurs lignes ne sont pas encore dans ce que la prospection détient. Un
fichier encore « Déposé » s’annule depuis la section « Sources et imports »
(**Annuler le dépôt**) : son texte est effacé aussitôt et rien n’est
importé. Tant que le robot n’est pas en service, le site refuse ces
fichiers ; mais il les a acceptés du 2026-12-28 (mise en production du
schéma) jusqu’à la version qui les refuse (son formulaire d’import le
dit). Déposé avant cette version, un fichier ne sera pas traité avant le
robot et garde ses adresses en clair. Une fois, après le déploiement de
cette version : ouvrir « Sources et imports » et annuler (**Annuler le
dépôt**) tout fichier d’établissements ou de contacts encore « Déposé ».
Pour un fichier d’oppositions encore « Déposé » : retrouvez d’abord le
fichier d’origine sur votre poste (le site ne montre jamais son contenu)
et ressaisissez chaque opposition avec « Ajouter une opposition », qui
part scellée ; n’annulez le dépôt qu’ensuite. Sans le fichier d’origine,
ne l’annulez pas : il sera traité par le robot à sa mise en service.

**Effacement : « Effacer ».** Dans « Droits des personnes », **Effacer**
(case de confirmation, référence `G…` de la demande, facultative mais de la
même adresse) transmet l’adresse scellée au robot, qui l’inscrit dans la
liste d’exclusion et efface les contacts de cette adresse à son passage
suivant (robot pas encore déployé : à son premier passage ; d’ici là, la
prospection ne détient aucun contact). Une adresse connue comme patient que
la prospection ne détient pas n’est effacée que par le propriétaire, qui
confirme l’adresse professionnelle.

**Ce qu’on écrit à la personne.** Dire ce qui a été fait (export remis,
adresse inscrite dans la liste d’exclusion pour ne plus être prospectée, ou
transmise et appliquée au premier passage du robot), sans nommer d’autre
personne ni l’établissement d’un tiers. Dans la note de la demande RGPD,
garder les références (`G…`, `C…`, `OPP-…`, `IMP-…`), jamais l’adresse
d’un tiers.
