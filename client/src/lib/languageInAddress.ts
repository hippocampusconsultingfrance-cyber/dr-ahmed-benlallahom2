import {
  setLanguageParameter,
  withLanguageParameter,
  type UserLanguage,
} from "@/contexts/userPreferences";

/** Liens réécrits, et leur adresse d'origine : tenus d'un choix de langue à l'autre. */
const rewrittenLinks = new WeakMap<Element, { from: string; to: string }>();

/**
 * Fait suivre la langue choisie de page en page quand le navigateur ne laisse rien mémoriser au site
 * (stockage bloqué ou plein, PUB-5). Les liens du site rechargent la page, qui revenait en français à
 * chaque clic du menu : l'adresse garde donc ?lang=, remis après chaque changement de page sans
 * rechargement (pushState et replaceState de wouter, Retour et Avance), et un lien interne le reçoit
 * quand il est suivi (clic, clic du milieu, menu contextuel pour un nouvel onglet), avant que le
 * navigateur ne lise son adresse. Un lien déjà réécrit pour une autre langue reprend son adresse
 * d'origine. Renvoie de quoi arrêter.
 */
export function carryLanguageInAddress(language: UserLanguage) {
  const keepInAddress = () => {
    const address = setLanguageParameter(window.location.href, language);
    if (address) window.history.replaceState(window.history.state, "", address);
  };
  const followLink = (event: Event) => {
    const anchor =
      event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!anchor || anchor.hasAttribute("download")) return;
    const current = anchor.getAttribute("href") ?? "";
    const previous = rewrittenLinks.get(anchor);
    const from = previous?.to === current ? previous.from : current;
    const to = withLanguageParameter(from, window.location.href, language);
    if (!to) return;
    rewrittenLinks.set(anchor, { from, to });
    if (to !== current) anchor.setAttribute("href", to);
  };
  const navigations = ["pushState", "replaceState", "popstate"];
  const follows = ["click", "auxclick", "contextmenu"];

  keepInAddress();
  for (const type of navigations) window.addEventListener(type, keepInAddress);
  for (const type of follows) document.addEventListener(type, followLink, true);
  return () => {
    for (const type of navigations)
      window.removeEventListener(type, keepInAddress);
    for (const type of follows)
      document.removeEventListener(type, followLink, true);
  };
}
