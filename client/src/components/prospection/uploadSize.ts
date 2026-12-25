/**
 * Le contrôle de taille d'un envoi de fichier CSV (design § 7.4). Le serveur
 * refuse un texte de plus de 600 Ko ; mais la requête part encodée en JSON,
 * où guillemets, barres obliques inverses et retours à la ligne prennent
 * plus de place, et le serveur coupe toute requête au-delà de 1 Mo
 * (express.json) avec une réponse qui n'est plus du JSON. Le navigateur
 * mesure donc la requête encodée avant de l'envoyer, sous 950 000 octets.
 */

export const UPLOAD_REQUEST_MAX_BYTES = 950_000;

export const UPLOAD_TOO_LARGE_MESSAGE =
  "Fichier trop volumineux une fois envoyé (limite du serveur : 1 Mo) : découpez-le en plusieurs fichiers";

export type UploadRequest = {
  kind: string;
  sourceReference: string | null;
  csvText: string;
  /** La confirmation du propriétaire (fichier d'oppositions portant une adresse connue comme patient). */
  override?: { confirmed: true; reason: string };
};

/** La taille, en octets, de la requête telle qu'elle partira. */
export function uploadRequestBytes(request: UploadRequest): number {
  return new TextEncoder().encode(JSON.stringify(request)).length;
}

/** Le message à montrer avant l'envoi, ou null quand la requête passe. */
export function uploadSizeRefusal(request: UploadRequest): string | null {
  return uploadRequestBytes(request) > UPLOAD_REQUEST_MAX_BYTES
    ? UPLOAD_TOO_LARGE_MESSAGE
    : null;
}

/**
 * Le message d'un envoi refusé : une requête coupée par le serveur (413) ou
 * une réponse illisible (le corps n'était pas du JSON) reçoit le même
 * message de taille ; sinon le message du serveur.
 */
export function uploadErrorMessage(error: {
  message: string;
  data?: { httpStatus?: number } | null;
}): string {
  if (error.data?.httpStatus === 413) return UPLOAD_TOO_LARGE_MESSAGE;
  if (
    /Unexpected token|is not valid JSON|JSON\.parse|Unable to transform response/i.test(
      error.message
    )
  )
    return UPLOAD_TOO_LARGE_MESSAGE;
  return error.message;
}
