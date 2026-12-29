import { lazy, Suspense, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  MESSAGE_BODY_MAX_CHARS,
  MESSAGE_SUBJECT_MAX_CHARS,
} from "@shared/prospection/constants";
import { MESSAGE_STATUS_LABELS } from "@shared/prospection/labels";
import { OptionsState, ReadList } from "./ListState";
import {
  dateLabel,
  FIELD_CLASS,
  labelOf,
  SECTION_CLASS,
  type ProspectionOutputs,
} from "./prospectionCopy";

// La relecture (et ses faits) se charge à l'ouverture d'un message.
const MessageReview = lazy(() => import("./MessageReview"));
// Les faits relevés par le robot, à vérifier : chargés à la demande.
const RobotFactsToVerify = lazy(() =>
  import("./EvidenceCard").then(module => ({
    default: module.RobotFactsToVerify,
  }))
);

type QueueRow = ProspectionOutputs["queue"]["list"]["drafts"][number];
type Candidate = ProspectionOutputs["queue"]["candidates"][number];

/**
 * La file de validation (design § 7.7, ENF-24) : les brouillons à relire
 * (50 au plus, les plus anciens d'abord), les messages approuvés ou en
 * route, et la rédaction d'un premier message. Aucun message ne part sans
 * l'approbation nominative du texte affiché.
 */
export default function ValidationQueue() {
  const queue = trpc.admin.prospection.queue.list.useQuery();
  const [open, setOpen] = useState<string | null>(null);
  const [factsOpen, setFactsOpen] = useState(false);
  return (
    <section className={SECTION_CLASS} aria-labelledby="prospection-queue">
      <h3
        id="prospection-queue"
        className="text-lg font-semibold text-foreground"
      >
        File de validation
      </h3>
      {open ? (
        <Suspense
          fallback={
            <p className="text-sm text-muted-foreground">Chargement…</p>
          }
        >
          <MessageReview
            key={open}
            reference={open}
            onClose={() => setOpen(null)}
          />
        </Suspense>
      ) : null}
      <ReadList query={queue} loading="Chargement de la file de validation…">
        {data => (
          <>
            <QueueTable
              title="Brouillons à relire"
              empty="Aucun brouillon à relire."
              rows={data.drafts}
              onOpen={setOpen}
            />
            <QueueTable
              title="Approuvés et en route"
              empty="Aucun message approuvé en attente."
              rows={data.inFlight}
              onOpen={setOpen}
            />
          </>
        )}
      </ReadList>
      <DraftForm onCreated={setOpen} />
      <div className="space-y-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-expanded={factsOpen}
          onClick={() => setFactsOpen(value => !value)}
        >
          {factsOpen
            ? "Masquer les faits relevés par le robot"
            : "Faits relevés par le robot, à vérifier"}
        </Button>
        {factsOpen ? (
          <Suspense
            fallback={
              <p className="text-sm text-muted-foreground">Chargement…</p>
            }
          >
            <RobotFactsToVerify />
          </Suspense>
        ) : null}
      </div>
    </section>
  );
}

function QueueTable({
  title,
  empty,
  rows,
  onOpen,
}: {
  title: string;
  empty: string;
  rows: QueueRow[];
  onOpen: (reference: string) => void;
}) {
  return (
    <div className="space-y-1">
      <h4 className="text-sm font-semibold text-foreground">
        {title} ({rows.length})
      </h4>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y divide-border text-sm">
          {rows.map(row => (
            <li
              key={row.reference}
              className="flex flex-wrap items-center justify-between gap-2 py-1"
            >
              <span className="text-foreground">
                <span className="font-mono">{row.reference}</span> ·{" "}
                {labelOf(MESSAGE_STATUS_LABELS, row.status)} ·{" "}
                <bdi>{row.establishmentName}</bdi>
                {row.jobTitle ? (
                  <>
                    {" "}
                    · <bdi>{row.jobTitle}</bdi>
                  </>
                ) : null}{" "}
                · <bdi dir="auto">{row.subject}</bdi> ·{" "}
                {dateLabel(row.decidedAt ?? row.createdAt)}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onOpen(row.reference)}
              >
                Relire
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DraftForm({ onCreated }: { onCreated: (reference: string) => void }) {
  const utils = trpc.useUtils();
  const candidates = trpc.admin.prospection.queue.candidates.useQuery();
  const [contact, setContact] = useState("");
  const [language, setLanguage] = useState<"fr" | "en">("fr");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [evidence, setEvidence] = useState("");
  const create = trpc.admin.prospection.drafts.create.useMutation({
    onSuccess: result => {
      toast.success("Brouillon enregistré : relisez-le avant de l'approuver.");
      setSubject("");
      setBody("");
      setEvidence("");
      void utils.admin.prospection.queue.invalidate();
      onCreated(result.reference);
    },
    onError: error => toast.error(error.message),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    create.mutate({
      contact,
      language,
      subject,
      body,
      evidence: evidence
        .split(/[\s,;]+/)
        .map(value => value.trim())
        .filter(Boolean),
    });
  };
  const rows: Candidate[] = candidates.data ?? [];
  return (
    <form onSubmit={onSubmit} className="space-y-2 text-sm">
      <h4 className="font-semibold text-foreground">Rédiger un message</h4>
      <p className="text-muted-foreground">
        Texte brut de 150 mots au plus, sans lien ni promesse de résultat ;
        l'appel à l'action est « répondez à ce message ». Le pied légal et le
        lien de désinscription sont ajoutés à l'envoi.
      </p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <label className="block">
            Contact
            <select
              className={FIELD_CLASS}
              value={contact}
              onChange={e => setContact(e.target.value)}
              required
            >
              <option value="">Choisir…</option>
              {rows.map(row => (
                <option key={row.contactReference} value={row.contactReference}>
                  {row.contactReference} · {row.establishmentName} (
                  {row.jurisdiction}){row.jobTitle ? ` · ${row.jobTitle}` : ""}
                </option>
              ))}
            </select>
          </label>
          <OptionsState
            query={candidates}
            loading="Chargement des contacts…"
            failed="Contacts illisibles"
          />
        </div>
        <label>
          Langue
          <select
            className={FIELD_CLASS}
            value={language}
            onChange={e => setLanguage(e.target.value === "en" ? "en" : "fr")}
          >
            <option value="fr">Français</option>
            <option value="en">Anglais</option>
          </select>
        </label>
      </div>
      <label className="block">
        Objet
        <input
          className={FIELD_CLASS}
          value={subject}
          onChange={e => setSubject(e.target.value)}
          maxLength={MESSAGE_SUBJECT_MAX_CHARS}
          dir="auto"
          required
        />
      </label>
      <label className="block">
        Texte
        <textarea
          className={`${FIELD_CLASS} min-h-40`}
          value={body}
          onChange={e => setBody(e.target.value)}
          maxLength={MESSAGE_BODY_MAX_CHARS}
          dir="auto"
          required
        />
      </label>
      <label className="block">
        Faits cités (références EVD-…, séparées par des espaces)
        <input
          className={FIELD_CLASS}
          value={evidence}
          onChange={e => setEvidence(e.target.value)}
          dir="ltr"
        />
      </label>
      <Button type="submit" size="sm" disabled={create.isPending}>
        Enregistrer le brouillon
      </Button>
    </form>
  );
}
