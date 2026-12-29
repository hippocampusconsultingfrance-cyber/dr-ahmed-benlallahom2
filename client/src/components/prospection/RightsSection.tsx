import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  CONTACT_STATUS_LABELS,
  MESSAGE_STATUS_LABELS,
  PATIENT_REFUSAL_PREFIX,
  RIGHTS_ROBOT_NEVER_SEEN_TEXT,
  rightsPendingFilesText,
  robotNotRunningText,
} from "@shared/prospection/labels";
import {
  EMPTY_OVERRIDE,
  overrideInput,
  overrideReady,
  OwnerOverrideFields,
  type OverrideDraft,
} from "./OwnerOverrideFields";
import {
  dateLabel,
  EVENT_LABELS,
  FIELD_CLASS,
  handExportToBrowser,
  labelOf,
  ORIGIN_LABELS,
  REASON_LABELS,
  SECTION_CLASS,
  type ProspectionOutputs,
} from "./prospectionCopy";

type Found = ProspectionOutputs["rights"]["find"];
type Lookup = ProspectionOutputs["rights"]["lookupResult"];
type Suppression = Lookup["suppressions"][number];

const LOOKUP_REFRESH_MS = 15_000;
/** Relectures automatiques au plus (10 minutes) ; ensuite, « Actualiser ». */
export const LOOKUP_REFRESH_MAX = 40;

/**
 * Relire la réponse toutes les 15 secondes tant que le robot est en
 * service, 10 minutes au plus ; pas d'un robot silencieux (sa réponse
 * viendra à son prochain passage) ni d'un robot jamais vu : « Actualiser ».
 */
export function lookupRefreshInterval(
  data: Lookup | undefined,
  updates: number
): number | false {
  if (data?.state === "traité") return false;
  if (data?.robot && data.robot.presence !== "alive") return false;
  return updates < LOOKUP_REFRESH_MAX ? LOOKUP_REFRESH_MS : false;
}

/** La réponse du robot à la recherche, partagée par l'affichage et le bouton d'export. */
function useLookup(lookupReference: string | null) {
  return trpc.admin.prospection.rights.lookupResult.useQuery(
    { lookupReference: lookupReference ?? "" },
    {
      enabled: lookupReference !== null,
      refetchInterval: query =>
        lookupRefreshInterval(query.state.data, query.state.dataUpdateCount),
    }
  );
}

function SuppressionLines({ rows }: { rows: Suppression[] }) {
  return (
    <ul className="mt-1 space-y-1 text-muted-foreground">
      {rows.map(row => (
        <li key={row.reference}>
          <span className="font-mono">{row.reference}</span> ·{" "}
          {labelOf(REASON_LABELS, row.reason)} ·{" "}
          {labelOf(ORIGIN_LABELS, row.origin)} · {dateLabel(row.created_at)}
        </li>
      ))}
    </ul>
  );
}

function LookupResult({
  lookupReference,
  result,
}: {
  lookupReference: string;
  result: ReturnType<typeof useLookup>;
}) {
  if (result.error)
    return (
      <p role="alert" className="text-sm text-red-400">
        {result.error.message}
      </p>
    );
  if (!result.data || result.data.state === "en_cours") {
    const robot = result.data?.robot ?? null;
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <p className="min-w-0 flex-1 text-muted-foreground">
          {robot?.presence === "never_seen"
            ? RIGHTS_ROBOT_NEVER_SEEN_TEXT
            : robot?.presence === "silent"
              ? `Liste d'exclusion : recherche ${lookupReference} en attente. ${robotNotRunningText("silent", robot.since)} : sa réponse viendra à son prochain passage.`
              : `Liste d'exclusion : recherche ${lookupReference} en cours (le robot répond en une minute environ).`}
        </p>
        {robot?.presence !== "never_seen" && (
          <Button
            size="sm"
            variant="outline"
            disabled={result.isFetching}
            onClick={() => void result.refetch()}
          >
            Actualiser
          </Button>
        )}
      </div>
    );
  }
  if (result.data.unreadable)
    return (
      <p className="text-sm text-red-400">
        Liste d'exclusion : le robot n'a pas pu lire la demande{" "}
        {lookupReference} ; relancez la recherche.
      </p>
    );
  const own = result.data.suppressions.filter(row => row.scope !== "domain");
  const domain = result.data.suppressions.filter(row => row.scope === "domain");
  return (
    <div className="text-sm">
      <p className="text-foreground">
        Liste d'exclusion : {own.length} inscription(s) de cette adresse
        trouvée(s).
      </p>
      <SuppressionLines rows={own} />
      {domain.length > 0 && (
        <>
          <p className="mt-2 text-foreground">
            Domaine de l'établissement exclu : {domain.length} inscription(s).
            Elles portent sur l'établissement, pas sur la personne, et ne
            figurent pas dans l'export.
          </p>
          <SuppressionLines rows={domain} />
        </>
      )}
    </div>
  );
}

function Holdings({ found }: { found: Found }) {
  if (found.contacts.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        Aucune donnée de prospection pour cette adresse.
      </p>
    );
  return (
    <ul className="space-y-3">
      {found.contacts.map(contact => (
        <li
          key={contact.reference}
          className="rounded-md border border-border p-3 text-sm"
        >
          <p className="font-medium text-foreground">
            {contact.reference} ·{" "}
            {[contact.firstName, contact.lastName].filter(Boolean).join(" ") ||
              "adresse générique"}
            {contact.jobTitle ? ` · ${contact.jobTitle}` : ""} ·{" "}
            {labelOf(CONTACT_STATUS_LABELS, contact.status)}
          </p>
          <p className="text-muted-foreground">
            {contact.establishment.name} ({contact.establishment.reference},{" "}
            {contact.establishment.jurisdiction})
          </p>
          <p className="text-muted-foreground">
            Source : {contact.provenance.source}
            {contact.provenance.sourceUrl
              ? ` (${contact.provenance.sourceUrl})`
              : ""}{" "}
            · collecté le {dateLabel(contact.provenance.collectedAt)} ·
            information{" "}
            {contact.provenance.infoNoticeSentAt
              ? `envoyée le ${dateLabel(contact.provenance.infoNoticeSentAt)}`
              : `due avant le ${dateLabel(contact.provenance.infoDeadlineAt)}`}{" "}
            · conservé jusqu'au {dateLabel(contact.provenance.retentionUntil)}
          </p>
          {contact.messages.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-muted-foreground">
              {contact.messages.map(message => (
                <li key={message.reference}>
                  {message.reference} ·{" "}
                  {labelOf(MESSAGE_STATUS_LABELS, message.status)} ·{" "}
                  {message.subject ?? "—"} · {dateLabel(message.createdAt)}
                </li>
              ))}
            </ul>
          )}
          {contact.events.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-muted-foreground">
              {contact.events.map((event, index) => (
                <li key={`${event.message}-${index}`}>
                  {event.message} · {labelOf(EVENT_LABELS, event.type)} ·{" "}
                  {dateLabel(event.occurredAt)}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * « Droits des personnes » : ce que la prospection détient sur une adresse
 * (provenance, messages, événements), sa présence dans la liste
 * d'exclusion, l'export de la réponse et l'effacement, qui marche aussi
 * pendant l'arrêt général.
 */
export default function RightsSection({ isOwner }: { isOwner: boolean }) {
  const [email, setEmail] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [confirmErase, setConfirmErase] = useState(false);
  const [requestReference, setRequestReference] = useState("");
  const [patient, setPatient] = useState(false);
  const [override, setOverride] = useState<OverrideDraft>(EMPTY_OVERRIDE);
  const lookup = useLookup(found?.lookupReference ?? null);
  const lookupAnswered =
    lookup.data?.state === "traité" && !lookup.data.unreadable;
  // Robot jamais vu : sa liste d'exclusion est vide, l'export se fait sans attendre et précise qu'elle n'a pas été consultée.
  const robotNeverSeen =
    found?.exclusionLookup === "robot_never_seen" ||
    (lookup.data?.state === "en_cours" &&
      lookup.data.robot?.presence === "never_seen");
  const exportReady = lookupAnswered || robotNeverSeen;
  const resetErase = () => {
    setConfirmErase(false);
    setPatient(false);
    setOverride(EMPTY_OVERRIDE);
  };
  const find = trpc.admin.prospection.rights.find.useMutation({
    onSuccess: result => {
      setFound(result);
      resetErase();
    },
    onError: error => toast.error(error.message),
  });
  const exportRights = trpc.admin.prospection.rights.export.useMutation({
    onSuccess: file => {
      if (!handExportToBrowser(file, "application/json")) return;
      toast.success("Réponse exportée. L'export est journalisé.");
    },
    onError: error => toast.error(error.message),
  });
  const erase = trpc.admin.prospection.rights.erase.useMutation({
    onSuccess: () => {
      toast.success(
        robotNeverSeen
          ? "Effacement demandé : le robot effacera les données à son premier passage, après sa mise en service, et gardera l'empreinte de l'adresse dans la liste d'exclusion."
          : "Effacement demandé : le robot efface les données et garde l'empreinte de l'adresse dans la liste d'exclusion."
      );
      resetErase();
    },
    onError: error => {
      if (error.message.startsWith(PATIENT_REFUSAL_PREFIX)) setPatient(true);
      toast.error(error.message);
    },
  });
  const onFind = (event: FormEvent) => {
    event.preventDefault();
    find.mutate({ email });
  };
  return (
    <section className={SECTION_CLASS} aria-label="Droits des personnes">
      <h3 className="text-lg font-semibold text-foreground">
        Droits des personnes
      </h3>
      <form onSubmit={onFind} className="flex flex-wrap items-end gap-2">
        <label className="min-w-0 flex-1 text-sm">
          Adresse de la personne
          <input
            className={FIELD_CLASS}
            type="email"
            value={email}
            onChange={event => {
              setEmail(event.target.value);
              setFound(null);
            }}
            minLength={3}
            maxLength={320}
            required
            autoComplete="off"
          />
        </label>
        <Button type="submit" disabled={find.isPending}>
          Rechercher
        </Button>
      </form>
      {found && (
        <div className="space-y-3">
          <Holdings found={found} />
          {found.pendingFiles.length > 0 && (
            <p role="alert" className="text-sm text-red-400">
              {rightsPendingFilesText(found.pendingFiles)}
            </p>
          )}
          {found.exclusionLookup === "robot_never_seen" ? (
            <p className="text-sm text-muted-foreground">
              {RIGHTS_ROBOT_NEVER_SEEN_TEXT}
            </p>
          ) : found.lookupReference ? (
            <LookupResult
              lookupReference={found.lookupReference}
              result={lookup}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              Liste d'exclusion : clé de transmission du robot non inscrite, la
              recherche n'a pas pu lui être demandée.
            </p>
          )}
          {found.exclusionLookup !== "no_key" && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                disabled={exportRights.isPending || !exportReady}
                aria-describedby={
                  exportReady ? undefined : "rights-export-waiting"
                }
                onClick={() =>
                  exportRights.mutate({
                    email: found.email,
                    lookupReference: found.lookupReference,
                  })
                }
              >
                Exporter la réponse (JSON)
              </Button>
              {!exportReady && (
                <p
                  id="rights-export-waiting"
                  className="text-sm text-muted-foreground"
                >
                  {lookup.data?.unreadable
                    ? "L'export attend une recherche que le robot a pu lire : relancez-la."
                    : "L'export attend la réponse du robot sur la liste d'exclusion."}
                </p>
              )}
            </div>
          )}
          <div className="space-y-2 rounded-md border border-border p-3">
            <h4 className="font-medium text-foreground">Effacer</h4>
            <label className="block text-sm">
              Référence de la demande RGPD de cette adresse (facultatif)
              <input
                className={FIELD_CLASS}
                value={requestReference}
                onChange={event => setRequestReference(event.target.value)}
                maxLength={40}
              />
            </label>
            {patient && (
              <OwnerOverrideFields
                isOwner={isOwner}
                notice="Cette adresse est aussi celle d'un patient et la prospection ne la détient pas. Seul le propriétaire peut la transmettre, en confirmant qu'il s'agit de son adresse professionnelle."
                confirmLabel="Je confirme qu'il s'agit d'une adresse professionnelle"
                draft={override}
                onChange={setOverride}
              />
            )}
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={confirmErase}
                onChange={event => setConfirmErase(event.target.checked)}
              />
              Je confirme l'effacement des données de prospection de cette
              adresse
            </label>
            <Button
              variant="destructive"
              disabled={
                !confirmErase ||
                erase.isPending ||
                (patient && !overrideReady(isOwner, override))
              }
              onClick={() =>
                erase.mutate({
                  email: found.email,
                  gdprRequestReference: requestReference.trim() || null,
                  override: patient ? overrideInput(override) : undefined,
                })
              }
            >
              Effacer
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
