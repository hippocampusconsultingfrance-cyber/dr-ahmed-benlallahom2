import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import { downloadText, SECTION_CLASS } from "./prospectionCopy";

/**
 * Le journal chaîné et la sauvegarde de la liste d'exclusion : l'export du
 * journal finit par la tête réelle de la chaîne au moment de l'export, et
 * se fait par parties de 5 000 lignes au plus ; la tête relevée par le
 * robot à sa passe quotidienne doit se retrouver comme empreinte d'une
 * ligne du journal. La sauvegarde des exclusions ne contient que des
 * empreintes.
 */
export default function JournalSection({
  chainHead,
}: {
  chainHead: string | null;
}) {
  const [nextFromSeq, setNextFromSeq] = useState<number | null>(null);
  const journal = trpc.admin.prospection.journal.export.useMutation({
    onSuccess: file => {
      downloadText(file.filename, file.content, "text/csv;charset=utf-8");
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
      downloadText(file.filename, file.content, "text/csv;charset=utf-8");
      toast.success(
        "Sauvegarde des exclusions exportée : rangez-la hors du site, avec les autres sauvegardes."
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
        Tête de chaîne relevée par le robot :{" "}
        <span className="font-mono">{chainHead ?? "—"}</span>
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
