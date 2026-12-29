import type { ReactNode } from "react";
import { AdminErrorState } from "../AdminStatePanel";

/** Ce que l'onglet lit d'une requête tRPC pour montrer une liste. */
type ListQuery<T> = {
  data: T | undefined;
  error: { message: string } | null;
  isFetching?: boolean;
  refetch?: () => unknown;
};

/**
 * Une liste de l'onglet n'est montrée, avec son « Aucun … », qu'une fois
 * lue (D3-05) : pendant la lecture, une ligne « Chargement… » ; après un
 * échec, son erreur seule (avec « Réessayer »). Jamais « 0 » ni « rien à
 * faire » pour une liste qui n'a pas été lue, comme le panneau « À traiter ».
 */
export function ReadList<T>({
  query,
  loading,
  children,
}: {
  query: ListQuery<T>;
  loading: string;
  children: (data: T) => ReactNode;
}) {
  if (query.error)
    return (
      <AdminErrorState
        headingLevel={4}
        description={query.error.message}
        onRetry={query.refetch ? () => void query.refetch?.() : undefined}
        retrying={query.isFetching ?? false}
      />
    );
  if (query.data === undefined)
    return <p className="text-sm text-muted-foreground">{loading}</p>;
  return <>{children(query.data)}</>;
}

/** Le compte d'une liste dans son titre, « (N) », une fois la liste lue seulement ; rien sinon. */
export function readCount<T>(
  query: ListQuery<T>,
  count: (data: T) => number
): string {
  return query.error || query.data === undefined
    ? ""
    : ` (${count(query.data)})`;
}

/**
 * Sous une liste déroulante remplie par une requête : sa lecture en
 * cours, ou son erreur, plutôt qu'une liste vide qui laisserait croire
 * qu'il n'y a rien à choisir.
 */
export function OptionsState({
  query,
  loading,
  failed,
}: {
  query: ListQuery<unknown>;
  loading: string;
  failed: string;
}) {
  if (query.error)
    return (
      <p role="alert" className="text-sm text-red-400">
        {failed} : {query.error.message}
      </p>
    );
  if (query.data === undefined)
    return <p className="text-xs text-muted-foreground">{loading}</p>;
  return null;
}
