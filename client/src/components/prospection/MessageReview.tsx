import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  MESSAGE_BODY_MAX_CHARS,
  MESSAGE_SUBJECT_MAX_CHARS,
} from "@shared/prospection/constants";
import {
  MESSAGE_STATUS_LABELS,
  REJECTION_REASON_LABELS,
} from "@shared/prospection/labels";
import EvidenceCard from "./EvidenceCard";
import { dateLabel, FIELD_CLASS, labelOf } from "./prospectionCopy";

const REJECTION_OPTIONS = Object.entries(REJECTION_REASON_LABELS);

/**
 * Relire un message (design § 7.7) : le texte enregistré, le texte tel
 * qu'il partira (pied compris), les contrôles, les faits et la règle pays.
 * Le destinataire n'est montré que par sa référence : l'approbation lie
 * l'adresse vérifiée du contact, jamais une adresse saisie. L'empreinte
 * du texte affiché accompagne chaque geste : un texte changé entre-temps
 * est refusé (« Le texte a changé depuis son affichage »).
 */
export default function MessageReview({
  reference,
  onClose,
}: {
  reference: string;
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const preview = trpc.admin.prospection.queue.preview.useQuery({ reference });
  const [editing, setEditing] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [reason, setReason] = useState("");
  const data = preview.data;
  useEffect(() => {
    if (data && !editing) {
      setSubject(data.subject);
      setBody(data.body);
    }
  }, [data, editing]);
  const refresh = () => {
    void utils.admin.prospection.queue.invalidate();
    void utils.admin.prospection.attention.invalidate();
  };
  const onError = (error: { message: string }) => {
    toast.error(error.message);
    refresh();
  };
  const correct = trpc.admin.prospection.drafts.correct.useMutation({
    onSuccess: () => {
      toast.success(
        "Correction enregistrée : relisez le texte avant de l'approuver."
      );
      setEditing(false);
      refresh();
    },
    onError,
  });
  const approve = trpc.admin.prospection.approve.useMutation({
    onSuccess: () => {
      toast.success(
        "Message approuvé : le robot le transmettra au séquenceur."
      );
      refresh();
    },
    onError,
  });
  const reject = trpc.admin.prospection.reject.useMutation({
    onSuccess: () => {
      toast.success("Brouillon rejeté.");
      refresh();
      onClose();
    },
    onError,
  });
  const exclude = trpc.admin.prospection.contacts.exclude.useMutation({
    onSuccess: result => {
      toast.success(
        `Contact transmis au robot pour exclusion (${result.cancelled} message(s) annulé(s)).`
      );
      refresh();
      onClose();
    },
    onError,
  });
  if (preview.isLoading)
    return <p className="text-sm text-muted-foreground">Chargement…</p>;
  if (preview.error || !data)
    return (
      <p role="alert" className="text-sm text-red-400">
        {preview.error?.message ?? "Message introuvable."}
      </p>
    );
  const draft = data.status === "draft";
  const blocked = data.checks.length > 0 || data.knownClient;
  return (
    <article className="space-y-3 rounded-md border border-border p-3">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="font-semibold text-foreground">
          <span className="font-mono">{data.reference}</span> ·{" "}
          {labelOf(MESSAGE_STATUS_LABELS, data.status)}
          {data.correctedByValidator ? " · corrigé par le validateur" : ""}
        </h4>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Fermer
        </Button>
      </header>
      <p className="text-sm text-foreground">
        {data.recipient.label}
        {data.recipient.jobTitle ? (
          <>
            {" "}
            · <bdi>{data.recipient.jobTitle}</bdi>
          </>
        ) : null}{" "}
        · <bdi>{data.establishment.name}</bdi> (
        <span className="font-mono">{data.establishment.reference}</span>)
      </p>
      <p className="text-sm text-muted-foreground">
        Règle pays {data.countryRule.jurisdiction} v{data.countryRule.version}
        {data.countryRule.current ? " (en vigueur)" : " (remplacée)"} · pied{" "}
        {data.footerVersion}
        {data.footerCurrent ? "" : " (ancienne version)"} · source :{" "}
        <bdi>{data.source.label ?? "—"}</bdi>
      </p>
      {data.knownClient ? (
        <p role="alert" className="text-sm text-red-400">
          Établissement déjà client (mission déposée depuis moins d'un an) :
          aucune séquence de prospection.
        </p>
      ) : null}
      {data.checks.length > 0 ? (
        <div role="alert" className="text-sm text-red-400">
          <p>Contrôles à corriger avant l'approbation :</p>
          <ul className="list-disc pl-5">
            {data.checks.map(check => (
              <li key={check.code}>{check.label}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {editing ? (
        <div className="space-y-2">
          <label className="block text-sm">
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
          <label className="block text-sm">
            Texte (sans le pied, ajouté à l'envoi)
            <textarea
              className={`${FIELD_CLASS} min-h-48`}
              value={body}
              onChange={e => setBody(e.target.value)}
              maxLength={MESSAGE_BODY_MAX_CHARS}
              dir="auto"
              required
            />
          </label>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              disabled={correct.isPending}
              onClick={() =>
                correct.mutate({
                  reference,
                  bodySha256: data.bodySha256,
                  subject,
                  body,
                })
              }
            >
              Enregistrer la correction
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setEditing(false)}
            >
              Annuler
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <p className="text-sm font-semibold text-foreground">
            Message tel qu'il partira
          </p>
          <pre
            dir="auto"
            className="whitespace-pre-wrap rounded-md bg-muted p-2 text-sm text-foreground"
          >
            {`Objet : ${data.outgoing?.subject ?? data.subject}\n\n${data.outgoing?.text ?? data.body}`}
          </pre>
          <p className="break-all font-mono text-xs text-muted-foreground">
            Empreinte du texte : {data.bodySha256}
          </p>
        </div>
      )}
      {data.approval ? (
        <p className="text-sm text-muted-foreground">
          Approuvé par <bdi>{data.approval.approvedBy}</bdi> le{" "}
          {dateLabel(data.approval.approvedAt)} · empreinte du destinataire{" "}
          <span className="font-mono">
            {data.approval.recipientFingerprint.slice(0, 12)}…
          </span>{" "}
          · transmis le {dateLabel(data.pushedAt)} · envoyé le{" "}
          {dateLabel(data.sentAt)}
        </p>
      ) : null}
      {draft ? (
        <div className="flex flex-wrap items-end gap-2">
          {!editing ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setEditing(true)}
            >
              Corriger
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={editing || blocked || approve.isPending}
            onClick={() =>
              approve.mutate({
                reference,
                bodySha256: data.bodySha256,
                ...(data.outgoingSha256
                  ? { outgoingSha256: data.outgoingSha256 }
                  : {}),
              })
            }
          >
            Approuver ce texte
          </Button>
          <label className="text-sm">
            Motif du rejet
            <select
              className={FIELD_CLASS}
              value={reason}
              onChange={e => setReason(e.target.value)}
            >
              <option value="">Choisir…</option>
              {REJECTION_OPTIONS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={reason === "" || reject.isPending}
            onClick={() =>
              reject.mutate({
                reference,
                reason: reason as Parameters<typeof reject.mutate>[0]["reason"],
              })
            }
          >
            Rejeter
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={exclude.isPending}
            onClick={() => {
              if (
                window.confirm(
                  "Exclure ce contact ? Son adresse sera inscrite dans la liste d'exclusion et ses brouillons annulés."
                )
              )
                exclude.mutate({ contact: data.recipient.contactReference });
            }}
          >
            Exclure ce contact
          </Button>
        </div>
      ) : null}
      <EvidenceCard
        establishment={data.establishment.reference}
        facts={data.facts}
        onChanged={() => void preview.refetch()}
      />
    </article>
  );
}
