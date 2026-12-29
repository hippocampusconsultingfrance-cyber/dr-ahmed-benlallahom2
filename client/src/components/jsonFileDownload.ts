import { downloadTextFile } from "./fileDownload";

/** Saves a JSON document prepared by the server (export of a person's data, RGPD-12) under its file name. */
export function downloadJsonFile(input: { filename: string; content: string }) {
  // Safari et iOS lisent parfois le blob bien après le clic : URL gardée 40 s (fileDownload.ts).
  downloadTextFile({ ...input, type: "application/json" });
}
