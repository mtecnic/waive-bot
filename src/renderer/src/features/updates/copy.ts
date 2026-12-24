import type { UpdateStatus } from '../../../../shared/updates';

/** The words about a newer version, apart from the page so they can be read and tested on their own. */
export const updateCopy = {
  title: 'New versions',
  check: 'Tell me when there is a newer version of waivebot',
  off: 'Off: waivebot does not ask. To see for yourself whether there is a newer version, look at the page of the project.',
  on: 'waivebot asks github.com for the number of the newest version, shortly after it starts and then once a day. GitHub sees the internet address of this computer, as with any page you open. Nothing about you, your bots or the version you have is sent. waivebot never downloads or installs a new version by itself.',
  look: 'Look now',
  looking: 'Looking…',
  open: 'Open the page of the new version',
  notNow: 'Not now',
  openFailed: 'The page could not be opened in your browser.',
} as const;

/** The bar across the top of the window. */
export function newerVersionText(status: Pick<UpdateStatus, 'newest' | 'current'>): string {
  return `waivebot ${status.newest ?? ''} is out. You have ${status.current}. Nothing changes until you install it yourself.`;
}

/** One line under the switch: which version runs, and what the last look found. `when` is the time of it, written out. */
export function lookText(status: UpdateStatus, when: string): string {
  const have = `You have version ${status.current}.`;
  switch (status.outcome) {
    case undefined:
      return have;
    case 'newer':
      return `${have} Version ${status.newest ?? ''} is out (asked ${when}).`;
    case 'current':
      return `${have} There is no newer one (asked ${when}).`;
    case 'none':
      return `${have} No version has been published yet (asked ${when}).`;
    case 'failed':
      return `${have} github.com gave no usable answer (asked ${when}). waivebot asks again in an hour.`;
  }
}
