import type { MessageStatus } from "./constants";

/**
 * The status changes of a message, each allowed to one actor (design
 * § 5.5.6). The database enforces exactly this list in messages_guard,
 * whoever owns the tables: a site session (the admin, the role that runs
 * the migrations, a superuser) or the robot's own login (is_robot_role()).
 * database.pg.test.ts attempts every pair as each actor and compares the
 * outcome with this list, so a change here is a change of migration 0007.
 *
 * The site decides (approve, reject, cancel a draft or an approved
 * message); the robot sends (queue, push, record what the sequencer did)
 * and may cancel. Entering `queued` also runs send_allowed.
 */
export const MESSAGE_ACTORS = ["site", "robot"] as const;
export type MessageActor = (typeof MESSAGE_ACTORS)[number];

export type MessageTransition = {
  from: MessageStatus;
  to: MessageStatus;
  actor: MessageActor;
};

export const MESSAGE_TRANSITIONS: readonly MessageTransition[] = [
  { from: "draft", to: "approved", actor: "site" },
  { from: "draft", to: "rejected", actor: "site" },
  { from: "draft", to: "cancelled", actor: "site" },
  { from: "approved", to: "cancelled", actor: "site" },
  { from: "draft", to: "cancelled", actor: "robot" },
  { from: "approved", to: "cancelled", actor: "robot" },
  { from: "approved", to: "queued", actor: "robot" },
  { from: "queued", to: "pushed", actor: "robot" },
  { from: "queued", to: "approved", actor: "robot" },
  { from: "queued", to: "failed", actor: "robot" },
  { from: "queued", to: "cancelled", actor: "robot" },
  { from: "pushed", to: "sent", actor: "robot" },
  { from: "pushed", to: "failed", actor: "robot" },
  { from: "pushed", to: "cancelled", actor: "robot" },
];

/** Whether `actor` may move a message from `from` to `to`. */
export function isAllowedTransition(
  from: MessageStatus,
  to: MessageStatus,
  actor: MessageActor
): boolean {
  return MESSAGE_TRANSITIONS.some(
    transition =>
      transition.from === from &&
      transition.to === to &&
      transition.actor === actor
  );
}

/** The SQL form of a transition in messages_guard: `actor:from>to`. */
export const transitionKey = ({ from, to, actor }: MessageTransition) =>
  `${actor}:${from}>${to}`;
