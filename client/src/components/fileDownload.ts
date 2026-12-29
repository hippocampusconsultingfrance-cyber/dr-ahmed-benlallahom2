/**
 * Délai avant de libérer l'adresse d'un fichier remis au navigateur :
 * Safari et iOS lisent parfois le blob bien après le clic (RES-05), comme
 * pour la facture et le fichier agenda.
 */
export const DOWNLOAD_URL_LIFETIME_MS = 40_000;

/**
 * Remet au navigateur un texte préparé par le serveur, à enregistrer sous
 * son nom de fichier : lien attaché à la page le temps du clic, adresse du
 * blob gardée 40 s. Lève une erreur quand le navigateur n'a pas pu prendre
 * le fichier (blob ou lien impossible à créer, clic refusé) : l'appelant
 * n'annonce alors rien comme fait (D3-04), et le lien n'est pas laissé dans
 * la page.
 */
export function downloadTextFile(input: {
  filename: string;
  content: string;
  type: string;
}): void {
  const url = URL.createObjectURL(
    new Blob([input.content], { type: input.type })
  );
  let anchor: HTMLAnchorElement | null = null;
  try {
    anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = input.filename;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    // Retiré même quand le clic lève : aucun lien du fichier ne reste dans la page.
    anchor?.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
  }
}
