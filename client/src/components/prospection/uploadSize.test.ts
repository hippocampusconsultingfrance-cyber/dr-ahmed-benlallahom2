import { describe, expect, it } from "vitest";
import { IMPORT_CSV_MAX_BYTES } from "@shared/prospection/constants";
import {
  UPLOAD_REQUEST_MAX_BYTES,
  UPLOAD_TOO_LARGE_MESSAGE,
  uploadErrorMessage,
  uploadRequestBytes,
  uploadSizeRefusal,
} from "./uploadSize";

/**
 * Design § 7.4 : sous 600 Ko de texte, un fichier peut encore dépasser la
 * limite de 1 Mo du serveur une fois encodé en JSON (guillemets, barres
 * obliques inverses, retours à la ligne doublent de taille). Le navigateur
 * refuse alors l'envoi avec un message français, avant de l'envoyer.
 */

const request = (csvText: string) => ({
  kind: "contacts",
  sourceReference: "SRC-AAAAAAAAAAAA",
  csvText,
});

describe("taille d'un envoi de fichier CSV", () => {
  it("refuse un fichier sous 600 Ko dont la requête encodée dépasse 950 000 octets", () => {
    // Chaque ligne « "a";"b"\n » double presque de taille une fois encodée en JSON.
    const line = '"""a""";"\\b"\n';
    const csvText = line.repeat(Math.floor(590_000 / line.length));
    expect(new TextEncoder().encode(csvText).length).toBeLessThan(
      IMPORT_CSV_MAX_BYTES
    );
    expect(uploadRequestBytes(request(csvText))).toBeGreaterThan(
      UPLOAD_REQUEST_MAX_BYTES
    );
    expect(uploadSizeRefusal(request(csvText))).toBe(UPLOAD_TOO_LARGE_MESSAGE);
    expect(UPLOAD_TOO_LARGE_MESSAGE).toBe(
      "Fichier trop volumineux une fois envoyé (limite du serveur : 1 Mo) : découpez-le en plusieurs fichiers"
    );
  });

  it("laisse passer un fichier ordinaire, en comptant les octets et non les caractères", () => {
    const csvText =
      "source;établissement;email\nListe;clinique.fr;contact@clinique.fr\n".repeat(
        5_000
      );
    expect(uploadSizeRefusal(request(csvText))).toBeNull();
    expect(uploadRequestBytes(request("é"))).toBe(
      uploadRequestBytes(request("e")) + 1
    );
  });

  it("donne le même message pour une requête coupée par le serveur (413) ou une réponse illisible", () => {
    expect(
      uploadErrorMessage({
        message: "Payload Too Large",
        data: { httpStatus: 413 },
      })
    ).toBe(UPLOAD_TOO_LARGE_MESSAGE);
    expect(
      uploadErrorMessage({
        message: `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
      })
    ).toBe(UPLOAD_TOO_LARGE_MESSAGE);
    expect(
      uploadErrorMessage({
        message: "Fichier trop volumineux (600 Ko au plus) : découpez-le",
        data: { httpStatus: 400 },
      })
    ).toBe("Fichier trop volumineux (600 Ko au plus) : découpez-le");
  });
});
