import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  GAP_KIND_LABELS,
  RECONCILIATION_OUTCOME_LABELS,
} from "@shared/prospection/labels";
import { ReadList } from "./ListState";
import {
  dateLabel,
  FIELD_CLASS,
  labelOf,
  SECTION_CLASS,
  type ProspectionOutputs,
} from "./prospectionCopy";

type Run = ProspectionOutputs["reconciliation"]["list"]["runs"][number];

const ACK_REASON_MIN_CHARS = 20;

const TRIGGER_LABELS: Record<string, string> = {
  daily: "Quotidien",
  owner_request: "Demandé",
};

/**
 * Le rapprochement avec le séquenceur (design § 7.6.3) : les derniers
 * passages, leurs écarts, l'acquittement par le propriétaire des écarts
 * historiques (avec un motif) et la demande d'un nouveau passage. Après un
 * passage sans écart, le propriétaire lève l'arrêt (section « Arrêt
 * général ») : docs/robot/EXPLOITATION.md, « Rapprochement ».
 */
export default function ReconciliationSection({
  isOwner,
}: {
  isOwner: boolean;
}) {
  const utils = trpc.useUtils();
  const runs = trpc.admin.prospection.reconciliation.list.useQuery();
  const rerun = trpc.admin.prospection.reconciliation.rerun.useMutation({
    onSuccess: () => {
      toast.success(
        "Nouveau rapprochement demandé : le robot le lance à son prochain passage."
      );
      void utils.admin.prospection.reconciliation.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  return (
    <section
      className={SECTION_CLASS}
      aria-labelledby="prospection-reconciliation"
    >
      <h3
        id="prospection-reconciliation"
        className="text-lg font-semibold text-foreground"
      >
        Rapprochement avec le séquenceur
      </h3>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={rerun.isPending}
          onClick={() => rerun.mutate()}
        >
          Relancer le rapprochement
        </Button>
        {runs.data?.requestedAt ? (
          <span className="text-muted-foreground">
            Dernière demande : {dateLabel(runs.data.requestedAt)}
          </span>
        ) : null}
      </div>
      <ReadList query={runs} loading="Chargement des rapprochements…">
        {data =>
          data.runs.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Aucun rapprochement pour l'instant.
            </p>
          ) : (
            <ul className="space-y-3">
              {data.runs.map(run => (
                <RunItem key={run.reference} run={run} isOwner={isOwner} />
              ))}
            </ul>
          )
        }
      </ReadList>
    </section>
  );
}

function RunItem({ run, isOwner }: { run: Run; isOwner: boolean }) {
  const utils = trpc.useUtils();
  const [selected, setSelected] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const acknowledge =
    trpc.admin.prospection.reconciliation.acknowledge.useMutation({
      onSuccess: result => {
        toast.success(
          `${result.acknowledged} écart(s) acquitté(s) : relancez le rapprochement, puis levez l'arrêt.`
        );
        setSelected([]);
        setReason("");
        void utils.admin.prospection.reconciliation.invalidate();
      },
      onError: error => toast.error(error.message),
    });
  const open = run.gaps.filter(gap => !gap.acknowledged);
  const ackable = open.filter(gap => gap.ackable);
  return (
    <li className="rounded-md border border-border p-2 text-sm">
      <p className="text-foreground">
        <span className="font-mono">{run.reference}</span> ·{" "}
        {labelOf(TRIGGER_LABELS, run.trigger)} ·{" "}
        <strong>{labelOf(RECONCILIATION_OUTCOME_LABELS, run.outcome)}</strong> ·{" "}
        {dateLabel(run.startedAt)}
        {run.acknowledgedCount > 0
          ? ` · ${run.acknowledgedCount} écart(s) déjà acquitté(s) ignoré(s)`
          : ""}
      </p>
      {run.gaps.length > 0 ? (
        <ul className="mt-1 space-y-1">
          {run.gaps.map(gap => (
            <li key={gap.gapKey} className="flex items-start gap-2">
              {isOwner && gap.ackable && !gap.acknowledged ? (
                <input
                  type="checkbox"
                  aria-label={`Acquitter ${gap.gapKey}`}
                  checked={selected.includes(gap.gapKey)}
                  onChange={e =>
                    setSelected(keys =>
                      e.target.checked
                        ? [...keys, gap.gapKey]
                        : keys.filter(key => key !== gap.gapKey)
                    )
                  }
                />
              ) : null}
              <span className="text-muted-foreground">
                {labelOf(GAP_KIND_LABELS, gap.kind)} ·{" "}
                <span className="font-mono">{gap.entityRef}</span>
                {gap.acknowledged
                  ? " · acquitté"
                  : gap.ackable
                    ? ""
                    : " · se corrige à la source (non acquittable)"}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {isOwner && ackable.length > 0 ? (
        <div className="mt-2 space-y-1">
          <label className="block">
            Motif de l'acquittement ({ACK_REASON_MIN_CHARS} caractères au moins)
            <textarea
              className={FIELD_CLASS}
              value={reason}
              onChange={e => setReason(e.target.value)}
              minLength={ACK_REASON_MIN_CHARS}
              maxLength={500}
              required
            />
          </label>
          <Button
            type="button"
            size="sm"
            disabled={
              selected.length === 0 ||
              reason.trim().length < ACK_REASON_MIN_CHARS ||
              acknowledge.isPending
            }
            onClick={() =>
              acknowledge.mutate({
                runReference: run.reference,
                gapKeys: selected,
                reason,
              })
            }
          >
            Acquitter les écarts choisis
          </Button>
        </div>
      ) : null}
    </li>
  );
}
