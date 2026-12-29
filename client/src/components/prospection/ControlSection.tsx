import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  KEEP_STOP_UNTIL_IN_SERVICE_NOTICE,
  ROBOT_NOT_IN_SERVICE_NOTICE,
  statusFindingLabel,
  type StatusFinding,
} from "@shared/prospection/labels";
import {
  robotPresence,
  type RobotPresence,
} from "@shared/prospection/robotPresence";
import { ReadList, readCount } from "./ListState";
import {
  dateLabel,
  euros,
  FIELD_CLASS,
  SECTION_CLASS,
  type ProspectionStatus,
} from "./prospectionCopy";

const LIFT_REASON_MIN = 10;

/** Un nombre saisi, ou null quand le champ n'en contient pas un entier. */
const integerOf = (value: string): number | null =>
  /^\d+$/.test(value.trim()) ? Number(value.trim()) : null;
/** Des euros saisis (virgule ou point), en centimes, ou null. */
const centsOf = (value: string): number | null => {
  const text = value.trim().replace(",", ".");
  return /^\d+(\.\d{1,2})?$/.test(text) ? Math.round(Number(text) * 100) : null;
};

/**
 * Les bornes d'un champ numérique, les mêmes que celles du serveur
 * (server/routers/admin/prospection.ts) : le navigateur refuse l'envoi
 * et dit pourquoi avant tout aller-retour (D3-01).
 */
const integerField = (min: number, max: number) =>
  ({
    type: "number",
    min,
    max,
    step: 1,
    required: true,
    inputMode: "numeric",
  }) as const;
/** Un plafond en euros, au centime près : de 0 à 1 000 000 €. */
const CENT_FIELD = {
  type: "number",
  min: 0,
  max: 1_000_000,
  step: 0.01,
  required: true,
  inputMode: "decimal",
} as const;

/** Le titre de la liste de contrôle à suivre avant la première levée, dans le runbook. */
const FIRST_LIFT_CHECKLIST =
  "« Liste de contrôle du séquenceur (avant la première levée) »";

/** L'état du robot d'après ses marques, comme le bilan quotidien et la vue d'ensemble. */
const presenceOf = (status: ProspectionStatus): RobotPresence =>
  robotPresence(status.robot);

const PRESENCE_LABELS: Record<RobotPresence, string> = {
  alive: "En service",
  silent: "Silencieux",
  never_seen: "Pas encore en service (jamais vu sur cette base)",
};

function StopControls({ status }: { status: ProspectionStatus }) {
  const utils = trpc.useUtils();
  const presence = presenceOf(status);
  const [stopReason, setStopReason] = useState("");
  const [liftReason, setLiftReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const refresh = () => {
    void utils.admin.prospection.status.invalidate();
    void utils.admin.prospection.attention.invalidate();
  };
  const stop = trpc.admin.prospection.control.stop.useMutation({
    onSuccess: () => {
      // Le site ne fait que poser l'arrêt : la pause du séquenceur est l'affaire du robot.
      toast.success(
        "Arrêt général déclenché. Le robot met le séquenceur en pause à son prochain passage."
      );
      setStopReason("");
      refresh();
    },
    onError: error => toast.error(error.message),
  });
  const lift = trpc.admin.prospection.control.lift.useMutation({
    onSuccess: () => {
      toast.success(
        presence === "never_seen"
          ? "Arrêt levé. Le robot n'est pas encore en service : rien ne part avant sa mise en service."
          : "Arrêt levé. Les campagnes mises en pause restent en pause : reprenez-les dans le séquenceur."
      );
      setLiftReason("");
      setConfirmed(false);
      refresh();
    },
    onError: error => toast.error(error.message),
  });
  const onStop = (event: FormEvent) => {
    event.preventDefault();
    stop.mutate({ reason: stopReason });
  };
  const onLift = (event: FormEvent) => {
    event.preventDefault();
    if (!confirmed) return;
    lift.mutate({ reason: liftReason, confirmed: true });
  };
  const { stop: state } = status;
  const lastLift = state.liftedAt
    ? ` Dernière levée le ${dateLabel(state.liftedAt)}.`
    : "";
  return (
    <div className="space-y-3">
      <h3 className="text-lg font-semibold text-foreground">Arrêt général</h3>
      {state.active ? (
        presence === "never_seen" ? (
          // L'arrêt posé à l'installation : rien ne peut tourner, ce n'est pas une urgence.
          <p role="status" className="text-sm text-foreground">
            Arrêt général en cours depuis le {dateLabel(state.since)}
            {state.reason ? ` : ${state.reason}` : ""}.{" "}
            {ROBOT_NOT_IN_SERVICE_NOTICE}
          </p>
        ) : (
          <p role="status" className="text-sm font-semibold text-red-400">
            Arrêt général en cours depuis le {dateLabel(state.since)}
            {state.reason ? ` : ${state.reason}` : ""}. Aucun message ne part,
            aucune collecte ne tourne ; les oppositions et les effacements
            continuent.
          </p>
        )
      ) : presence === "never_seen" ? (
        <p role="status" className="text-sm text-foreground">
          Arrêt levé. {ROBOT_NOT_IN_SERVICE_NOTICE}
          {lastLift}
        </p>
      ) : presence === "silent" ? (
        <p role="status" className="text-sm font-semibold text-red-400">
          Arrêt levé, mais le robot est silencieux (voir « État du robot ») :
          rien ne dit que la prospection tourne.{lastLift}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          La prospection tourne.{lastLift}
        </p>
      )}
      {!state.active && (
        <form onSubmit={onStop} className="space-y-2">
          <label className="block text-sm text-foreground">
            Motif de l'arrêt
            <input
              className={FIELD_CLASS}
              value={stopReason}
              onChange={event => setStopReason(event.target.value)}
              maxLength={500}
              required
              minLength={3}
            />
          </label>
          <Button
            type="submit"
            variant="destructive"
            disabled={stop.isPending || stopReason.trim().length < 3}
          >
            Arrêt général
          </Button>
        </form>
      )}
      {state.active && (
        <form onSubmit={onLift} className="space-y-2">
          <h4 className="font-medium text-foreground">
            Lever l'arrêt (propriétaire, motif obligatoire)
          </h4>
          {!status.isOwner && (
            <p className="text-sm text-muted-foreground">
              Seul le propriétaire lève l'arrêt général.
            </p>
          )}
          {presence === "never_seen" && (
            <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-sm text-foreground">
              <strong className="block font-semibold">
                {KEEP_STOP_UNTIL_IN_SERVICE_NOTICE}
              </strong>{" "}
              Le robot n'est pas encore en service : lever l'arrêt maintenant ne
              fait rien partir, mais il démarrera alors sans arrêt général.
              Avant de lever, suivez la {FIRST_LIFT_CHECKLIST} de
              docs/robot/EXPLOITATION.md.
            </p>
          )}
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={event => setConfirmed(event.target.checked)}
              disabled={!status.isOwner}
            />
            Je confirme la levée de l'arrêt général
          </label>
          <label className="block text-sm text-foreground">
            Motif de la levée ({LIFT_REASON_MIN} caractères au moins)
            <textarea
              className={FIELD_CLASS}
              value={liftReason}
              onChange={event => setLiftReason(event.target.value)}
              minLength={LIFT_REASON_MIN}
              maxLength={500}
              required
              disabled={!status.isOwner}
            />
          </label>
          <Button
            type="submit"
            disabled={
              !status.isOwner ||
              !confirmed ||
              liftReason.trim().length < LIFT_REASON_MIN ||
              lift.isPending
            }
          >
            Lever l'arrêt
          </Button>
        </form>
      )}
    </div>
  );
}

function RobotState({ status }: { status: ProspectionStatus }) {
  const findings = status.robot.findings as StatusFinding[];
  const presence = presenceOf(status);
  const { chainHead } = status.robot;
  return (
    <div className="space-y-2">
      <h3 className="text-lg font-semibold text-foreground">État du robot</h3>
      <dl className="grid grid-cols-1 gap-1 text-sm sm:grid-cols-2">
        <dt className="text-muted-foreground">État</dt>
        <dd
          className={
            presence === "silent" ? "font-semibold text-red-400" : undefined
          }
        >
          {PRESENCE_LABELS[presence]}
        </dd>
        <dt className="text-muted-foreground">Dernier signe de vie</dt>
        <dd>{dateLabel(status.robot.heartbeatAt)}</dd>
        <dt className="text-muted-foreground">Dernier passage quotidien</dt>
        <dd>{dateLabel(status.robot.dailyAt)}</dd>
        <dt className="text-muted-foreground">Tête du journal</dt>
        <dd>
          <span className="font-mono">{chainHead?.head ?? "—"}</span>
          {chainHead?.source === "live"
            ? " (tête actuelle, pas encore relevée par le robot)"
            : ""}
        </dd>
        <dt className="text-muted-foreground">Dépense IA du mois</dt>
        <dd>
          {euros(status.spend.monthCents)} sur{" "}
          {euros(status.caps.monthlyCapCents)}
        </dd>
        <dt className="text-muted-foreground">Dépense IA du jour</dt>
        <dd>
          {euros(status.spend.dayCents)} sur {euros(status.caps.dailyCapCents)}
        </dd>
      </dl>
      {findings.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-sm text-foreground">
          {findings.map((finding, index) => (
            <li key={`${finding.code}-${index}`}>
              {statusFindingLabel(finding)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CapsForm({ status }: { status: ProspectionStatus }) {
  const utils = trpc.useUtils();
  const [monthly, setMonthly] = useState(
    String(status.caps.monthlyCapCents / 100)
  );
  const [daily, setDaily] = useState(String(status.caps.dailyCapCents / 100));
  const [perEstablishment, setPerEstablishment] = useState(
    String(status.caps.establishmentCapCents / 100)
  );
  const [softCap, setSoftCap] = useState(String(status.caps.softCapPercent));
  const save = trpc.admin.prospection.control.setCaps.useMutation({
    onSuccess: () => {
      toast.success("Plafonds enregistrés.");
      void utils.admin.prospection.status.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const values = {
      monthlyCapCents: centsOf(monthly),
      dailyCapCents: centsOf(daily),
      establishmentCapCents: centsOf(perEstablishment),
      softCapPercent: integerOf(softCap),
    };
    if (Object.values(values).some(value => value === null)) {
      toast.error("Saisissez des montants en euros et un pourcentage entier.");
      return;
    }
    save.mutate(values as Record<keyof typeof values, number>);
  };
  return (
    <form onSubmit={onSubmit} className="space-y-2">
      <h3 className="text-lg font-semibold text-foreground">
        Plafonds de dépense IA
      </h3>
      <p className="text-sm text-muted-foreground">
        Un plafond à 0 arrête toute dépense ; les oppositions continuent.
      </p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
        <label className="text-sm">
          Mois (€)
          <input
            className={FIELD_CLASS}
            value={monthly}
            onChange={e => setMonthly(e.target.value)}
            {...CENT_FIELD}
          />
        </label>
        <label className="text-sm">
          Jour (€)
          <input
            className={FIELD_CLASS}
            value={daily}
            onChange={e => setDaily(e.target.value)}
            {...CENT_FIELD}
          />
        </label>
        <label className="text-sm">
          Établissement (€)
          <input
            className={FIELD_CLASS}
            value={perEstablishment}
            onChange={e => setPerEstablishment(e.target.value)}
            {...CENT_FIELD}
          />
        </label>
        <label className="text-sm">
          Seuil d'alerte (%)
          <input
            className={FIELD_CLASS}
            value={softCap}
            onChange={e => setSoftCap(e.target.value)}
            {...integerField(50, 100)}
          />
        </label>
      </div>
      <Button type="submit" disabled={save.isPending}>
        Enregistrer les plafonds
      </Button>
    </form>
  );
}

/** Les jours ISO de la fenêtre d'envoi (1 = lundi). */
const SEND_DAYS: ReadonlyArray<readonly [number, string]> = [
  [1, "lundi"],
  [2, "mardi"],
  [3, "mercredi"],
  [4, "jeudi"],
  [5, "vendredi"],
  [6, "samedi"],
  [7, "dimanche"],
];

function SettingsForm({ status }: { status: ProspectionStatus }) {
  const utils = trpc.useUtils();
  const current = status.settings;
  const [infoDeadlineDays, setInfoDeadlineDays] = useState(
    String(current.infoDeadlineDays)
  );
  const [day28WritesSuppression, setDay28WritesSuppression] = useState(
    current.day28WritesSuppression
  );
  const [dailyPushCap, setDailyPushCap] = useState(
    String(current.dailyPushCap)
  );
  const [maxPages, setMaxPages] = useState(
    String(current.maxPagesPerEstablishment)
  );
  const [silenceMargin, setSilenceMargin] = useState(
    String(current.silenceMarginMinutes)
  );
  const [minFill, setMinFill] = useState(
    String(current.extractionMinFillPercent)
  );
  const [signature, setSignature] = useState(current.senderSignature ?? "");
  const [rightsContact, setRightsContact] = useState(
    current.rightsContactEmail ?? ""
  );
  const [campaignFr, setCampaignFr] = useState(
    current.sequencerCampaigns.fr ?? ""
  );
  const [campaignEn, setCampaignEn] = useState(
    current.sequencerCampaigns.en ?? ""
  );
  const [sendDays, setSendDays] = useState(current.sequencerSendWindow.days);
  const [sendStart, setSendStart] = useState(current.sequencerSendWindow.start);
  const [sendEnd, setSendEnd] = useState(current.sequencerSendWindow.end);
  const save = trpc.admin.prospection.control.setSettings.useMutation({
    onSuccess: () => {
      toast.success("Réglages enregistrés.");
      void utils.admin.prospection.status.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  // Les mêmes règles que le serveur pour la fenêtre d'envoi, dites avant l'envoi.
  const windowProblem =
    sendDays.length === 0
      ? "Cochez au moins un jour d'envoi."
      : sendStart && sendEnd && sendStart >= sendEnd
        ? "L'heure de fin de la fenêtre d'envoi doit venir après l'heure de début."
        : null;
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (windowProblem) return;
    const numbers = {
      infoDeadlineDays: integerOf(infoDeadlineDays),
      dailyPushCap: integerOf(dailyPushCap),
      maxPagesPerEstablishment: integerOf(maxPages),
      silenceMarginMinutes: integerOf(silenceMargin),
      extractionMinFillPercent: integerOf(minFill),
    };
    if (Object.values(numbers).some(value => value === null)) {
      toast.error(
        "Les délais, plafonds et pourcentages sont des nombres entiers."
      );
      return;
    }
    save.mutate({
      ...(numbers as Record<keyof typeof numbers, number>),
      day28WritesSuppression,
      senderSignature: signature.trim() || null,
      rightsContactEmail: rightsContact.trim() || null,
      sequencerCampaigns: {
        fr: campaignFr.trim() || null,
        en: campaignEn.trim() || null,
      },
      sequencerSendWindow: { days: sendDays, start: sendStart, end: sendEnd },
    });
  };
  return (
    <form onSubmit={onSubmit} className="space-y-2">
      <h3 className="text-lg font-semibold text-foreground">Réglages</h3>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <label className="text-sm">
          Délai d'information (jours)
          <input
            className={FIELD_CLASS}
            value={infoDeadlineDays}
            onChange={e => setInfoDeadlineDays(e.target.value)}
            {...integerField(1, 30)}
          />
        </label>
        <label className="text-sm">
          Messages poussés par jour
          <input
            className={FIELD_CLASS}
            value={dailyPushCap}
            onChange={e => setDailyPushCap(e.target.value)}
            {...integerField(0, 200)}
          />
        </label>
        <label className="text-sm">
          Pages lues par établissement
          <input
            className={FIELD_CLASS}
            value={maxPages}
            onChange={e => setMaxPages(e.target.value)}
            {...integerField(1, 10)}
          />
        </label>
        <label className="text-sm">
          Marge de silence du séquenceur (minutes)
          <input
            className={FIELD_CLASS}
            value={silenceMargin}
            onChange={e => setSilenceMargin(e.target.value)}
            {...integerField(30, 2880)}
          />
        </label>
        <label className="text-sm">
          Remplissage minimal d'une extraction (%)
          <input
            className={FIELD_CLASS}
            value={minFill}
            onChange={e => setMinFill(e.target.value)}
            {...integerField(0, 100)}
          />
        </label>
      </div>
      <label className="flex items-center gap-2 text-sm text-foreground">
        <input
          type="checkbox"
          checked={day28WritesSuppression}
          onChange={e => setDay28WritesSuppression(e.target.checked)}
        />
        Garder l'empreinte d'une personne effacée au 28e jour dans la liste
        d'exclusion
      </label>
      <label className="block text-sm">
        Signature des messages
        <textarea
          className={FIELD_CLASS}
          value={signature}
          onChange={e => setSignature(e.target.value)}
          maxLength={500}
        />
      </label>
      <label className="block text-sm">
        Adresse professionnelle pour l'exercice des droits
        <input
          className={FIELD_CLASS}
          type="email"
          value={rightsContact}
          onChange={e => setRightsContact(e.target.value)}
          maxLength={320}
        />
      </label>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="text-sm">
          Campagne du séquenceur (français)
          <input
            className={FIELD_CLASS}
            value={campaignFr}
            onChange={e => setCampaignFr(e.target.value)}
            maxLength={80}
            dir="ltr"
          />
        </label>
        <label className="text-sm">
          Campagne du séquenceur (anglais)
          <input
            className={FIELD_CLASS}
            value={campaignEn}
            onChange={e => setCampaignEn(e.target.value)}
            maxLength={80}
            dir="ltr"
          />
        </label>
      </div>
      <fieldset className="space-y-1 text-sm">
        <legend>Fenêtre d'envoi du séquenceur (heure de Paris)</legend>
        <div className="flex flex-wrap gap-3">
          {SEND_DAYS.map(([day, label]) => (
            <label key={day} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={sendDays.includes(day)}
                onChange={e =>
                  setSendDays(days =>
                    e.target.checked
                      ? [...days, day].sort((a, b) => a - b)
                      : days.filter(value => value !== day)
                  )
                }
              />
              {label}
            </label>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <label>
            De
            <input
              className={FIELD_CLASS}
              type="time"
              value={sendStart}
              onChange={e => setSendStart(e.target.value)}
              required
            />
          </label>
          <label>
            à
            <input
              className={FIELD_CLASS}
              type="time"
              value={sendEnd}
              onChange={e => setSendEnd(e.target.value)}
              required
            />
          </label>
        </div>
        {windowProblem && (
          <p id="send-window-problem" className="text-sm text-red-400">
            {windowProblem}
          </p>
        )}
      </fieldset>
      <Button
        type="submit"
        disabled={save.isPending || windowProblem !== null}
        aria-describedby={windowProblem ? "send-window-problem" : undefined}
      >
        Enregistrer les réglages
      </Button>
    </form>
  );
}

function AlertsAndJobs({ reference }: { reference: string }) {
  const utils = trpc.useUtils();
  const attention = trpc.admin.prospection.attention.useQuery();
  const jobs = trpc.admin.prospection.jobs.quarantined.useQuery();
  // Une alerte déjà close ou une tâche déjà relancée ailleurs : la liste se relit aussi après le refus.
  const resolve = trpc.admin.prospection.alerts.resolve.useMutation({
    onSuccess: () => toast.success("Alerte résolue."),
    onError: error => toast.error(error.message),
    onSettled: () => void utils.admin.prospection.attention.invalidate(),
  });
  const retry = trpc.admin.prospection.jobs.retry.useMutation({
    onSuccess: () => toast.success("Tâche relancée."),
    onError: error => toast.error(error.message),
    onSettled: () => {
      void utils.admin.prospection.jobs.quarantined.invalidate();
      void utils.admin.prospection.attention.invalidate();
    },
  });
  const alertsOf = (data: NonNullable<typeof attention.data>) =>
    data.installed ? data.alerts : [];
  return (
    <div className="space-y-3">
      <h3 className="text-lg font-semibold text-foreground">
        Alertes ouvertes{readCount(attention, data => alertsOf(data).length)}
      </h3>
      <ReadList query={attention} loading="Chargement des alertes…">
        {data =>
          alertsOf(data).length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Aucune alerte ouverte.
            </p>
          ) : (
            <ul className="space-y-2">
              {alertsOf(data).map(alert => (
                <li
                  key={alert.reference}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm ${
                    alert.reference === reference
                      ? "border-primary"
                      : "border-border"
                  }`}
                >
                  <span>
                    <span
                      className={
                        alert.severity === "urgent"
                          ? "font-semibold text-red-400"
                          : "text-foreground"
                      }
                    >
                      {alert.label}
                    </span>
                    <span className="text-muted-foreground">
                      {" "}
                      · {alert.reference}
                      {alert.entityRef ? ` · ${alert.entityRef}` : ""} · ×
                      {alert.occurrences} · {dateLabel(alert.lastSeenAt)}
                    </span>
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={resolve.isPending}
                    onClick={() =>
                      resolve.mutate({ reference: alert.reference })
                    }
                  >
                    Résoudre
                  </Button>
                </li>
              ))}
            </ul>
          )
        }
      </ReadList>
      <h3 className="text-lg font-semibold text-foreground">
        Tâches en quarantaine{readCount(jobs, rows => rows.length)}
      </h3>
      <ReadList query={jobs} loading="Chargement des tâches en quarantaine…">
        {rows =>
          rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Aucune tâche en quarantaine.
            </p>
          ) : (
            <ul className="space-y-2">
              {rows.map(job => (
                <li
                  key={job.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2 text-sm"
                >
                  <span className="font-mono">
                    {job.dedupeKey} · {job.lastError ?? "erreur"} ·{" "}
                    {job.attempts} essai(s)
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={retry.isPending}
                    onClick={() => retry.mutate({ id: job.id })}
                  >
                    Relancer
                  </Button>
                </li>
              ))}
            </ul>
          )
        }
      </ReadList>
    </div>
  );
}

/** Arrêt général, état du robot, plafonds, réglages, alertes et tâches en quarantaine. */
export default function ControlSection({
  status,
  reference,
}: {
  status: ProspectionStatus;
  reference: string;
}) {
  return (
    <section className={SECTION_CLASS} aria-label="Pilotage">
      <StopControls status={status} />
      <RobotState status={status} />
      <AlertsAndJobs reference={reference} />
      <CapsForm status={status} />
      <SettingsForm status={status} />
    </section>
  );
}
