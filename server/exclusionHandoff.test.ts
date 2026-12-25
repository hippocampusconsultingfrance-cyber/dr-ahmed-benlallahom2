import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SEALED_ADDRESS_MAX_LENGTH,
  SEALED_ADDRESS_PATTERN,
} from "../shared/prospection/constants";
import {
  EXCLUSION_HANDOFF_PUBLIC_KEY,
  HandoffError,
  SEALED_VALUE_MAX_CHARACTERS,
  SEALED_VALUE_MIN_BYTES,
  generateHandoffKeyPair,
  handoffPublicKeyX,
  openSealed,
  parseHandoffPrivateKey,
  sealForRobot,
} from "./exclusionHandoff";

/** The inbox CHECK of the prospection schema, as design § 5.3 writes it. */
const INBOX_CHECK_PATTERN =
  "^v1\\.[A-Za-z0-9_-]{43}\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{24,}$";

const robot = generateHandoffKeyPair();
const robotKey = parseHandoffPrivateKey(robot.privateKeyPkcs8);

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HandoffError);
    return (error as HandoffError).code;
  }
  return undefined;
}

/** The sealed text with one character of part `index` (1: key, 2: IV, 3: ciphertext and tag) changed. */
function altered(sealed: string, index: 1 | 2 | 3, at = 0): string {
  const parts = sealed.split(".");
  const part = parts[index]!;
  const position = at < 0 ? part.length + at : at;
  const replacement = part[position] === "A" ? "B" : "A";
  parts[index] =
    part.slice(0, position) + replacement + part.slice(position + 1);
  return parts.join(".");
}

describe("transmission scellée site → robot (server/exclusionHandoff.ts)", () => {
  it("rouvre, avec la clé privée du robot, ce qu’elle a scellé pour sa clé publique", () => {
    for (const [scope, value] of [
      ["email", "Prenom.Nom@Clinique-Exemple.fr"],
      ["email", "équipe@exemple.fr"],
      ["domain", "clinique-exemple.fr"],
    ] as const) {
      const sealed = sealForRobot({ scope, value }, robot.publicKeyX);
      expect(openSealed({ sealed, scope }, robotKey)).toBe(value);
    }
  });

  it("écrit un texte que la contrainte CHECK de la boîte de réception accepte, jusqu’à la plus longue valeur", () => {
    expect(SEALED_ADDRESS_PATTERN).toBe(INBOX_CHECK_PATTERN);
    const check = new RegExp(INBOX_CHECK_PATTERN);
    for (const value of [
      "a@b.fr",
      "x".repeat(SEALED_VALUE_MAX_CHARACTERS),
      "é".repeat(256),
      // The shortest value accepted: 2 bytes give the 24 characters the CHECK wants.
      "ab",
      "é",
    ]) {
      const sealed = sealForRobot({ scope: "email", value }, robot.publicKeyX);
      expect(sealed).toMatch(check);
      expect(sealed.length).toBeLessThanOrEqual(SEALED_ADDRESS_MAX_LENGTH);
      expect(openSealed({ sealed, scope: "email" }, robotKey)).toBe(value);
    }
    expect(SEALED_VALUE_MIN_BYTES).toBe(2);
  });

  it("ne scelle jamais deux fois de la même façon (clé éphémère et IV neufs) et ne laisse pas voir l’adresse", () => {
    const value = "contact@clinique-exemple.fr";
    const first = sealForRobot({ scope: "email", value }, robot.publicKeyX);
    const second = sealForRobot({ scope: "email", value }, robot.publicKeyX);
    expect(first).not.toBe(second);
    expect(first.split(".")[1]).not.toBe(second.split(".")[1]);
    expect(first.split(".")[2]).not.toBe(second.split(".")[2]);
    for (const sealed of [first, second]) {
      expect(sealed).not.toContain("clinique");
      expect(
        Buffer.from(sealed.split(".")[3]!, "base64url").toString("latin1")
      ).not.toContain("clinique");
    }
  });

  it("refuse un texte altéré : clé éphémère, IV, chiffré ou étiquette", () => {
    const sealed = sealForRobot(
      { scope: "email", value: "accueil@exemple.fr" },
      robot.publicKeyX
    );
    for (const [index, at] of [
      [1, 0],
      [1, 20],
      [2, 0],
      [2, 8],
      [3, 0],
      [3, 5],
      [3, -3],
    ] as const) {
      expect(
        codeOf(() =>
          openSealed(
            { sealed: altered(sealed, index, at), scope: "email" },
            robotKey
          )
        ),
        `part ${index}, character ${at}`
      ).toMatch(/^handoff_(?:unreadable|sealed_invalid)$/);
    }
    // The last character of a base64url part also carries bits past the last byte.
    expect(
      codeOf(() =>
        openSealed({ sealed: altered(sealed, 2, -1), scope: "email" }, robotKey)
      )
    ).toMatch(/^handoff_(?:unreadable|sealed_invalid)$/);
    expect(
      codeOf(() =>
        openSealed(
          { sealed: sealed.replace(/^v1\./, "v2."), scope: "email" },
          robotKey
        )
      )
    ).toBe("handoff_sealed_invalid");
    expect(
      codeOf(() =>
        openSealed({ sealed: sealed.slice(0, -4), scope: "email" }, robotKey)
      )
    ).toMatch(/^handoff_(?:unreadable|sealed_invalid)$/);
  });

  it("refuse une autre clé privée que celle du robot", () => {
    const sealed = sealForRobot(
      { scope: "email", value: "accueil@exemple.fr" },
      robot.publicKeyX
    );
    const other = parseHandoffPrivateKey(
      generateHandoffKeyPair().privateKeyPkcs8
    );
    expect(codeOf(() => openSealed({ sealed, scope: "email" }, other))).toBe(
      "handoff_unreadable"
    );
  });

  it("lie la portée au chiffré (données authentifiées) : une adresse scellée ne s’ouvre pas comme un domaine, ni l’inverse", () => {
    const email = sealForRobot(
      { scope: "email", value: "exemple.fr" },
      robot.publicKeyX
    );
    const domain = sealForRobot(
      { scope: "domain", value: "exemple.fr" },
      robot.publicKeyX
    );
    expect(
      codeOf(() => openSealed({ sealed: email, scope: "domain" }, robotKey))
    ).toBe("handoff_unreadable");
    expect(
      codeOf(() => openSealed({ sealed: domain, scope: "email" }, robotKey))
    ).toBe("handoff_unreadable");
    expect(
      codeOf(() =>
        openSealed(
          { sealed: email, scope: "phone" as unknown as "email" },
          robotKey
        )
      )
    ).toBe("handoff_scope_invalid");
  });

  it("ne scelle rien tant qu’aucune clé publique n’est inscrite, et refuse une valeur vide, d’un seul octet ou trop longue", () => {
    expect(
      codeOf(() => sealForRobot({ scope: "email", value: "a@b.fr" }, null))
    ).toBe("handoff_not_configured");
    for (const value of [
      "",
      "   ",
      // One byte would give a sealed text of 23 characters, which the CHECK refuses.
      "a",
      "x".repeat(SEALED_VALUE_MAX_CHARACTERS + 1),
      // 300 characters, but 600 bytes once in UTF-8.
      "é".repeat(300),
    ])
      expect(
        codeOf(() => sealForRobot({ scope: "email", value }, robot.publicKeyX))
      ).toBe("handoff_value_invalid");
    for (const publicKeyX of [
      "",
      "pas-une-cle",
      robot.publicKeyX.slice(1),
      `${robot.publicKeyX}A`,
    ])
      expect(
        codeOf(() =>
          sealForRobot({ scope: "email", value: "a@b.fr" }, publicKeyX)
        )
      ).toBe("handoff_public_key_invalid");
  });

  it("lit la clé privée PKCS#8 X25519 et en tire la clé publique inscrite ; refuse toute autre clé", () => {
    expect(handoffPublicKeyX(robotKey)).toBe(robot.publicKeyX);
    expect(robot.publicKeyX).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const ed25519 = generateKeyPairSync("ed25519")
      .privateKey.export({ format: "der", type: "pkcs8" })
      .toString("base64");
    for (const value of [
      "",
      "pas du base64 !",
      Buffer.from("not a key").toString("base64"),
      ed25519,
    ])
      expect(
        codeOf(() => parseHandoffPrivateKey(value)),
        value
      ).toBe("handoff_private_key_invalid");
    const publicKey = createPublicKey(robotKey);
    expect(
      codeOf(() =>
        openSealed(
          {
            sealed: sealForRobot(
              { scope: "email", value: "a@b.fr" },
              robot.publicKeyX
            ),
            scope: "email",
          },
          publicKey
        )
      )
    ).toBe("handoff_private_key_invalid");
  });

  it("garde une clé publique inscrite nulle ou valide (le propriétaire l’inscrit par une PR, OD-25)", () => {
    if (EXCLUSION_HANDOFF_PUBLIC_KEY === null) {
      expect(
        codeOf(() => sealForRobot({ scope: "email", value: "a@b.fr" }))
      ).toBe("handoff_not_configured");
    } else {
      expect(EXCLUSION_HANDOFF_PUBLIC_KEY).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(sealForRobot({ scope: "email", value: "a@b.fr" })).toMatch(
        new RegExp(INBOX_CHECK_PATTERN)
      );
    }
  });

  it("ne met jamais l’adresse, la clé ou le texte scellé dans le message d’erreur", () => {
    const value = "secret.person@exemple.fr";
    const sealed = sealForRobot({ scope: "email", value }, robot.publicKeyX);
    const other = parseHandoffPrivateKey(
      generateHandoffKeyPair().privateKeyPkcs8
    );
    try {
      openSealed({ sealed, scope: "email" }, other);
      expect.unreachable();
    } catch (error) {
      const text = `${(error as Error).message} ${String((error as Error).stack)}`;
      expect(text).not.toContain(value);
      expect(text).not.toContain(sealed);
      expect(text).not.toContain(robot.privateKeyPkcs8);
    }
  });
});
