import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  EVIDENCE_FIELD_LABELS,
  EVIDENCE_STATUS_LABELS,
} from "@shared/prospection/labels";
import { EVIDENCE_EXCERPT_MAX_CHARS } from "@shared/prospection/constants";
import { OptionsState, ReadList } from "./ListState";
import {
  dateLabel,
  FIELD_CLASS,
  labelOf,
  type ProspectionOutputs,
} from "./prospectionCopy";

type Fact = ProspectionOutputs["queue"]["preview"]["facts"][number];
type ShownFact = Omit<Fact, "cited"> & { cited?: boolean };

const FIELD_OPTIONS = Object.entries(EVIDENCE_FIELD_LABELS);

/**
 * Les faits d'un établissement (design § 7.7) : valeur, citation, source,
 * statut et date. Un message ne cite que des faits confirmés ; un fait de
 * plus de 12 mois est « périmé » et se revérifie avant d'être cité de
 * nouveau (EX-M4-05). Le validateur confirme, rejette ou ajoute un fait
 * vérifié à la main, avec sa source.
 */
export default function EvidenceCard({
  establishment,
  facts,
  onChanged,
}: {
  establishment: string;
  facts: Fact[];
  onChanged: () => void;
}) {
  return (
    <div className="space-y-2">
      <h4 className="text-sm font-semibold text-foreground">
        Faits de l'établissement
      </h4>
      {facts.length === 0 ? (
        <p className="text-sm text-muted-foreground">Aucun fait enregistré.</p>
      ) : (
        <ul className="space-y-2">
          {facts.map(fact => (
            <FactItem key={fact.reference} fact={fact} onChanged={onChanged} />
          ))}
        </ul>
      )}
      <AddFactForm establishment={establishment} onAdded={onChanged} />
    </div>
  );
}

/**
 * Les faits relevés par le robot qui attendent le validateur (I8), par
 * établissement, chacun avec sa preuve. Rien n'est confirmé sans lui : un
 * fait rejeté ne sert jamais, un fait confirmé peut être cité.
 */
export function RobotFactsToVerify() {
  const facts = trpc.admin.prospection.facts.toVerify.useQuery();
  return (
    <div className="space-y-3">
      <ReadList query={facts} loading="Chargement des faits à vérifier…">
        {groups => (
          <>
            {groups.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Aucun fait relevé par le robot n'attend de vérification.
              </p>
            ) : null}
            {groups.map(group => (
              <div key={group.reference} className="space-y-2">
                <p className="text-sm font-semibold text-foreground">
                  <span className="font-mono">{group.reference}</span> ·{" "}
                  <bdi>{group.name}</bdi>
                </p>
                <ul className="space-y-2">
                  {group.facts.map(fact => (
                    <FactItem
                      key={fact.reference}
                      fact={fact}
                      onChanged={() => void facts.refetch()}
                    />
                  ))}
                </ul>
                <MissingFields fields={group.missingFields} />
              </div>
            ))}
          </>
        )}
      </ReadList>
    </div>
  );
}

/**
 * EX-M4-04 : un champ qu'aucun fait ne renseigne (ni à vérifier, ni
 * confirmé, ni périmé : le serveur les compte tous) reste « inconnu »,
 * jamais deviné.
 */
function MissingFields({ fields }: { fields: readonly string[] }) {
  if (fields.length === 0) return null;
  return (
    <p className="text-xs text-muted-foreground">
      Inconnu (aucun fait relevé) :{" "}
      {fields.map(field => labelOf(EVIDENCE_FIELD_LABELS, field)).join(", ")}
    </p>
  );
}

/** Une adresse de page affichable comme lien : http(s) seulement. */
function pageLink(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

function FactItem({
  fact,
  onChanged,
}: {
  fact: ShownFact;
  onChanged: () => void;
}) {
  const decide = (verb: "confirm" | "reject") => ({
    onSuccess: () => {
      toast.success(verb === "confirm" ? "Fait confirmé." : "Fait rejeté.");
      onChanged();
    },
    onError: (error: { message: string }) => toast.error(error.message),
  });
  const confirm = trpc.admin.prospection.facts.confirm.useMutation(
    decide("confirm")
  );
  const reject = trpc.admin.prospection.facts.reject.useMutation(
    decide("reject")
  );
  const robot = fact.extractor === "robot";
  const page = fact.documentFinalUrl ?? fact.documentUrl;
  const link = pageLink(page);
  return (
    <li className="rounded-md border border-border p-2 text-sm">
      <p className="text-foreground">
        <span className="font-mono">{fact.reference}</span> ·{" "}
        {labelOf(EVIDENCE_FIELD_LABELS, fact.field)} ·{" "}
        <strong>{labelOf(EVIDENCE_STATUS_LABELS, fact.status)}</strong>
        {fact.cited ? " · cité par ce message" : ""}
      </p>
      <p dir="auto" className="text-foreground">
        <bdi>{fact.value}</bdi>
      </p>
      <blockquote
        dir="auto"
        className="border-l-2 border-border pl-2 text-muted-foreground"
      >
        <bdi>{fact.excerpt}</bdi>
      </blockquote>
      {robot ? (
        <div className="mt-1 space-y-0.5 rounded-md bg-muted/40 p-2 text-xs text-muted-foreground">
          <p className="font-semibold text-foreground">
            Relevé par le robot (IA)
            {fact.status === "extracted" ? ", à vérifier" : ""}
          </p>
          <p>
            Citation retrouvée par le code dans le texte stocké de la page
            {fact.excerptStart !== null
              ? `, au caractère ${fact.excerptStart + 1}`
              : ""}
            {fact.confidence !== null
              ? ` · confiance du modèle : ${fact.confidence}/100`
              : ""}
          </p>
          <p>
            Page lue le {dateLabel(fact.documentFetchedAt ?? fact.capturedAt)}
            {page ? " : " : ""}
            {link ? (
              <a
                href={link}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="break-all underline"
              >
                <bdi>{page}</bdi>
              </a>
            ) : page ? (
              <bdi className="break-all">{page}</bdi>
            ) : null}
          </p>
          <p>
            Appel d'IA{" "}
            <span className="font-mono">{fact.aiCallReference ?? "—"}</span>
            {fact.promptVersion ? ` · consigne ${fact.promptVersion}` : ""}
          </p>
        </div>
      ) : (
        <p className="text-muted-foreground">
          Source : <bdi>{fact.sourceLabel ?? "—"}</bdi>
          {fact.documentUrl ? (
            <>
              {" "}
              · page <bdi className="break-all">{fact.documentUrl}</bdi>
            </>
          ) : null}{" "}
          · relevé le {dateLabel(fact.capturedAt)}
          {fact.confirmedAt
            ? ` · confirmé le ${dateLabel(fact.confirmedAt)}`
            : ""}
        </p>
      )}
      {robot && fact.confirmedAt ? (
        <p className="text-muted-foreground">
          Confirmé le {dateLabel(fact.confirmedAt)}
        </p>
      ) : null}
      <div className="mt-1 flex gap-2">
        {fact.status !== "confirmed" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={confirm.isPending}
            onClick={() => confirm.mutate({ reference: fact.reference })}
          >
            Confirmer
          </Button>
        ) : null}
        {fact.status !== "rejected" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={reject.isPending}
            onClick={() => reject.mutate({ reference: fact.reference })}
          >
            Rejeter
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function AddFactForm({
  establishment,
  onAdded,
}: {
  establishment: string;
  onAdded: () => void;
}) {
  const sources = trpc.admin.prospection.sources.list.useQuery();
  const [field, setField] = useState(FIELD_OPTIONS[0]?.[0] ?? "");
  const [contact, setContact] = useState("");
  const [value, setValue] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [source, setSource] = useState("");
  const add = trpc.admin.prospection.facts.add.useMutation({
    onSuccess: () => {
      toast.success("Fait ajouté et confirmé.");
      setValue("");
      setExcerpt("");
      onAdded();
    },
    onError: error => toast.error(error.message),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    add.mutate({
      establishment,
      contact: contact.trim() || null,
      field: field as Parameters<typeof add.mutate>[0]["field"],
      value,
      excerpt,
      source,
    });
  };
  return (
    <form onSubmit={onSubmit} className="space-y-2 text-sm">
      <p className="font-semibold text-foreground">Ajouter un fait vérifié</p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <label>
          Nature
          <select
            className={FIELD_CLASS}
            value={field}
            onChange={e => setField(e.target.value)}
          >
            {FIELD_OPTIONS.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <div>
          <label className="block">
            Source
            <select
              className={FIELD_CLASS}
              value={source}
              onChange={e => setSource(e.target.value)}
              required
            >
              <option value="">Choisir…</option>
              {(sources.data ?? []).map(row => (
                <option key={row.reference} value={row.reference}>
                  {row.name}
                </option>
              ))}
            </select>
          </label>
          <OptionsState
            query={sources}
            loading="Chargement des sources…"
            failed="Sources illisibles"
          />
        </div>
        <label>
          Contact (CTC-…, pour un fait sur une personne)
          <input
            className={FIELD_CLASS}
            value={contact}
            onChange={e => setContact(e.target.value)}
            maxLength={16}
            dir="ltr"
          />
        </label>
      </div>
      <label className="block">
        Valeur
        <input
          className={FIELD_CLASS}
          value={value}
          onChange={e => setValue(e.target.value)}
          maxLength={500}
          dir="auto"
          required
        />
      </label>
      <label className="block">
        Citation de la source
        <textarea
          className={FIELD_CLASS}
          value={excerpt}
          onChange={e => setExcerpt(e.target.value)}
          maxLength={EVIDENCE_EXCERPT_MAX_CHARS}
          dir="auto"
          required
        />
      </label>
      <Button type="submit" size="sm" disabled={add.isPending}>
        Ajouter le fait
      </Button>
    </form>
  );
}
