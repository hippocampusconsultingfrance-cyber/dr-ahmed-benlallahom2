import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  B2B_EMAIL_REGIMES,
  COUNTRY_RULE_STATUSES,
  type B2bEmailRegime,
  type CountryRuleStatus,
} from "@shared/prospection/constants";
import { ReadList } from "./ListState";
import {
  COUNTRY_STATUS_LABELS,
  dateLabel,
  FIELD_CLASS,
  labelOf,
  REGIME_LABELS,
  SECTION_CLASS,
  type ProspectionOutputs,
} from "./prospectionCopy";

type CountryRule = ProspectionOutputs["countries"]["list"][number];

const REASON_MIN = 10;

function CloseCountry({ rule }: { rule: CountryRule }) {
  const utils = trpc.useUtils();
  const [reason, setReason] = useState("");
  const close = trpc.admin.prospection.countries.close.useMutation({
    onSuccess: () => {
      toast.success(
        `Pays ${rule.jurisdiction} fermé. Les messages approuvés sont annulés ; ceux déjà poussés font l'objet d'une alerte.`
      );
      setReason("");
      void utils.admin.prospection.countries.list.invalidate();
      void utils.admin.prospection.attention.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    close.mutate({ jurisdiction: rule.jurisdiction, reason });
  };
  return (
    <form onSubmit={onSubmit} className="mt-2 flex flex-wrap items-end gap-2">
      <label className="min-w-0 flex-1 text-sm">
        Motif de la fermeture ({REASON_MIN} caractères au moins)
        <input
          className={FIELD_CLASS}
          value={reason}
          onChange={event => setReason(event.target.value)}
          minLength={REASON_MIN}
          maxLength={1000}
          required
        />
      </label>
      <Button
        type="submit"
        variant="destructive"
        size="sm"
        disabled={close.isPending || reason.trim().length < REASON_MIN}
      >
        Fermer le pays
      </Button>
    </form>
  );
}

function AddVersion({ isOwner }: { isOwner: boolean }) {
  const utils = trpc.useUtils();
  const [jurisdiction, setJurisdiction] = useState("");
  const [status, setStatus] = useState<CountryRuleStatus>("to_review");
  const [regime, setRegime] = useState<B2bEmailRegime>("unknown_block");
  const [genericEmailAllowed, setGenericEmailAllowed] = useState(false);
  const [namesAllowed, setNamesAllowed] = useState(false);
  const [legalNote, setLegalNote] = useState("");
  const add = trpc.admin.prospection.countries.addVersion.useMutation({
    onSuccess: result => {
      toast.success(
        `Version ${result.version} de ${jurisdiction.toUpperCase()} enregistrée.`
      );
      setLegalNote("");
      void utils.admin.prospection.countries.list.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    add.mutate({
      jurisdiction: jurisdiction.trim().toUpperCase(),
      status,
      b2bEmailRegime: regime,
      genericEmailAllowed,
      namesAllowed,
      legalNote,
    });
  };
  return (
    <form onSubmit={onSubmit} className="space-y-2">
      <h4 className="font-medium text-foreground">
        Nouvelle version d'une règle de pays
      </h4>
      <p className="text-sm text-muted-foreground">
        Une règle n'est jamais modifiée : chaque changement est une nouvelle
        version. Ouvrir un pays (statut « Ouvert ») est réservé au propriétaire,
        après l'avis de l'avocat.
      </p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <label className="text-sm">
          Pays (code, ex. FR, AE-DIFC)
          <input
            className={FIELD_CLASS}
            value={jurisdiction}
            onChange={event => setJurisdiction(event.target.value)}
            minLength={2}
            maxLength={10}
            required
          />
        </label>
        <label className="text-sm">
          Statut
          <select
            className={FIELD_CLASS}
            value={status}
            onChange={event =>
              setStatus(event.target.value as CountryRuleStatus)
            }
          >
            {COUNTRY_RULE_STATUSES.map(value => (
              <option
                key={value}
                value={value}
                disabled={value === "active" && !isOwner}
              >
                {COUNTRY_STATUS_LABELS[value]}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Régime des courriels professionnels
          <select
            className={FIELD_CLASS}
            value={regime}
            onChange={event => setRegime(event.target.value as B2bEmailRegime)}
          >
            {B2B_EMAIL_REGIMES.map(value => (
              <option key={value} value={value}>
                {REGIME_LABELS[value]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={genericEmailAllowed}
          onChange={event => setGenericEmailAllowed(event.target.checked)}
        />
        Adresses génériques permises
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={namesAllowed}
          onChange={event => setNamesAllowed(event.target.checked)}
        />
        Noms de personnes permis
      </label>
      <label className="block text-sm">
        Note juridique (10 caractères au moins)
        <textarea
          className={FIELD_CLASS}
          value={legalNote}
          onChange={event => setLegalNote(event.target.value)}
          minLength={10}
          maxLength={1000}
          required
        />
      </label>
      <Button
        type="submit"
        disabled={add.isPending || legalNote.trim().length < 10}
      >
        Enregistrer la version
      </Button>
    </form>
  );
}

/** Les règles de pays : versions, fermeture, nouvelle version (ouverture par le propriétaire). */
export default function CountriesSection({ isOwner }: { isOwner: boolean }) {
  const rules = trpc.admin.prospection.countries.list.useQuery();
  return (
    <section className={SECTION_CLASS} aria-label="Pays">
      <h3 className="text-lg font-semibold text-foreground">Pays</h3>
      <ReadList query={rules} loading="Chargement des règles de pays…">
        {data =>
          data.every(rule => !rule.current) ? (
            <p className="text-sm text-muted-foreground">
              Aucune règle de pays enregistrée.
            </p>
          ) : (
            <ul className="space-y-3">
              {data
                .filter(rule => rule.current)
                .map(rule => (
                  <li
                    key={rule.id}
                    className="rounded-md border border-border p-3 text-sm"
                  >
                    <p className="font-medium text-foreground">
                      {rule.jurisdiction} · version {rule.version} ·{" "}
                      {labelOf(COUNTRY_STATUS_LABELS, rule.status)} ·{" "}
                      {labelOf(REGIME_LABELS, rule.b2bEmailRegime)}
                    </p>
                    <p className="text-muted-foreground">
                      Adresses génériques :{" "}
                      {rule.genericEmailAllowed ? "oui" : "non"} · noms :{" "}
                      {rule.namesAllowed ? "oui" : "non"} · revue le{" "}
                      {dateLabel(rule.reviewedAt)}
                    </p>
                    <p className="text-muted-foreground wrap-anywhere">
                      {rule.legalNote}
                    </p>
                    {rule.status !== "blocked" && <CloseCountry rule={rule} />}
                  </li>
                ))}
            </ul>
          )
        }
      </ReadList>
      <AddVersion isOwner={isOwner} />
    </section>
  );
}
