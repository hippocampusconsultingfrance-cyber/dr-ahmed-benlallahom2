import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  IMPORT_CSV_MAX_BYTES,
  IMPORT_KINDS,
  SOURCE_KINDS,
  type ImportKind,
  type SourceKind,
} from "@shared/prospection/constants";
import {
  importRefusalLabel,
  importsRobotAbsentNotice,
  PATIENT_REFUSAL_PREFIX,
} from "@shared/prospection/labels";
import { OptionsState, ReadList } from "./ListState";
import {
  EMPTY_OVERRIDE,
  overrideInput,
  overrideReady,
  OwnerOverrideFields,
  type OverrideDraft,
} from "./OwnerOverrideFields";
import {
  dateLabel,
  FIELD_CLASS,
  IMPORT_KIND_LABELS,
  IMPORT_STATUS_LABELS,
  labelOf,
  SECTION_CLASS,
  SOURCE_KIND_LABELS,
} from "./prospectionCopy";
import { uploadErrorMessage, uploadSizeRefusal } from "./uploadSize";

function AddSource() {
  const utils = trpc.useUtils();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<SourceKind>("official_list");
  const [publicLabel, setPublicLabel] = useState("");
  const [licenseTerms, setLicenseTerms] = useState("");
  const add = trpc.admin.prospection.sources.add.useMutation({
    onSuccess: result => {
      toast.success(
        `Source ${result.reference} enregistrée. Vérifiez ses conditions avant tout import.`
      );
      setName("");
      setPublicLabel("");
      setLicenseTerms("");
      void utils.admin.prospection.sources.list.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    add.mutate({ name, kind, publicLabel, licenseTerms });
  };
  return (
    <form onSubmit={onSubmit} className="space-y-2">
      <h4 className="font-medium text-foreground">Nouvelle source</h4>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <label className="text-sm">
          Nom
          <input
            className={FIELD_CLASS}
            value={name}
            onChange={event => setName(event.target.value)}
            minLength={2}
            maxLength={120}
            required
          />
        </label>
        <label className="text-sm">
          Type
          <select
            className={FIELD_CLASS}
            value={kind}
            onChange={event => setKind(event.target.value as SourceKind)}
          >
            {SOURCE_KINDS.map(option => (
              <option key={option} value={option}>
                {SOURCE_KIND_LABELS[option]}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Libellé montré aux personnes (provenance)
          <input
            className={FIELD_CLASS}
            value={publicLabel}
            onChange={event => setPublicLabel(event.target.value)}
            minLength={2}
            maxLength={200}
            required
          />
        </label>
      </div>
      <label className="block text-sm">
        Conditions d'utilisation de la source
        <textarea
          className={FIELD_CLASS}
          value={licenseTerms}
          onChange={event => setLicenseTerms(event.target.value)}
          minLength={2}
          maxLength={2000}
          required
        />
      </label>
      <Button type="submit" disabled={add.isPending}>
        Enregistrer la source
      </Button>
    </form>
  );
}

function Sources() {
  const utils = trpc.useUtils();
  const sources = trpc.admin.prospection.sources.list.useQuery();
  const review = trpc.admin.prospection.sources.verifyTerms.useMutation({
    onSuccess: () => {
      toast.success("Conditions de la source mises à jour.");
      void utils.admin.prospection.sources.list.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  // « Conditions vérifiées » n'est à portée qu'une fois les conditions enregistrées affichées.
  return (
    <ReadList query={sources} loading="Chargement des sources…">
      {rows =>
        rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Aucune source enregistrée.
          </p>
        ) : (
          <ul className="space-y-2">
            {rows.map(source => (
              <li
                key={source.reference}
                className="space-y-1 rounded-md border border-border p-2 text-sm"
              >
                <p className="text-foreground">
                  <span className="font-mono">{source.reference}</span> ·{" "}
                  {source.name} · {labelOf(SOURCE_KIND_LABELS, source.kind)} ·{" "}
                  {source.termsOk
                    ? `conditions vérifiées le ${dateLabel(source.termsReviewedAt)}`
                    : "conditions à vérifier"}
                </p>
                <p className="text-muted-foreground">
                  Libellé montré aux personnes (provenance) :{" "}
                  {source.publicLabel}
                </p>
                <details>
                  <summary className="cursor-pointer text-foreground">
                    Conditions enregistrées
                  </summary>
                  <div className="mt-1 space-y-2">
                    <p className="whitespace-pre-wrap text-muted-foreground">
                      {source.licenseTerms}
                    </p>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={review.isPending}
                      onClick={() =>
                        review.mutate({
                          reference: source.reference,
                          termsOk: !source.termsOk,
                        })
                      }
                    >
                      {source.termsOk
                        ? "Retirer la vérification"
                        : "Conditions vérifiées"}
                    </Button>
                  </div>
                </details>
              </li>
            ))}
          </ul>
        )
      }
    </ReadList>
  );
}

function UploadCsv({ isOwner }: { isOwner: boolean }) {
  const utils = trpc.useUtils();
  const sources = trpc.admin.prospection.sources.list.useQuery();
  // L'état du robot vient avec la liste des fichiers (même requête que la liste ci-dessous).
  const robot = trpc.admin.prospection.imports.list.useQuery().data?.robot;
  const [kind, setKind] = useState<ImportKind>("establishments");
  const [sourceReference, setSourceReference] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Un fichier d'oppositions portant une adresse connue comme patient : la confirmation du propriétaire.
  const [patient, setPatient] = useState(false);
  const [override, setOverride] = useState<OverrideDraft>(EMPTY_OVERRIDE);
  const resetPatient = () => {
    setPatient(false);
    setOverride(EMPTY_OVERRIDE);
  };
  const upload = trpc.admin.prospection.imports.upload.useMutation({
    onSuccess: result => {
      toast.success(
        `Fichier ${result.reference} déposé : le robot le contrôle et le traite à son prochain passage.`
      );
      setFile(null);
      setProblem(null);
      resetPatient();
      void utils.admin.prospection.imports.list.invalidate();
    },
    onError: error => {
      if (
        kind === "oppositions" &&
        error.message.startsWith(PATIENT_REFUSAL_PREFIX)
      )
        setPatient(true);
      setProblem(uploadErrorMessage(error));
    },
  });
  const needsSource = kind !== "exclusion_backup";
  // Un fichier de données n'est déposé que si le robot est en service : le dire avant l'envoi.
  const robotAbsent =
    needsSource && robot !== undefined && robot.presence !== "alive"
      ? { presence: robot.presence, since: robot.since }
      : null;
  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setProblem(null);
    if (!file) return;
    const bytes = await file.arrayBuffer();
    let csvText: string;
    try {
      // Un octet qui n'est pas de l'UTF-8 (Windows-1252 d'Excel) : refusé ici, plutôt que lu avec des caractères de remplacement (U+FFFD).
      csvText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      setProblem(importRefusalLabel("csv_not_utf8"));
      return;
    }
    if (new TextEncoder().encode(csvText).length > IMPORT_CSV_MAX_BYTES) {
      setProblem(importRefusalLabel("csv_too_large"));
      return;
    }
    const request = {
      kind,
      sourceReference: needsSource ? sourceReference || null : null,
      csvText,
      override: patient ? overrideInput(override) : undefined,
    };
    const tooLarge = uploadSizeRefusal(request);
    if (tooLarge) {
      setProblem(tooLarge);
      return;
    }
    upload.mutate(request);
  };
  return (
    <form onSubmit={event => void onSubmit(event)} className="space-y-2">
      <h4 className="font-medium text-foreground">
        Importer un fichier CSV contrôlé
      </h4>
      <p className="text-sm text-muted-foreground">
        Fichier en UTF-8 (dans Excel : « CSV UTF-8 »), séparateur point-virgule
        (ou virgule), première ligne d'en-têtes, 600 Ko au plus. Les
        établissements, contacts et oppositions ne sont acceptés que si le robot
        est en service. Chaque ligne nomme sa source (colonne « source ») ; une
        source dont les conditions ne sont pas vérifiées, ou dont le nom évoque
        des candidats, des CV ou LinkedIn, est refusée. Les établissements et
        les contacts n'entrent que pendant la fenêtre de collecte, hors arrêt
        général. Une adresse connue comme patient n'est jamais importée comme
        contact ; dans un fichier d'oppositions, seul le propriétaire peut la
        déposer.
      </p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <label className="text-sm">
          Contenu
          <select
            className={FIELD_CLASS}
            value={kind}
            onChange={event => {
              setKind(event.target.value as ImportKind);
              resetPatient();
            }}
          >
            {IMPORT_KINDS.map(option => (
              <option key={option} value={option}>
                {IMPORT_KIND_LABELS[option]}
              </option>
            ))}
          </select>
        </label>
        {needsSource && (
          <div>
            <label className="block text-sm">
              Source
              <select
                className={FIELD_CLASS}
                value={sourceReference}
                onChange={event => setSourceReference(event.target.value)}
                required
              >
                <option value="">Choisir une source</option>
                {(sources.data ?? []).map(source => (
                  <option key={source.reference} value={source.reference}>
                    {source.name}
                    {source.termsOk ? "" : " (conditions à vérifier)"}
                  </option>
                ))}
              </select>
            </label>
            <OptionsState
              query={sources}
              loading="Chargement des sources…"
              failed="Sources illisibles"
            />
          </div>
        )}
        <label className="text-sm">
          Fichier
          <input
            className={FIELD_CLASS}
            type="file"
            accept=".csv,text/csv"
            onChange={event => {
              setFile(event.target.files?.[0] ?? null);
              setProblem(null);
              resetPatient();
            }}
            required
          />
        </label>
      </div>
      {robotAbsent && (
        <p role="status" className="text-sm text-red-400">
          {importsRobotAbsentNotice(robotAbsent.presence, robotAbsent.since)}
        </p>
      )}
      {problem && (
        <p role="alert" className="text-sm text-red-400">
          {problem}
        </p>
      )}
      {patient && (
        <OwnerOverrideFields
          isOwner={isOwner}
          notice="Ce fichier d'oppositions contient des adresses aussi connues comme patient. Seul le propriétaire peut le déposer, en confirmant qu'il s'agit d'adresses professionnelles ; sinon, retirez ces lignes."
          confirmLabel="Je confirme qu'il s'agit d'adresses professionnelles et que ces personnes s'opposent à la prospection"
          draft={override}
          onChange={setOverride}
        />
      )}
      <Button
        type="submit"
        disabled={
          !file ||
          upload.isPending ||
          robotAbsent !== null ||
          (needsSource && !sourceReference) ||
          (patient && !overrideReady(isOwner, override))
        }
      >
        Envoyer le fichier
      </Button>
    </form>
  );
}

/** Un dépôt annulé depuis l'onglet (refusal_summary { import_cancelled: 1 }). */
const isCancelled = (file: { refusalSummary: Record<string, number> }) =>
  Object.hasOwn(file.refusalSummary, "import_cancelled");

function Imports() {
  const utils = trpc.useUtils();
  const imports = trpc.admin.prospection.imports.list.useQuery();
  const cancel = trpc.admin.prospection.imports.cancel.useMutation({
    onSuccess: (_result, input) => {
      toast.success(
        `Dépôt ${input.reference} annulé : le texte du fichier est effacé, rien n'a été importé.`
      );
      void utils.admin.prospection.imports.list.invalidate();
    },
    onError: error => {
      toast.error(error.message);
      void utils.admin.prospection.imports.list.invalidate();
    },
  });
  return (
    <ReadList query={imports} loading="Chargement des fichiers déposés…">
      {data =>
        data.files.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucun fichier déposé.</p>
        ) : (
          <ul className="space-y-2">
            {data.files.map(file => (
              <li
                key={file.reference}
                className="rounded-md border border-border p-2 text-sm"
              >
                <p className="text-foreground">
                  <span className="font-mono">{file.reference}</span> ·{" "}
                  {labelOf(IMPORT_KIND_LABELS, file.kind)} ·{" "}
                  {isCancelled(file)
                    ? "Annulé"
                    : labelOf(IMPORT_STATUS_LABELS, file.status)}
                  {file.source ? ` · ${file.source}` : ""} · déposé le{" "}
                  {dateLabel(file.uploadedAt)}
                </p>
                {isCancelled(file) ? (
                  <p className="text-muted-foreground">
                    Dépôt annulé le {dateLabel(file.processedAt)} : texte du
                    fichier effacé, rien n'a été importé.
                  </p>
                ) : (
                  <>
                    {file.processedAt && (
                      <p className="text-muted-foreground">
                        {file.rowCount ?? 0} ligne(s), {file.acceptedCount ?? 0}{" "}
                        acceptée(s), {file.refusedCount ?? 0} refusée(s)
                      </p>
                    )}
                    {Object.keys(file.refusalSummary).length > 0 && (
                      <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                        {Object.entries(file.refusalSummary).map(
                          ([code, count]) => (
                            <li key={code}>
                              {importRefusalLabel(code)} : {count}
                            </li>
                          )
                        )}
                      </ul>
                    )}
                  </>
                )}
                {file.status === "uploaded" && (
                  <Button
                    className="mt-1"
                    size="sm"
                    variant="outline"
                    disabled={cancel.isPending}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Annuler le dépôt ${file.reference} ? Le texte du fichier sera effacé de la base et rien ne sera importé.`
                        )
                      )
                        cancel.mutate({ reference: file.reference });
                    }}
                  >
                    Annuler le dépôt
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )
      }
    </ReadList>
  );
}

/** Sources (conditions vérifiées) et imports CSV contrôlés. */
export default function SourcesImportsSection({
  isOwner,
}: {
  isOwner: boolean;
}) {
  return (
    <section className={SECTION_CLASS} aria-label="Sources et imports">
      <h3 className="text-lg font-semibold text-foreground">
        Sources et imports
      </h3>
      <Sources />
      <AddSource />
      <UploadCsv isOwner={isOwner} />
      <Imports />
    </section>
  );
}
