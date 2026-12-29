import { lazy, Suspense } from "react";
import { trpc } from "@/lib/trpc";
import { robotPresence } from "@shared/prospection/robotPresence";
import PublicContentSkeleton from "./PublicContentSkeleton";
import { AdminErrorState } from "./AdminStatePanel";

// Chaque section est son propre fichier chargé à la demande (30 Ko au plus,
// PERFORMANCE_BUDGET.md) : l'onglet lui-même reste une coquille légère.
const ControlSection = lazy(() => import("./prospection/ControlSection"));
const CountriesSection = lazy(() => import("./prospection/CountriesSection"));
const OppositionsSection = lazy(
  () => import("./prospection/OppositionsSection")
);
const RightsSection = lazy(() => import("./prospection/RightsSection"));
const SourcesImportsSection = lazy(
  () => import("./prospection/SourcesImportsSection")
);
const JournalSection = lazy(() => import("./prospection/JournalSection"));
const ValidationQueue = lazy(() => import("./prospection/ValidationQueue"));
const ReconciliationSection = lazy(
  () => import("./prospection/ReconciliationSection")
);

/**
 * L'onglet « Prospection » (design § 8.2) : arrêt général, plafonds et
 * réglages, file de validation des messages, rapprochement avec le
 * séquenceur, pays, oppositions (dont celles reçues par le site), droits
 * des personnes, sources et imports CSV contrôlés, journal et sauvegarde
 * des exclusions. `reference` : l'alerte ou la demande que l'adresse nomme.
 */
export default function ProspectionTab({ reference }: { reference: string }) {
  const status = trpc.admin.prospection.status.useQuery();
  if (status.isLoading)
    return <PublicContentSkeleton label="Chargement de la prospection" />;
  if (status.error)
    return (
      <AdminErrorState
        title="État de la prospection illisible"
        description={status.error.message}
        onRetry={() => void status.refetch()}
        retrying={status.isFetching}
      />
    );
  if (!status.data || !status.data.installed)
    return (
      <section className="rounded-xl border border-border bg-card p-6">
        <h2 className="text-xl font-semibold text-foreground">Prospection</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Le module de prospection n'est pas installé sur cette base
          (docs/robot/EXPLOITATION.md, « Base du robot »).
        </p>
      </section>
    );
  const data = status.data;
  const robotNeverSeen = robotPresence(data.robot) === "never_seen";
  return (
    <div className="space-y-6">
      <h2 className="text-xl font-semibold text-foreground">Prospection</h2>
      <Suspense
        fallback={<PublicContentSkeleton label="Chargement de la section" />}
      >
        <ControlSection status={data} reference={reference} />
        <ValidationQueue />
        <ReconciliationSection isOwner={data.isOwner} />
        <CountriesSection isOwner={data.isOwner} />
        <OppositionsSection
          isOwner={data.isOwner}
          reference={reference}
          robotNeverSeen={robotNeverSeen}
        />
        <RightsSection isOwner={data.isOwner} />
        <SourcesImportsSection isOwner={data.isOwner} />
        <JournalSection chainHead={data.robot.chainHead} />
      </Suspense>
    </div>
  );
}
