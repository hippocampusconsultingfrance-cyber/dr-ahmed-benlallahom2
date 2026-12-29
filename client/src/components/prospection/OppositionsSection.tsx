import { useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  HANDOFF_REASONS,
  type HandoffReason,
} from "@shared/prospection/constants";
import { PATIENT_REFUSAL_PREFIX } from "@shared/prospection/labels";
import { GDPR_REQUEST_TYPE_LABELS } from "../gdprRequestAdmin";
import { ReadList, readCount } from "./ListState";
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
  HANDOFF_STATUS_LABELS,
  labelOf,
  ORIGIN_LABELS,
  REASON_LABELS,
  SCOPE_LABELS,
  SECTION_CLASS,
  type ProspectionOutputs,
} from "./prospectionCopy";

type PendingItem =
  ProspectionOutputs["oppositions"]["pendingFromSite"]["items"][number];

const PATIENT_NOTICE =
  "Cette adresse est aussi celle d'un patient. Seul le propriétaire peut la transmettre, en confirmant qu'il s'agit de son adresse professionnelle.";
const PATIENT_CONFIRM_LABEL =
  "Je confirme qu'il s'agit d'une adresse professionnelle et que la personne s'oppose à la prospection";

/** Ce que dit l'ajout d'une opposition : à son prochain passage, ou au premier, robot jamais vu. */
const addedMessage = (robotNeverSeen: boolean) =>
  robotNeverSeen
    ? "Opposition transmise au robot : elle sera inscrite et transmise au séquenceur à son premier passage, après sa mise en service."
    : "Opposition transmise au robot : elle sera inscrite et transmise au séquenceur au prochain passage.";

function AddOpposition({
  isOwner,
  robotNeverSeen,
}: {
  isOwner: boolean;
  robotNeverSeen: boolean;
}) {
  const utils = trpc.useUtils();
  const [value, setValue] = useState("");
  const [reason, setReason] = useState<HandoffReason>("opposition");
  const [patient, setPatient] = useState(false);
  const [override, setOverride] = useState<OverrideDraft>(EMPTY_OVERRIDE);
  const add = trpc.admin.prospection.oppositions.add.useMutation({
    onSuccess: () => {
      toast.success(addedMessage(robotNeverSeen));
      setValue("");
      setPatient(false);
      setOverride(EMPTY_OVERRIDE);
      void utils.admin.prospection.oppositions.recent.invalidate();
    },
    onError: error => {
      if (error.message.startsWith(PATIENT_REFUSAL_PREFIX)) setPatient(true);
      toast.error(error.message);
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    add.mutate({
      value,
      reason,
      override: patient ? overrideInput(override) : undefined,
    });
  };
  return (
    <form onSubmit={onSubmit} className="space-y-2">
      <h4 className="font-medium text-foreground">Ajouter une opposition</h4>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <label className="text-sm sm:col-span-2">
          Adresse ou domaine
          <input
            className={FIELD_CLASS}
            value={value}
            onChange={event => {
              setValue(event.target.value);
              setPatient(false);
            }}
            minLength={3}
            maxLength={320}
            required
            autoComplete="off"
          />
        </label>
        <label className="text-sm">
          Motif
          <select
            className={FIELD_CLASS}
            value={reason}
            onChange={event => setReason(event.target.value as HandoffReason)}
          >
            {HANDOFF_REASONS.map(option => (
              <option key={option} value={option}>
                {REASON_LABELS[option] ?? option}
              </option>
            ))}
          </select>
        </label>
      </div>
      {patient && (
        <OwnerOverrideFields
          isOwner={isOwner}
          notice={PATIENT_NOTICE}
          confirmLabel={PATIENT_CONFIRM_LABEL}
          draft={override}
          onChange={setOverride}
        />
      )}
      <Button
        type="submit"
        disabled={
          add.isPending ||
          value.trim().length < 3 ||
          (patient && !overrideReady(isOwner, override))
        }
      >
        Ajouter une opposition
      </Button>
    </form>
  );
}

function PendingLine({
  item,
  highlighted,
  children,
}: {
  item: PendingItem;
  highlighted: boolean;
  children: ReactNode;
}) {
  return (
    <li
      className={`space-y-2 rounded-md border p-2 text-sm ${
        highlighted ? "border-primary" : "border-border"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          <span className="font-mono text-primary">{item.trackingId}</span> ·{" "}
          {GDPR_REQUEST_TYPE_LABELS[item.requestType] ?? item.requestType} ·{" "}
          {dateLabel(item.createdAt)}
        </span>
        {children}
      </div>
    </li>
  );
}

/**
 * Les demandes d'une adresse connue comme patient : rien à transmettre
 * d'office, elles ne comptent pas parmi les demandes à transmettre. Le
 * propriétaire seul peut en transmettre une, en confirmant qu'il s'agit
 * aussi d'une adresse professionnelle dont la personne s'oppose à la
 * prospection.
 */
function PatientRequests({
  isOwner,
  items,
  count,
  onDone,
}: {
  isOwner: boolean;
  items: PendingItem[];
  count: number;
  onDone: (message: string) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [override, setOverride] = useState<OverrideDraft>(EMPTY_OVERRIDE);
  const fromRequest =
    trpc.admin.prospection.oppositions.fromGdprRequest.useMutation({
      onSuccess: result => {
        setSelected(null);
        setOverride(EMPTY_OVERRIDE);
        onDone(
          `Demande ${result.sourceRef} transmise (adresse professionnelle confirmée).`
        );
      },
      onError: error => toast.error(error.message),
    });
  if (count === 0) return null;
  return (
    <details className="rounded-md border border-border p-2 text-sm">
      <summary className="cursor-pointer text-muted-foreground">
        Demandes d'une adresse connue comme patient ({count}) : rien à
        transmettre d'office
      </summary>
      <ul className="mt-2 space-y-2">
        {items.map(item => (
          <PendingLine key={item.trackingId} item={item} highlighted={false}>
            {isOwner && selected !== item.trackingId && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setSelected(item.trackingId);
                  setOverride(EMPTY_OVERRIDE);
                }}
              >
                Adresse professionnelle ? (propriétaire)
              </Button>
            )}
          </PendingLine>
        ))}
      </ul>
      {selected && (
        <div className="mt-2 space-y-2">
          <OwnerOverrideFields
            isOwner={isOwner}
            notice={`${selected} : ${PATIENT_NOTICE}`}
            confirmLabel={PATIENT_CONFIRM_LABEL}
            draft={override}
            onChange={setOverride}
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={
                fromRequest.isPending || !overrideReady(isOwner, override)
              }
              onClick={() =>
                fromRequest.mutate({
                  trackingId: selected,
                  override: overrideInput(override),
                })
              }
            >
              Transmettre au robot
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSelected(null)}>
              Annuler
            </Button>
          </div>
        </div>
      )}
    </details>
  );
}

function SiteOppositions({
  isOwner,
  reference,
}: {
  isOwner: boolean;
  reference: string;
}) {
  const utils = trpc.useUtils();
  const pending = trpc.admin.prospection.oppositions.pendingFromSite.useQuery();
  const [messageReference, setMessageReference] = useState("");
  const [messagePatient, setMessagePatient] = useState(false);
  const [messageOverride, setMessageOverride] =
    useState<OverrideDraft>(EMPTY_OVERRIDE);
  const done = (message: string) => {
    toast.success(message);
    void utils.admin.prospection.oppositions.pendingFromSite.invalidate();
    void utils.admin.prospection.oppositions.recent.invalidate();
    void utils.admin.prospection.attention.invalidate();
  };
  const fromRequest =
    trpc.admin.prospection.oppositions.fromGdprRequest.useMutation({
      onSuccess: result => done(`Demande ${result.sourceRef} transmise.`),
      onError: error => toast.error(error.message),
    });
  const fromMessage =
    trpc.admin.prospection.oppositions.fromContactMessage.useMutation({
      onSuccess: result => {
        setMessageReference("");
        setMessagePatient(false);
        setMessageOverride(EMPTY_OVERRIDE);
        done(`Message ${result.sourceRef} transmis comme opposition.`);
      },
      onError: error => {
        if (error.message.startsWith(PATIENT_REFUSAL_PREFIX))
          setMessagePatient(true);
        toast.error(error.message);
      },
    });
  return (
    <div className="space-y-3">
      <h4 className="font-medium text-foreground">
        Oppositions reçues par le site
        {readCount(pending, data => data.count)}
      </h4>
      <p className="text-sm text-muted-foreground">
        Demandes RGPD d'opposition, d'effacement, de limitation ou de retrait du
        consentement pas encore transmises au robot. Une demande d'une adresse
        connue comme patient n'est pas à transmettre : elle est listée à part,
        et seul le propriétaire peut la transmettre en confirmant une adresse
        professionnelle.
      </p>
      <ReadList
        query={pending}
        loading="Chargement des demandes reçues par le site…"
      >
        {data => (
          <>
            {/* Les demandes d'une adresse connue comme patient ont leur propre ligne, plus bas. */}
            {data.items.length === 0 && data.patient.count === 0 && (
              <p className="text-sm text-muted-foreground">
                Aucune demande à transmettre.
              </p>
            )}
            <ul className="space-y-2">
              {data.items.map(item => (
                <PendingLine
                  key={item.trackingId}
                  item={item}
                  highlighted={item.trackingId === reference}
                >
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={fromRequest.isPending}
                    onClick={() =>
                      fromRequest.mutate({ trackingId: item.trackingId })
                    }
                  >
                    Transmettre au robot
                  </Button>
                </PendingLine>
              ))}
            </ul>
            <PatientRequests
              isOwner={isOwner}
              items={data.patient.items}
              count={data.patient.count}
              onDone={done}
            />
          </>
        )}
      </ReadList>
      <form
        className="space-y-2"
        onSubmit={event => {
          event.preventDefault();
          fromMessage.mutate({
            trackingId: messageReference.trim(),
            override: messagePatient
              ? overrideInput(messageOverride)
              : undefined,
          });
        }}
      >
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1 text-sm">
            Message de contact classé comme opposition (référence C…)
            <input
              className={FIELD_CLASS}
              value={messageReference}
              onChange={event => {
                setMessageReference(event.target.value);
                setMessagePatient(false);
              }}
              maxLength={40}
              required
            />
          </label>
          <Button
            type="submit"
            size="sm"
            disabled={
              fromMessage.isPending ||
              messageReference.trim() === "" ||
              (messagePatient && !overrideReady(isOwner, messageOverride))
            }
          >
            Transmettre le message
          </Button>
        </div>
        {messagePatient && (
          <OwnerOverrideFields
            isOwner={isOwner}
            notice={PATIENT_NOTICE}
            confirmLabel={PATIENT_CONFIRM_LABEL}
            draft={messageOverride}
            onChange={setMessageOverride}
          />
        )}
      </form>
    </div>
  );
}

function RecentOppositions() {
  const recent = trpc.admin.prospection.oppositions.recent.useQuery();
  return (
    <ReadList
      query={recent}
      loading="Chargement des transmissions et de la liste d'exclusion…"
    >
      {data => (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div>
            <h4 className="font-medium text-foreground">
              Transmissions récentes
            </h4>
            {data.handOffs.length === 0 && (
              <p className="mt-2 text-sm text-muted-foreground">
                Aucune transmission récente.
              </p>
            )}
            <ul className="mt-2 space-y-1 text-sm">
              {data.handOffs.map(row => (
                <li key={row.id} className="text-muted-foreground">
                  {labelOf(SCOPE_LABELS, row.scope)} ·{" "}
                  {labelOf(REASON_LABELS, row.reason)} ·{" "}
                  {labelOf(ORIGIN_LABELS, row.origin)}
                  {row.sourceRef ? ` · ${row.sourceRef}` : ""} ·{" "}
                  {labelOf(HANDOFF_STATUS_LABELS, row.status)} ·{" "}
                  {dateLabel(row.createdAt)}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h4 className="font-medium text-foreground">Liste d'exclusion</h4>
            {data.suppressions.length === 0 && (
              <p className="mt-2 text-sm text-muted-foreground">
                Aucune exclusion inscrite.
              </p>
            )}
            <ul className="mt-2 space-y-1 text-sm">
              {data.suppressions.map(row => (
                <li key={row.reference} className="text-muted-foreground">
                  <span className="font-mono">{row.reference}</span> ·{" "}
                  {labelOf(SCOPE_LABELS, row.scope)}
                  {row.domain ? ` ${row.domain}` : ""} ·{" "}
                  {labelOf(REASON_LABELS, row.reason)} ·{" "}
                  {labelOf(ORIGIN_LABELS, row.origin)} ·{" "}
                  {row.forwardedAt
                    ? `transmise le ${dateLabel(row.forwardedAt)}`
                    : row.sequencerRequired
                      ? "transmission au séquenceur en cours"
                      : "inscrite"}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </ReadList>
  );
}

/**
 * Oppositions : ajout manuel (règle patient), oppositions reçues par le
 * site, transmissions et liste d'exclusion. `robotNeverSeen` : le robot n'a
 * encore jamais tourné (l'état de l'onglet) : ce qui est transmis attend son
 * premier passage.
 */
export default function OppositionsSection({
  isOwner,
  reference,
  robotNeverSeen,
}: {
  isOwner: boolean;
  reference: string;
  robotNeverSeen: boolean;
}) {
  return (
    <section className={SECTION_CLASS} aria-label="Oppositions">
      <h3 className="text-lg font-semibold text-foreground">Oppositions</h3>
      <AddOpposition isOwner={isOwner} robotNeverSeen={robotNeverSeen} />
      <SiteOppositions isOwner={isOwner} reference={reference} />
      <RecentOppositions />
    </section>
  );
}
