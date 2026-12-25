import { useEffect, useRef, useState, type ReactNode } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { Download, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import type { AppRouter } from "../../../server/routers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AdminErrorState } from "@/components/AdminStatePanel";
import PublicContentSkeleton from "@/components/PublicContentSkeleton";
import { downloadJsonFile } from "./jsonFileDownload";
import {
  formatGdprRequestDate,
  GDPR_REQUEST_STATUS_LABELS,
  GDPR_REQUEST_TYPE_LABELS,
} from "./gdprRequestAdmin";
import { formatAdminAmount } from "./adminAmount";
import {
  APPOINTMENT_STATUS_LABELS,
  PAYMENT_STATUS_LABELS,
} from "./appointmentStatusLabels";
import { adminStatusLabel } from "./AdminStatusBadge";
import { formatAdminDate } from "./adminDateFormat";
import { recruitmentEmailDeliveryLabel } from "@/lib/recruitmentTraceability";
import {
  PATIENT_ADDRESS_NOTICE,
  PROSPECTION_HAND_OFF_LABELS,
} from "@shared/prospection/labels";

export type PersonalData =
  inferRouterOutputs<AppRouter>["admin"]["personalData"]["find"];
type ErasureReport =
  inferRouterOutputs<AppRouter>["admin"]["personalData"]["erase"];

export const PERSONAL_DATA_ERASURE_CONFIRMATION =
  "Effacer les données de cette personne ? Seront supprimés : ses messages de contact, ses questions santé (avec leur journal) et le suivi des emails qui lui ont été envoyés hors recrutement. Ses rendez-vous passés, annulés ou abandonnés seront anonymisés (identité, email, téléphone et motif effacés ; date, montant, statut et facture conservés). Le contact de ses missions employeur (nom, email, téléphone et notes) sera anonymisé ; la mission, ses exigences et sa présélection de candidats restent. Les rendez-vous à venir encore en cours (confirmés, en attente de paiement ou payés et à rembourser) et les demandes RGPD restent, ainsi que les dossiers de recrutement (à effacer séparément). Action irréversible.";

const candidateErasureConfirmation = (trackingId: string) =>
  `Effacer définitivement le dossier candidat ${trackingId} ? Comme depuis l’onglet « Candidatures » : le CV et ses copies (stockage et Google Drive), les analyses IA, les relances et historiques d’emails, la présence dans les missions, ainsi que l’espace candidat lié, ses sessions et ses documents. Seule une preuve d’effacement anonymisée est conservée. Action irréversible.`;

/** The statuses of a mission, as the « Briefs Employeurs » tab names them in French. */
const CLIENT_BRIEF_STATUS_LABELS: Record<string, string> = {
  new: "Nouveau brief",
  reviewing: "Qualification en cours",
  shortlist_sent: "Shortlist envoyée",
  contract_signed: "Mission confirmée",
  closed: "Clôturée",
};

const excerpt = (text: string, length = 140) =>
  text.length > length ? `${text.slice(0, length)}…` : text;

/** A Resend event in French when the recruitment tracking names it, else as Resend sends it. */
const emailEventLabel = (eventType: string) => {
  const label = recruitmentEmailDeliveryLabel(eventType);
  return label === recruitmentEmailDeliveryLabel(null) ? eventType : label;
};

export function describePersonalDataErasure(report: ErasureReport) {
  const parts = [
    `${report.contactMessagesDeleted} message(s) supprimé(s)`,
    `${report.medicalQuestionsDeleted} question(s) santé supprimée(s)`,
    `${report.appointmentsAnonymised} rendez-vous anonymisé(s), factures conservées`,
    `${report.emailEventsDeleted} suivi(s) d’email supprimé(s)`,
    `${report.clientBriefsAnonymised} mission(s) employeur anonymisée(s) (mission et présélection conservées)`,
  ];
  if (report.upcomingAppointments.length)
    parts.push(
      `rendez-vous à venir encore en cours conservé(s) : ${report.upcomingAppointments.join(", ")} (annulez ou remboursez-les d’abord, ou attendez la fin d’un paiement en attente, puis relancez l’effacement)`
    );
  if (report.gdprRequestsKept)
    parts.push(
      `${report.gdprRequestsKept} demande(s) RGPD conservée(s) comme preuve du traitement`
    );
  if (report.recruitmentApplications.length)
    parts.push(
      `dossier(s) candidat à effacer séparément : ${report.recruitmentApplications.join(", ")}`
    );
  // Only when the address is the contact of an employer mission (server/personalDataAdmin.ts).
  if (report.prospectionHandOff)
    parts.push(PROSPECTION_HAND_OFF_LABELS[report.prospectionHandOff]);
  return parts.join(" · ");
}

/** Every row listed under the address, recruitment dossiers aside. */
const listedRows = (data: PersonalData) =>
  data.totals.contactMessages +
  data.totals.medicalQuestions +
  data.totals.gdprRequests +
  data.totals.appointments +
  data.totals.emailEvents +
  data.totals.clientBriefs;

/** Lists cut to their most recent rows: the export and the erasure still cover every row. */
const isPersonalDataListCut = (data: PersonalData) =>
  data.contactMessages.length < data.totals.contactMessages ||
  data.medicalQuestions.length < data.totals.medicalQuestions ||
  data.gdprRequests.length < data.totals.gdprRequests ||
  data.appointments.length < data.totals.appointments ||
  data.emailEvents.length < data.totals.emailEvents ||
  data.clientBriefs.length < data.totals.clientBriefs ||
  data.recruitment.applications.length < data.totals.recruitmentApplications;

/** What the search found, shown above the lists and read out by screen readers. */
export function describePersonalDataFound(data: PersonalData) {
  const total = listedRows(data);
  const found =
    total === 0
      ? `Aucune donnée patient ou contact enregistrée pour ${data.email}.`
      : `${total} élément(s) enregistré(s) pour ${data.email}.`;
  return isPersonalDataListCut(data)
    ? `${found} Seuls les plus récents de chaque liste sont affichés ; l’export JSON et l’effacement portent sur tous.`
    : found;
}

/**
 * Why « Effacer / anonymiser » is unavailable while data is still listed:
 * what is left is kept on purpose, or erased elsewhere. Null when the
 * erasure has something to do, or nothing at all is listed.
 */
export function personalDataNothingToErase(data: PersonalData) {
  if (data.erasableRows > 0) return null;
  const kept: string[] = [];
  if (data.totals.gdprRequests)
    kept.push("ses demandes RGPD, conservées comme preuve du traitement");
  // With nothing to erase, every booking left is still to take place: confirmed, awaiting payment, or paid and to refund.
  if (data.totals.appointments)
    kept.push(
      "ses rendez-vous à venir encore en cours, à annuler ou rembourser d’abord (onglet Réservations)"
    );
  if (data.totals.recruitmentApplications)
    kept.push("ses dossiers de recrutement, à effacer séparément");
  if (!kept.length) return null;
  const listed =
    kept.length > 1
      ? `${kept.slice(0, -1).join(", ")} et ${kept.at(-1)}`
      : kept[0];
  return `Rien à effacer ou anonymiser pour cette adresse : il ne reste que ${listed}.`;
}

function Group({
  title,
  count,
  shown,
  children,
}: {
  title: string;
  count: number;
  shown: number;
  children: ReactNode;
}) {
  return (
    <div>
      <h4 className="text-sm font-semibold text-foreground">
        {title} ({count})
      </h4>
      {count > 0 ? (
        <ul className="mt-2 space-y-1.5 text-sm text-muted-foreground">
          {children}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">Aucun.</p>
      )}
      {shown < count && (
        <p className="mt-2 text-xs font-medium text-amber-300">
          Les {shown} plus récents sont affichés ; l’export JSON contient les{" "}
          {count}.
        </p>
      )}
    </div>
  );
}

/** What the search found for one address, with the export and the erasure. */
export function PersonalDataResult({
  data,
  onChanged,
}: {
  data: PersonalData;
  onChanged: () => void;
}) {
  const utils = trpc.useUtils();
  const exportData = trpc.admin.personalData.export.useMutation({
    onSuccess: file => {
      downloadJsonFile(file);
      toast.success(
        "Export JSON téléchargé : transmettez-le à la personne par un canal sûr."
      );
    },
    onError: error => toast.error(error.message),
  });
  const erase = trpc.admin.personalData.erase.useMutation({
    onSuccess: report => {
      const erased =
        report.contactMessagesDeleted +
        report.medicalQuestionsDeleted +
        report.appointmentsAnonymised +
        report.emailEventsDeleted +
        report.clientBriefsAnonymised;
      const description = describePersonalDataErasure(report);
      // One toast only: a second one would hide the report behind it. A patient address
      // gets nothing sent to the robot, and the owner decides from the Prospection tab
      // (design § 7.5.2), so the report becomes a warning that ends with the notice.
      if (report.prospectionHandOff === "patient_address_manual")
        toast.warning(
          erased === 0
            ? "Rien n’a été effacé ni anonymisé : il ne restait que des données conservées."
            : "Données effacées ou anonymisées ; trace ajoutée au journal de sécurité.",
          {
            description: `${description} · ${PATIENT_ADDRESS_NOTICE}`,
            duration: 30_000,
          }
        );
      else if (erased === 0)
        toast.info(
          "Rien n’a été effacé ni anonymisé : il ne restait que des données conservées.",
          { description, duration: 15_000 }
        );
      else
        toast.success(
          "Données effacées ou anonymisées ; trace ajoutée au journal de sécurité.",
          { description, duration: 15_000 }
        );
      void utils.admin.contacts.list.invalidate();
      void utils.admin.appointments.list.invalidate();
      void utils.admin.clientBriefs.list.invalidate();
      void utils.admin.stats.invalidate();
      void utils.medicalQuestions.admin.list.invalidate();
      onChanged();
    },
    onError: error => toast.error(error.message),
  });
  const eraseApplication = trpc.admin.recruitment.erase.useMutation({
    onSuccess: () => {
      toast.success(
        "Dossier candidat effacé définitivement ; preuve RGPD anonymisée ajoutée au journal."
      );
      void utils.admin.recruitment.list.invalidate();
      onChanged();
    },
    onError: error => toast.error(error.message),
  });
  const nothingToErase = personalDataNothingToErase(data);

  return (
    <div className="mt-5 space-y-5">
      <p className="text-sm text-muted-foreground">
        {describePersonalDataFound(data)}
      </p>
      <div className="grid gap-5 md:grid-cols-2">
        <Group
          title="Messages de contact"
          count={data.totals.contactMessages}
          shown={data.contactMessages.length}
        >
          {data.contactMessages.map(message => (
            <li key={message.id}>
              <span className="font-mono text-xs">{message.trackingId}</span> ·{" "}
              {formatAdminDate(message.createdAt)} · {excerpt(message.message)}
            </li>
          ))}
        </Group>
        <Group
          title="Questions santé"
          count={data.totals.medicalQuestions}
          shown={data.medicalQuestions.length}
        >
          {data.medicalQuestions.map(question => (
            <li key={question.id}>
              <span className="font-mono text-xs">{question.trackingId}</span> ·{" "}
              {formatAdminDate(question.createdAt)} ·{" "}
              {adminStatusLabel("medicalQuestion", question.status)} ·{" "}
              {excerpt(question.question)}
            </li>
          ))}
        </Group>
        <Group
          title="Demandes RGPD"
          count={data.totals.gdprRequests}
          shown={data.gdprRequests.length}
        >
          {data.gdprRequests.map(request => (
            <li key={request.id}>
              <span className="font-mono text-xs">{request.trackingId}</span> ·{" "}
              {formatGdprRequestDate(request.createdAt)} ·{" "}
              {GDPR_REQUEST_TYPE_LABELS[request.requestType] ??
                request.requestType}{" "}
              · {GDPR_REQUEST_STATUS_LABELS[request.status] ?? request.status}
            </li>
          ))}
        </Group>
        <Group
          title="Rendez-vous"
          count={data.totals.appointments}
          shown={data.appointments.length}
        >
          {data.appointments.map(booking => (
            <li key={booking.id}>
              <span className="font-mono text-xs">{booking.trackingId}</span> ·{" "}
              {formatAdminDate(booking.appointmentDate)} ·{" "}
              {APPOINTMENT_STATUS_LABELS[booking.appointmentStatus] ??
                booking.appointmentStatus}{" "}
              ·{" "}
              {PAYMENT_STATUS_LABELS[booking.paymentStatus] ??
                booking.paymentStatus}{" "}
              · {formatAdminAmount(booking.finalPrice)}
              {booking.invoiceNumber
                ? ` · facture ${booking.invoiceNumber}`
                : ""}
            </li>
          ))}
        </Group>
        <Group
          title="Suivi des emails envoyés (hors recrutement)"
          count={data.totals.emailEvents}
          shown={data.emailEvents.length}
        >
          {data.emailEvents.map(event => (
            <li key={event.id}>
              {formatAdminDate(event.occurredAt)} ·{" "}
              {emailEventLabel(event.eventType)}
              {event.subject ? ` · ${excerpt(event.subject)}` : ""}
            </li>
          ))}
        </Group>
        <Group
          title="Missions employeur"
          count={data.totals.clientBriefs}
          shown={data.clientBriefs.length}
        >
          {data.clientBriefs.map(brief => (
            <li key={brief.id}>
              <span className="font-mono text-xs">{brief.briefId}</span> ·{" "}
              {formatAdminDate(brief.createdAt)} · {brief.organizationName} ·{" "}
              {brief.contactName} · {brief.specialtyNeeded} ·{" "}
              {CLIENT_BRIEF_STATUS_LABELS[brief.status] ?? brief.status}
            </li>
          ))}
        </Group>
      </div>

      {(data.recruitment.applications.length > 0 ||
        data.recruitment.candidateAccountWithoutApplication) && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm">
          <h4 className="font-semibold text-foreground">Recrutement</h4>
          <p className="mt-1 text-muted-foreground">
            Les données de candidature (CV, analyses, espace candidat et
            documents) s’effacent avec l’effacement candidat existant, qui
            conserve une preuve anonymisée.
          </p>
          <ul className="mt-3 space-y-2">
            {data.recruitment.applications.map(application => (
              <li
                key={application.id}
                className="flex flex-wrap items-center gap-3"
              >
                <span className="text-muted-foreground">
                  <span className="font-mono text-xs text-foreground">
                    {application.trackingId}
                  </span>{" "}
                  · déposée le {formatAdminDate(application.createdAt)}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="text-destructive hover:text-destructive"
                  disabled={eraseApplication.isPending}
                  onClick={() => {
                    if (
                      window.confirm(
                        candidateErasureConfirmation(application.trackingId)
                      )
                    )
                      eraseApplication.mutate({ id: application.id });
                  }}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  Effacer le dossier candidat
                </Button>
              </li>
            ))}
          </ul>
          {data.recruitment.candidateAccountWithoutApplication && (
            <p className="mt-2 text-muted-foreground">
              Un espace candidat existe sans candidature : il est effacé
              automatiquement après 2 ans d’inactivité ; pour une demande
              d’effacement, suivez la procédure
              (docs/PROCEDURE_DEMANDES_RGPD.md).
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={exportData.isPending}
          onClick={() => exportData.mutate({ email: data.email })}
        >
          <Download className="mr-2 h-4 w-4" />
          {exportData.isPending ? "Export…" : "Exporter (JSON)"}
        </Button>
        <Button
          variant="outline"
          className="text-destructive hover:text-destructive"
          disabled={erase.isPending || data.erasableRows === 0}
          aria-describedby={
            nothingToErase ? "personal-data-nothing-to-erase" : undefined
          }
          onClick={() => {
            if (window.confirm(PERSONAL_DATA_ERASURE_CONFIRMATION))
              erase.mutate({ email: data.email });
          }}
        >
          <Trash2 className="mr-2 h-4 w-4" />
          {erase.isPending ? "Effacement…" : "Effacer / anonymiser"}
        </Button>
      </div>
      {nothingToErase && (
        <p
          id="personal-data-nothing-to-erase"
          className="text-sm text-muted-foreground"
        >
          {nothingToErase}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        L’export (droit d’accès, portabilité) et l’effacement sont tracés dans
        le journal de sécurité, sans donnée personnelle. Les factures PDF déjà
        émises restent dans le stockage (conservation comptable de 10 ans).
      </p>
    </div>
  );
}

/** Address asked from a GDPR request (« Ses données »); each request gets a new key, so the panel searches it again even after a manual search. */
export type PersonalDataSearchRequest = { email: string; nonce: number };

export const requestPersonalDataSearch = (
  current: PersonalDataSearchRequest,
  email: string
): PersonalDataSearchRequest => ({ email, nonce: current.nonce + 1 });

export const personalDataSearchKey = (request: PersonalDataSearchRequest) =>
  `${request.nonce}:${request.email}`;

/**
 * « Ses données »: the panel comes on screen below the sticky admin header
 * (its scroll-mt) and the focus moves to its title, so that a screen reader
 * says where it landed before the results are announced.
 */
export function revealPersonalDataSearch(
  section: Pick<HTMLElement, "scrollIntoView"> | null,
  title: Pick<HTMLElement, "focus"> | null
) {
  if (!section || !title) return;
  title.focus({ preventScroll: true });
  section.scrollIntoView({ block: "start" });
}

/**
 * « Rechercher une personne par email » (RGPD-12), at the top of the GDPR tab;
 * `reveal` when opened by « Ses données », then `onRevealed`, so that a panel
 * mounted again later leaves the page and the focus where they are.
 */
export default function PersonalDataSearchPanel({
  requestedEmail = "",
  reveal = false,
  onRevealed,
}: {
  requestedEmail?: string;
  reveal?: boolean;
  onRevealed?: () => void;
}) {
  const [email, setEmail] = useState(requestedEmail);
  const [searchedEmail, setSearchedEmail] = useState(requestedEmail);
  const found = trpc.admin.personalData.find.useQuery(
    { email: searchedEmail },
    { enabled: searchedEmail.length > 0 }
  );
  const sectionRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!reveal) return;
    revealPersonalDataSearch(sectionRef.current, titleRef.current);
    onRevealed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per request to reveal: onRevealed is a new function at each render of the GDPR tab
  }, [reveal]);
  // Written after the first render, even for results already in cache, so that each one is read out.
  const summary = found.data ? describePersonalDataFound(found.data) : "";
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => setAnnouncement(summary), [summary]);

  return (
    <section
      ref={sectionRef}
      id="personal-data-search"
      aria-labelledby="personal-data-search-title"
      className="scroll-mt-28 rounded-2xl border border-primary/25 bg-primary/5 p-5 wrap-anywhere sm:scroll-mt-20 sm:p-6"
    >
      {/* scroll-mt: room for the sticky admin header (two rows below sm). */}
      <h3
        ref={titleRef}
        tabIndex={-1}
        id="personal-data-search-title"
        className="text-lg font-semibold text-foreground"
      >
        Rechercher une personne par email
      </h3>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        Messages, questions santé, demandes RGPD, rendez-vous, suivi des emails
        envoyés et missions employeur enregistrés sous cette adresse, quelle que
        soit la casse, ainsi que ses dossiers de recrutement.
      </p>
      <form
        className="mt-4 flex flex-col gap-2 sm:flex-row"
        onSubmit={event => {
          event.preventDefault();
          setSearchedEmail(email.trim());
        }}
      >
        <label htmlFor="personal-data-email" className="sr-only">
          Adresse email de la personne
        </label>
        <Input
          id="personal-data-email"
          type="email"
          required
          value={email}
          onChange={event => setEmail(event.target.value)}
          placeholder="prenom.nom@exemple.fr"
          className="sm:max-w-sm"
        />
        <Button type="submit" disabled={!email.trim()}>
          <Search className="mr-2 h-4 w-4" />
          Rechercher
        </Button>
      </form>
      {found.error ? (
        <div className="mt-4">
          <AdminErrorState description={found.error.message} />
        </div>
      ) : found.isLoading ? (
        <div className="mt-4">
          <PublicContentSkeleton
            cards={1}
            label="Recherche des données de la personne"
          />
        </div>
      ) : found.data ? (
        <PersonalDataResult
          data={found.data}
          onChanged={() => void found.refetch()}
        />
      ) : null}
    </section>
  );
}
