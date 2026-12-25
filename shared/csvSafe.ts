/**
 * A CSV file opened in a spreadsheet (audit, « Exports vers un tableur »):
 * no cell may become a formula when the file is opened. The site's
 * recruitment export protects = + - @ (server/routers/admin/recruitment.ts);
 * the robot, which writes text read on the web, needs more, so every file it
 * writes goes through these two functions:
 * - a cell whose first character could start a formula gets an apostrophe in
 *   front, which the spreadsheet reads as « text » and does not show: = + - @,
 *   the same signs in their full width or small forms (＝ ＋ － ＠, ﹦ ﹢ ﹣ ﹫),
 *   and any blank or invisible character, the tabulation, the carriage
 *   return and the line feed included, behind which a spreadsheet may still
 *   read a formula;
 * - every cell is written between quotes, the quotes inside doubled, so that
 *   a separator, a quote or a line break stays inside its cell.
 * A negative number is therefore kept as text (« '-3 »).
 */

export type CsvValue = string | number | bigint | boolean | null | undefined;

/** The separators of the files written: « ; » for a spreadsheet set to French, as the site's exports, or « , ». */
export type CsvSeparator = ";" | ",";

const FORMULA_SIGN = /^[=+\-@]$/;
/** A blank (TAB, CR, LF, spaces of every width, line and paragraph separators), a control or format character (zero width space, BOM, direction marks…). */
const BLANK_OR_INVISIBLE = /^[\s\p{Z}\p{Cc}\p{Cf}]/u;

/** Whether a spreadsheet could read this text as a formula (also used to refuse such cells on import, shared/prospection/csv.ts). */
export function startsDangerously(text: string): boolean {
  const first = text.codePointAt(0);
  if (first === undefined) return false;
  // The compatibility form brings the full width and small forms back to the sign itself.
  return (
    BLANK_OR_INVISIBLE.test(text) ||
    FORMULA_SIGN.test(String.fromCodePoint(first).normalize("NFKC"))
  );
}

/** One cell, between quotes, safe to open in a spreadsheet. */
export function csvSafeCell(value: CsvValue): string {
  const text = value === null || value === undefined ? "" : String(value);
  const kept = startsDangerously(text) ? `'${text}` : text;
  return `"${kept.replace(/"/g, '""')}"`;
}

/** One line of cells, without its line break. */
export function csvSafeRow(
  values: readonly CsvValue[],
  separator: CsvSeparator = ";"
): string {
  return values.map(csvSafeCell).join(separator);
}
