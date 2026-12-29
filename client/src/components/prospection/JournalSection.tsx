import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  handExportToBrowser,
  SECTION_CLASS,
  type ProspectionStatus,
} from "./prospectionCopy";

/** Le nombre d'exclusions d'une sauvegarde, en toutes lettres quand il n'y en a aucune. */
const exclusionCount = (rows: number) =>
  rows === 0 ? "aucune exclusion" : `${rows} exclusion${rows > 1 ? "s" : ""}`;

/**
 * Le journal chaîné et la sauvegarde de la liste d'exclusion : l'export du
 * journal finit par la tête réelle de la chaîne au moment de l'export, et
 * se fait par parties de 5 000 lignes au plus ; la tête relevée par le
 * robot à sa passe quotidienne doit se retrouver comme empreinte d'une
 * ligne du journal. Tant que le robot n'a rien relevé (jamais passé), la
 * tête affichée est la tête actuelle, lue par le site. La sauvegarde des
 * exclusions ne contient que des empreintes, et seulement les exclusions
 * inscrites : une opposition transmise que le robot n'a pas encore reprise
 * n'y est pas.
 */
export default function JournalSection({
  chainHead,
}: {
  chainHead: ProspectionStatus["robot"]["chainHead"];
}) {
  const [nextFromSeq, setNextFromSeq] = useState<number | null>(null);
  const journal = trpc.admin.prospection.journal.export.useMutation({
    onSuccess: file => {
      // La partie suivante n'est proposée qu'une fois ce fichier remis au navigateur.
      if (!handExportToBrowser(file, "text/csv;charset=utf-8")) {
        if (file.brokenAt !== null)
          toast.error(
            `Chaîne du journal rompue au rang ${file.brokenAt}. Déclenchez l'arrêt général et voyez la procédure d'exploitation.`
          );
        return;
      }
      setNextFromSeq(file.nextFromSeq);
      if (file.brokenAt === null)
        toast.success(
          file.nextFromSeq === null
            ? `Journal exporté (${file.rows} lignes), chaîne intacte.`
            : `Partie du journal exportée (${file.rows} lignes), chaîne intacte : exportez la suite.`
        );
      else
        toast.error(
          `Journal exporté : chaîne rompue au rang ${file.brokenAt}. Déclenchez l'arrêt général et voyez la procédure d'exploitation.`
        );
    },
    onError: error => toast.error(error.message),
  });
  const backup = trpc.admin.prospection.exclusions.export.useMutation({
    onSuccess: file => {
      if (!handExportToBrowser(file, "text/csv;charset=utf-8")) return;
      toast.success(
        `Sauvegarde des exclusions exportée (${exclusionCount(file.rows)}) : rangez-la hors du site, avec les autres sauvegardes. Les oppositions que le robot n'a pas encore inscrites n'y figurent pas.`
      );
    },
    onError: error => toast.error(error.message),
  });
  return (
    <section className={SECTION_CLASS} aria-label="Journal et sauvegarde">
      <h3 className="text-lg font-semibold text-foreground">
        Journal et sauvegarde
      </h3>
      <p className="text-sm text-muted-foreground">
        {chainHead === null
          ? "Tête de chaîne : "
          : chainHead.source === "live"
            ? "Tête de chaîne actuelle (le robot ne l'a pas encore relevée) : "
            : "Tête de chaîne relevée par le robot : "}
        <span className="font-mono">{chainHead?.head ?? "—"}</span>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={journal.isPending}
          onClick={() => journal.mutate({})}
        >
          Exporter le journal (CSV)
        </Button>
        {nextFromSeq !== null && (
          <Button
            variant="outline"
            disabled={journal.isPending}
            onClick={() => journal.mutate({ fromSeq: nextFromSeq })}
          >
            Exporter la suite (après le rang {nextFromSeq})
          </Button>
        )}
        <Button
          variant="outline"
          disabled={backup.isPending}
          onClick={() => backup.mutate()}
        >
          Sauvegarder la liste d'exclusion (CSV)
        </Button>
      </div>
    </section>
  );
}
