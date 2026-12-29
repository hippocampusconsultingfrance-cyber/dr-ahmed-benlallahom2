import { Link } from "wouter";
import { trpc } from "@/lib/trpc";
import { adminPath } from "@shared/adminTabs";
import {
  KEEP_STOP_UNTIL_IN_SERVICE_NOTICE,
  ROBOT_NOT_IN_SERVICE_NOTICE,
} from "@shared/prospection/labels";
import {
  HEARTBEAT_SILENT_MS,
  robotMarkTime,
  robotPresence,
} from "@shared/prospection/robotPresence";
import { formatAdminDateTime } from "./adminDateFormat";

/**
 * Une opposition transmise que le robot n'a pas menée à terme au bout d'une
 * heure est signalée (design § 7.5.2) : avant, elle attend simplement son
 * prochain passage (chaque minute). Robot jamais vu : elle attend son
 * premier démarrage, une information, jamais une urgence.
 */
const INBOX_PENDING_MS = 60 * 60_000;

type Item = { key: string; text: string; reference?: string; urgent?: boolean };

const since = (value: Date | string | null | undefined) =>
  value ? ` depuis le ${formatAdminDateTime(value)}` : "";

/** Pourquoi un robot vu est silencieux : battement absent ou en retard, ou passe quotidienne en retard. */
function silentText(heartbeatAt: unknown, dailyAt: unknown, now: number) {
  const heartbeat = robotMarkTime(heartbeatAt);
  const daily = robotMarkTime(dailyAt);
  if (heartbeat === null)
    return `Robot silencieux : aucun battement${daily === null ? "" : `, dernière passe quotidienne le ${formatAdminDateTime(new Date(daily))}`}`;
  if (now - heartbeat > HEARTBEAT_SILENT_MS)
    return `Robot silencieux : dernier signe de vie le ${formatAdminDateTime(new Date(heartbeat))}`;
  return `Robot silencieux : dernière passe quotidienne le ${daily === null ? "—" : formatAdminDateTime(new Date(daily))}`;
}

/**
 * « À traiter — prospection » (design § 8.3), sous le panneau « À traiter »
 * de la vue d'ensemble. Une lecture en échec s'affiche en rouge, jamais
 * comme « rien à traiter » ; le module non installé n'affiche rien. L'état
 * du robot est celui du bilan quotidien (shared/prospection/robotPresence.ts) :
 * jamais vu, une seule ligne neutre, et ni l'arrêt posé à l'installation ni
 * les oppositions qui attendent son premier démarrage ne sont urgents ;
 * l'arrêt posé est suivi de la consigne de ne pas le lever avant le
 * déploiement ; silencieux, une ligne urgente.
 */
export default function ProspectionAttentionPanel() {
  const { data, error, isLoading } =
    trpc.admin.prospection.attention.useQuery();
  if (isLoading) return null;
  if (error || !data)
    return (
      <section
        aria-labelledby="prospection-attention-title"
        className="rounded-2xl border border-red-500/40 bg-red-500/5 p-5"
      >
        <h2
          id="prospection-attention-title"
          className="text-xl font-semibold text-foreground"
        >
          À traiter — prospection
        </h2>
        <p role="alert" className="mt-1 text-sm text-red-400">
          État de la prospection illisible
          {error ? ` : ${error.message}` : ""}
        </p>
      </section>
    );
  if (!data.installed) return null;
  const now = Date.now();
  const presence = robotPresence(
    { heartbeatAt: data.heartbeatAt, dailyAt: data.dailyAt },
    now
  );
  const neverSeen = presence === "never_seen";
  const items: Item[] = [];
  if (data.stop?.active)
    items.push({
      key: "stop",
      text: `Arrêt général${since(data.stop.since)}${data.stop.reason ? ` : ${data.stop.reason}` : ""}`,
      // Robot jamais vu : l'arrêt posé à l'installation, rien ne peut tourner.
      urgent: !neverSeen,
    });
  // Le motif posé par 0007 dit « à lever par le propriétaire » : pas avant que le robot soit déployé.
  if (data.stop?.active && neverSeen)
    items.push({ key: "stop-keep", text: KEEP_STOP_UNTIL_IN_SERVICE_NOTICE });
  if (neverSeen)
    items.push({ key: "robot", text: ROBOT_NOT_IN_SERVICE_NOTICE });
  else if (presence === "silent")
    items.push({
      key: "silent",
      text: silentText(data.heartbeatAt, data.dailyAt, now),
      urgent: true,
    });
  for (const alert of data.alerts)
    items.push({
      key: alert.reference,
      text: `${alert.label}${alert.entityRef ? ` (${alert.entityRef})` : ""}`,
      reference: alert.reference,
      urgent: alert.severity === "urgent",
    });
  const inboxOldest = data.inbox.oldestAt
    ? new Date(data.inbox.oldestAt).getTime()
    : null;
  if (
    data.inbox.pending > 0 &&
    inboxOldest !== null &&
    now - inboxOldest > INBOX_PENDING_MS
  )
    items.push(
      neverSeen
        ? {
            key: "inbox",
            text: `${data.inbox.pending} opposition(s) transmise(s) en attente du premier démarrage du robot (non déployé)${since(data.inbox.oldestAt)}`,
          }
        : {
            key: "inbox",
            text: `${data.inbox.pending} opposition(s) transmise(s) au robot en attente${since(data.inbox.oldestAt)}`,
            urgent: true,
          }
    );
  if (data.siteOppositionsPending > 0)
    items.push({
      key: "site",
      text: `${data.siteOppositionsPending} demande(s) RGPD reçue(s) par le site à transmettre au robot`,
    });
  if (data.drafts.count > 0)
    items.push({
      key: "drafts",
      text: `${data.drafts.count} brouillon(s) à valider${since(data.drafts.oldestAt)}`,
    });
  if (data.quarantinedJobs > 0)
    items.push({
      key: "jobs",
      text: `${data.quarantinedJobs} tâche(s) en quarantaine`,
    });
  if (data.knownClientActive > 0)
    items.push({
      key: "clients",
      text: `${data.knownClientActive} établissement(s) déjà client(s) avec un message en cours`,
      urgent: true,
    });
  if (data.contactsNearDeadline > 0)
    items.push({
      key: "deadline",
      text: `${data.contactsNearDeadline} personne(s) à informer sous 3 jours, sinon effacée(s)`,
    });
  if (data.spend.atLeastSoftCap)
    items.push({
      key: "spend",
      text: `Dépense IA : ${data.spend.monthPercent} % du plafond du mois, ${data.spend.dayPercent} % du jour`,
    });
  if (data.reconciliation && data.reconciliation.unacknowledgedGaps > 0)
    items.push({
      key: "gaps",
      text: `${data.reconciliation.unacknowledgedGaps} écart(s) de rapprochement non acquitté(s)`,
      urgent: true,
    });
  return (
    <section
      aria-labelledby="prospection-attention-title"
      className="rounded-2xl border border-border bg-card p-5"
    >
      <h2
        id="prospection-attention-title"
        className="text-xl font-semibold text-foreground"
      >
        À traiter — prospection
      </h2>
      {items.length === 0 ? (
        <p className="mt-1 text-sm text-muted-foreground">
          Rien à traiter pour la prospection.
        </p>
      ) : (
        <ul className="mt-2 space-y-1 text-sm">
          {items.map(item => (
            <li key={item.key}>
              <Link
                href={adminPath("prospection", item.reference)}
                className={
                  item.urgent
                    ? "font-semibold text-red-400 underline-offset-2 hover:underline"
                    : "text-foreground underline-offset-2 hover:underline"
                }
              >
                {item.text}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
