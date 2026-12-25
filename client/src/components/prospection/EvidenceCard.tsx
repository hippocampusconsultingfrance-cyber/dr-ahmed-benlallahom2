import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  EVIDENCE_FIELD_LABELS,
  EVIDENCE_STATUS_LABELS,
} from "@shared/prospection/labels";
import {
  dateLabel,
  FIELD_CLASS,
  labelOf,
  type ProspectionOutputs,
} from "./prospectionCopy";

type Fact = ProspectionOutputs["queue"]["preview"]["facts"][number];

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
            <li
              key={fact.reference}
              className="rounded-md border border-border p-2 text-sm"
            >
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
              <div className="mt-1 flex gap-2">
                {fact.status !== "confirmed" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={confirm.isPending}
                    onClick={() =>
                      confirm.mutate({ reference: fact.reference })
                    }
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
          ))}
        </ul>
      )}
      <AddFactForm establishment={establishment} onAdded={onChanged} />
    </div>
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
        <label>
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
          maxLength={300}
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
