// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { DOWNLOAD_URL_LIFETIME_MS, downloadTextFile } from "./fileDownload";
import { downloadJsonFile } from "./jsonFileDownload";

// D3-04 : un fichier préparé par le serveur (journal, sauvegarde des
// exclusions, réponse aux droits, export RGPD) est remis au navigateur
// par un lien attaché à la page le temps du clic, et l'adresse de son
// blob reste valable 40 s : Safari et iOS lisent parfois le blob bien
// après le clic (RES-05). Un navigateur qui ne prend pas le fichier fait
// lever une erreur, pour que rien ne soit annoncé comme fait.

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function spyDownload(url = "blob:fichier") {
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue(url);
  const revokeObjectURL = vi
    .spyOn(URL, "revokeObjectURL")
    .mockImplementation(() => {});
  const clicked: Array<{ href: string; download: string; attached: boolean }> =
    [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    clicked.push({
      href: this.href,
      download: this.download,
      attached: this.isConnected,
    });
  });
  return { createObjectURL, revokeObjectURL, clicked };
}

describe("remise d'un fichier au navigateur", () => {
  it("clique un lien attaché à la page, l'en retire, et garde l'adresse du blob 40 s", async () => {
    vi.useFakeTimers();
    const { createObjectURL, revokeObjectURL, clicked } = spyDownload();

    downloadTextFile({
      filename: "journal-prospection.csv",
      content: "rang;date\r\n",
      type: "text/csv;charset=utf-8",
    });

    expect(clicked).toEqual([
      {
        href: "blob:fichier",
        download: "journal-prospection.csv",
        attached: true,
      },
    ]);
    expect(document.querySelector("a")).toBeNull();
    const blob = createObjectURL.mock.calls[0]![0] as Blob;
    expect(blob.type).toBe("text/csv;charset=utf-8");
    expect(await blob.text()).toBe("rang;date\r\n");
    expect(DOWNLOAD_URL_LIFETIME_MS).toBe(40_000);
    vi.advanceTimersByTime(39_999);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:fichier");
  });

  it("lève une erreur quand le navigateur ne prend pas le fichier, retire le lien de la page, et libère quand même l'adresse plus tard", () => {
    vi.useFakeTimers();
    const { revokeObjectURL } = spyDownload();
    const attachedAtClick: boolean[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      attachedAtClick.push(this.isConnected);
      throw new Error("téléchargement bloqué");
    });

    expect(() =>
      downloadTextFile({
        filename: "sauvegarde.csv",
        content: "",
        type: "text/csv",
      })
    ).toThrow("téléchargement bloqué");
    // Le lien était bien dans la page au moment du clic, et n'y est plus.
    expect(attachedAtClick).toEqual([true]);
    expect(document.querySelector("a")).toBeNull();
    expect(document.body.childElementCount).toBe(0);
    vi.advanceTimersByTime(40_000);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:fichier");
  });

  it("lève une erreur quand le blob ne peut pas être créé", () => {
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      throw new Error("mémoire insuffisante");
    });

    expect(() =>
      downloadTextFile({ filename: "a.json", content: "{}", type: "x" })
    ).toThrow("mémoire insuffisante");
  });

  it("l'export JSON de l'onglet RGPD passe par le même chemin", async () => {
    vi.useFakeTimers();
    const { createObjectURL, revokeObjectURL, clicked } =
      spyDownload("blob:rgpd");

    downloadJsonFile({ filename: "donnees.json", content: '{"a":1}' });

    expect(clicked).toEqual([
      { href: "blob:rgpd", download: "donnees.json", attached: true },
    ]);
    expect((createObjectURL.mock.calls[0]![0] as Blob).type).toBe(
      "application/json"
    );
    vi.advanceTimersByTime(39_999);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:rgpd");
  });
});
