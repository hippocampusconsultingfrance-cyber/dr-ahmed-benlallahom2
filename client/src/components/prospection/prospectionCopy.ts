import type { inferRouterOutputs } from "@trpc/server";
import { toast } from "sonner";
import {
  MESSAGE_EVENT_LABELS,
  SOURCE_KIND_LABELS as SHARED_SOURCE_KIND_LABELS,
  SUPPRESSION_ORIGIN_LABELS,
  SUPPRESSION_REASON_LABELS,
} from "@shared/prospection/labels";
import type { AppRouter } from "../../../../server/routers";
import { formatAdminDateTime } from "../adminDateFormat";
import { downloadTextFile } from "../fileDownload";

/** Les réponses du routeur admin.prospection, typées depuis le serveur. */
export type ProspectionOutputs =
  inferRouterOutputs<AppRouter>["admin"]["prospection"];
export type ProspectionStatus = Extract<
  ProspectionOutputs["status"],
  { installed: true }
>;

/** Les libellés français des valeurs que l'onglet affiche (jamais un code brut à l'écran). */
export const SCOPE_LABELS: Record<string, string> = {
  email: "Adresse",
  domain: "Domaine",
};

export const REASON_LABELS: Record<string, string> = SUPPRESSION_REASON_LABELS;

export const ORIGIN_LABELS: Record<string, string> = SUPPRESSION_ORIGIN_LABELS;

export const HANDOFF_STATUS_LABELS: Record<string, string> = {
  pending: "En attente du robot",
  registered: "Inscrite, transmission en cours",
  forwarded: "Transmise au séquenceur",
};

export const COUNTRY_STATUS_LABELS: Record<string, string> = {
  active: "Ouvert",
  blocked: "Fermé",
  to_review: "À revoir",
};

export const REGIME_LABELS: Record<string, string> = {
  opt_in: "Consentement préalable",
  opt_out_with_info: "Information et droit d'opposition",
  soft_opt_in: "Consentement assoupli",
  unknown_block: "Inconnu (bloqué)",
};

export const SOURCE_KIND_LABELS: Record<string, string> =
  SHARED_SOURCE_KIND_LABELS;

export const EVENT_LABELS: Record<string, string> = MESSAGE_EVENT_LABELS;

export const IMPORT_KIND_LABELS: Record<string, string> = {
  establishments: "Établissements",
  contacts: "Contacts",
  oppositions: "Oppositions",
  exclusion_backup: "Sauvegarde des exclusions",
};

export const IMPORT_STATUS_LABELS: Record<string, string> = {
  uploaded: "Déposé",
  processing: "En traitement",
  done: "Traité",
  refused: "Refusé",
};

export const labelOf = (
  labels: Record<string, string>,
  value: string | null | undefined
) => (value ? (labels[value] ?? value) : "—");

/** Une date de l'onglet, à l'heure de Paris ; « — » sans date. */
export function dateLabel(value: Date | string | null | undefined): string {
  return value ? formatAdminDateTime(value) : "—";
}

/** Un montant en centimes, en euros. */
export function euros(cents: number): string {
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "EUR",
  }).format(cents / 100);
}

/** Le navigateur n'a pas pris le fichier d'un export : le serveur, lui, l'a déjà inscrit au journal. */
export const EXPORT_NOT_SAVED_MESSAGE =
  "Le navigateur n'a pas pu enregistrer le fichier. L'export est quand même inscrit au journal de la prospection : relancez-le.";

/**
 * Remet au navigateur le fichier d'un export de l'onglet (journal,
 * sauvegarde des exclusions, réponse aux droits) par le même chemin que
 * les autres téléchargements du site : adresse gardée 40 s pour Safari et
 * iOS (fileDownload.ts). Vrai une fois le fichier remis, et l'export ne
 * s'annonce comme fait qu'alors (D3-04) ; sinon, faux, avec le message
 * d'échec.
 */
export function handExportToBrowser(
  file: { filename: string; content: string },
  type: string
): boolean {
  try {
    downloadTextFile({ filename: file.filename, content: file.content, type });
    return true;
  } catch {
    toast.error(EXPORT_NOT_SAVED_MESSAGE);
    return false;
  }
}

/** Les classes d'un champ de saisie de l'onglet. */
export const FIELD_CLASS =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground";
export const SECTION_CLASS =
  "rounded-xl border border-border bg-card p-4 space-y-4";
