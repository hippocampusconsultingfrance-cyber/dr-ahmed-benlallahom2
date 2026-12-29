/**
 * Moment où la première page ouverte est à l'écran : son fichier, chargé à la demande (React.lazy
 * dans App), est arrivé et la page est affichée. Ce qui peut attendre, comme le préchargement de la
 * fenêtre des préférences cookies sous le bandeau, part ensuite et ne dispute pas le réseau à la
 * page. L'évènement load ne convient pas : il passe avant même que le fichier de la page soit
 * demandé.
 */
let shown = false;
const waiting = new Set<() => void>();

/** Appelée par App une fois la première page affichée (FirstPageShown, dans le Suspense des routes). */
export function markFirstPageShown() {
  if (shown) return;
  shown = true;
  for (const callback of waiting) callback();
  waiting.clear();
}

/** Lance `callback` dès que la première page est affichée (aussitôt si elle l'est) ; renvoie de quoi l'annuler. */
export function whenFirstPageShown(callback: () => void) {
  if (shown) {
    callback();
    return () => {};
  }
  waiting.add(callback);
  return () => {
    waiting.delete(callback);
  };
}
