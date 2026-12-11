import type { PlanLine, RelayFeatures, RelayStatus } from '../../../../shared/relay';

// The words of the relay panel, kept free of the page so they can be tested.
// No plan number is written here: every number shown comes from the lines the
// main process generates from its one table.

/** One limit as a sentence: where this profile stands against it. */
export function planLineText(line: PlanLine): string {
  const used = line.used.toLocaleString('en-US');
  if (line.limit === null) return `${line.label}: ${used} so far, with no limit.`;
  if (line.limit === 0) return `${line.label}: not part of this plan.`;
  const kept = line.grandfathered ? ' You keep what you already had; no more can be added.' : '';
  return `${line.label}: ${used} of ${line.limit.toLocaleString('en-US')}.${kept}`;
}

export const FEATURE_WORDS: Readonly<Record<keyof RelayFeatures, string>> = {
  push: 'Notifications on your other devices',
  mailPush: 'A nudge when new mail arrives, instead of waiting for the next check',
  inboundWebhooks: 'Receiving webhooks while this computer is not reachable from outside',
  remoteApprovals: 'Seeing approval requests on another device',
};

export const RELAY_PAGE_COPY = {
  title: 'Relay',
  none: 'There is no relay service yet. Nothing is connected and nothing is sent. Everything in this app works without one.',
  what:
    'A relay would be an optional online service that passes small encrypted messages between this computer and your other devices. The groundwork is built so it can be checked ahead of time; there is nothing to sign up for or buy.',
  never:
    'Whatever arrives through a relay is treated as information. In this version it can never answer an approval, give a bot a permission or reach a saved key: an answer sent from another device is written down and not acted on.',
  testOnly: 'This is a test build connected to a stand-in relay on this computer. No real relay service exists.',
  planHeading: 'What the plan allows',
  planNote: 'These are the limits this app would apply if a relay existed. They are not an offer.',
  devicesHeading: 'Paired devices',
  noDevices: 'No device is paired.',
  pair: 'Pair a device',
  pairHow: 'Enter this code on the other device. It works once and runs out in ten minutes.',
  waiting: 'Waiting for the other device…',
  sasHow: 'Both screens must show the same six digits. Confirm only if they match; if they do not, cancel.',
  confirm: 'They match: pair this device',
  cancel: 'Cancel',
  unpair: 'Unpair',
} as const;

export function statusText(status: RelayStatus): string {
  if (!status.available) return RELAY_PAGE_COPY.none;
  return status.message ?? '';
}
