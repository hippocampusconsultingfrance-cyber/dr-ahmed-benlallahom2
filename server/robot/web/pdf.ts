import {
  DOCUMENT_DECOMPRESSION_LIMITS,
  inspectPdfStructure,
} from "../../documentDecompressionLimits";
import {
  PdfReaderUnavailableError,
  readPdfIsolated,
  type PdfTextReading,
} from "../../pdfExtractionSandbox";
import {
  HIDDEN_TEXT_MAX_CHARS,
  HIDDEN_TEXT_MAX_RATIO,
  HIDDEN_TEXT_RATIO_MIN_CHARS,
  imitatesExternalTag,
  withoutInvisible,
} from "./htmlVisibleText";

/**
 * Les PDF publics d'un site (EX-M3-07), derrière ROBOT_READ_PDF (éteint par
 * défaut ; décision OD-11 : les polices du lecteur se vérifient sur une
 * préversion avant de l'allumer), lus seulement par le lecteur isolé du site
 * (pdfExtractionSandbox, importé tel quel) :
 *  - structure d'abord (documentDecompressionLimits) : un fichier chiffré,
 *    à contenu actif, aux flux illisibles ou qui dépasse les limites de
 *    décompression est refusé (pdf_refused) ;
 *  - lecteur isolé indisponible : pdf_unavailable, jamais la lecture dans le
 *    processus que le site garde en secours ; une lecture sans contrôle de
 *    visibilité vaut aussi pdf_unavailable ;
 *  - le texte invisible (blanc sur blanc, minuscule, hors de la page) est
 *    mis de côté par le lecteur ; il compte comme le texte caché d'une page
 *    HTML (même seuil), et une imitation de balise écarte le fichier.
 * Les pages sont séparées par un saut de page (\f), dans l'ordre.
 */

export type PdfReader = (buffer: Buffer) => Promise<PdfTextReading>;

/** Le lecteur isolé du site, au plus pdfMaxExtractedPages pages. */
export const isolatedPdfReader: PdfReader = buffer =>
  readPdfIsolated(buffer, {
    kind: "text",
    first: DOCUMENT_DECOMPRESSION_LIMITS.pdfMaxExtractedPages,
  });

export type PdfReading =
  | { kind: "text"; text: string; hiddenChars: number; pages: number }
  | {
      kind: "discarded";
      outcome: "hidden_text" | "tag_imitation";
      hiddenChars: number;
    }
  | {
      kind: "refused";
      outcome: "pdf_disabled" | "pdf_unavailable" | "pdf_refused";
      code: string;
    };

const collapsedLength = (text: string) =>
  text.replace(/\s+/g, " ").trim().length;

/** Le texte visible d'un PDF, ou pourquoi il n'est pas gardé. */
export async function readPdfText(
  buffer: Buffer,
  options: { enabled: boolean; reader?: PdfReader }
): Promise<PdfReading> {
  if (!options.enabled)
    return { kind: "refused", outcome: "pdf_disabled", code: "pdf_disabled" };
  if (!buffer.subarray(0, 1024).toString("latin1").includes("%PDF-"))
    return { kind: "refused", outcome: "pdf_refused", code: "not_pdf" };
  try {
    const structure = inspectPdfStructure(buffer);
    if (structure.encrypted)
      return { kind: "refused", outcome: "pdf_refused", code: "encrypted" };
    if (structure.activeContent)
      return {
        kind: "refused",
        outcome: "pdf_refused",
        code: "active_content",
      };
    if (structure.unreadableObjectStreams > 0)
      return {
        kind: "refused",
        outcome: "pdf_refused",
        code: "unreadable_streams",
      };
  } catch {
    return { kind: "refused", outcome: "pdf_refused", code: "limits" };
  }
  let reading: PdfTextReading;
  try {
    reading = await (options.reader ?? isolatedPdfReader)(buffer);
  } catch (error) {
    // Pas de lecture dans le processus en secours : le robot n'a que le lecteur isolé.
    if (error instanceof PdfReaderUnavailableError)
      return {
        kind: "refused",
        outcome: "pdf_unavailable",
        code: "reader_unavailable",
      };
    return { kind: "refused", outcome: "pdf_refused", code: "reader_error" };
  }
  if (!reading.visibility)
    return {
      kind: "refused",
      outcome: "pdf_unavailable",
      code: "visibility_unchecked",
    };
  // Les caractères invisibles (étiquettes Unicode, sens de lecture, largeur nulle) sont retirés
  // et comptés comme le texte caché d'une page HTML.
  const pages = reading.pages.map(page => withoutInvisible(page.text));
  const text = pages
    .map(page => page.text.trim())
    .join("\n\f\n")
    .trim();
  const invisible = reading.visibility.invisibleText.join("\n");
  const setAside = reading.visibility.unverifiableText
    .map(item => item.text)
    .join("\n");
  const hiddenChars =
    collapsedLength(invisible) +
    pages.reduce((total, page) => total + page.invisible, 0);
  if (
    imitatesExternalTag(text) ||
    imitatesExternalTag(`${invisible}\n${setAside}`)
  )
    return { kind: "discarded", outcome: "tag_imitation", hiddenChars };
  const visibleChars = collapsedLength(text);
  if (
    hiddenChars > HIDDEN_TEXT_MAX_CHARS ||
    (hiddenChars > HIDDEN_TEXT_RATIO_MIN_CHARS &&
      hiddenChars > HIDDEN_TEXT_MAX_RATIO * (hiddenChars + visibleChars))
  )
    return { kind: "discarded", outcome: "hidden_text", hiddenChars };
  return { kind: "text", text, hiddenChars, pages: reading.pages.length };
}
