import { MAX_MEANING_LINES } from '../../../../shared/meaning';
import type { MeaningEnded, MeaningModel, MeaningStatus, MeaningTrouble } from '../../../../shared/meaning';
import { MEANING_OFFER, MEANING_OFFER_DATE } from '../../../../shared/modelOffers';
import { dayWords, sizeWords } from '../modelDownload/copy';

/**
 * Words of "Find by meaning" on the Memory page. Held to the same plain language as the guide
 * (test/unit/onboardingCopy.test.ts). Nothing a service wrote is shown here except names of models.
 */

const number = (n: number): string => n.toLocaleString('en-US');
const lines = (n: number): string => (n === 1 ? '1 line' : `${number(n)} lines`);

/** "OpenAI (api.example.com)": who it is, and where that is. What is not known is not guessed at. */
const named = (model: MeaningModel): string =>
  model.passedOn !== true ? `${model.service} (${model.host})` : model.host === '' ? `a service on the internet that ${model.service} does not name` : `the internet service behind ${model.service} (${model.host})`;

export const words = {
  title: 'Find by meaning',
  intro: 'A search finds lines that share a word with what you look for. With a model chosen here, it also finds lines that mean the same in other words. Your bots search in the same way.',
  label: 'Model',
  off: 'Off',
  gone: (name: string): string => `${name} (not available)`,
  reading: 'Asking your AI services which models they have\u2026',
  listFailed: 'waivebot could not find out which models there are.',
  again: 'Ask again',
  silent: (services: readonly string[]): string => `No answer from ${services.join(', ')}, so ${services.length === 1 ? 'its' : 'their'} models are missing from the list.`,
  none: 'None of your AI services has a model for this. It takes a special kind of model, not the kind that answers you. Ollama has such models for free, and they run on your own PC.',
  ended: ({ service, why }: MeaningEnded): string =>
    why === 'moved'
      ? `The address of ${service} was changed, so finding by meaning was switched off. Choose the model again to go on.`
      : why === 'passed-on'
        ? `${service} now passes the chosen model on to a service on the internet, so finding by meaning was switched off. Choose the model again to go on.`
        : `${service} was removed, so finding by meaning was switched off. Choose another model to go on.`,
  notSaved: 'That could not be saved. Please try again.',
  /** Behind the name of a model that runs somewhere else. */
  place: (model: MeaningModel): string => (model.where === 'online' ? `${model.name}, on the internet` : model.where === 'network' ? `${model.name}, in your network` : model.name),

  askTitle: (model: MeaningModel): string => `Send the memory to ${model.service}?`,
  ask: (model: MeaningModel): string =>
    `This model does not run on this PC. To find by meaning, waivebot sends every line of memory, of all your bots, to ${named(model)}. What you and your bots search for goes there as well. A line is sent once, and again only after it was changed.${model.where === 'online' ? ` ${model.service} may charge for it. Your limits in Settings count it.` : ''}`,
  yes: (model: MeaningModel): string => `Yes, send it to ${model.service}`,
  no: 'No, leave it as it is',

  offer: `None of your AI services has a model for this yet. Ollama can download a small one, ${MEANING_OFFER.label}: about ${sizeWords(MEANING_OFFER.downloadBytes)}, for many languages. It runs on this PC, so your memory stays here. Nothing is downloaded until you press the button.`,
  untested: `We took it from Ollama\u2019s own page on ${dayWords(MEANING_OFFER_DATE)} and have not tried it with waivebot.`,
  downloaded: (label: string): string => `${label} is on this PC now.`,
  use: 'Find by meaning with it',

  starting: 'It is on. waivebot looks through the memory in a moment.',
  working: (status: MeaningStatus): string => `Getting ready: ${number(status.ready)} of ${lines(status.lines)} done. Lines that are not ready are found by their words.`,
  ready: (status: MeaningStatus): string => (status.lines === 0 ? 'It is on. There is nothing in memory yet.' : `It is on. ${status.ready === 1 ? '1 line of memory is' : `${number(status.ready)} lines of memory are`} found by meaning too.`),
  leftOut: (n: number): string => `Memory has more than ${number(MAX_MEANING_LINES)} lines. ${n === 1 ? 'The oldest one is' : `The oldest ${number(n)} are`} found by their words only.`,
  unsaved: 'waivebot cannot save what it prepares for this on this PC, so it prepares it again at every start.',
  skipped: (n: number): string => `The model did not take ${lines(n)}. ${n === 1 ? 'It is' : 'They are'} found by their words only.`,
  trouble: {
    'no-service': 'Finding by meaning is not working: the service of the chosen model is switched off or was removed. A search finds words only.',
    key: 'Finding by meaning is not working: the service did not accept your key, or none is saved. Look at it in Settings. Until then a search finds words only.',
    'no-model': 'Finding by meaning is not working: the service does not have the chosen model any more. Choose another one. Until then a search finds words only.',
    unreachable: 'Finding by meaning is not working: the service does not answer. waivebot keeps trying. Until then a search finds words only.',
    slow: 'Finding by meaning is not working: the service takes too long to answer. waivebot keeps trying. Until then a search finds words only.',
    refused: 'Finding by meaning is not working: the service turned the request down. waivebot keeps trying. Until then a search finds words only.',
    'bad-answer': 'Finding by meaning is not working: the service sent something waivebot cannot use. Another model may work. Until then a search finds words only.',
    budget: 'Finding by meaning is not working: one of your limits in Settings is used up. Until there is room again, a search finds words only.',
    'not-saved': 'Finding by meaning is not working: waivebot cannot save what it prepares for this right now. Another program may be using the file, or the disk is full. waivebot keeps trying. Until then, for some lines of memory, a search finds words only.',
    'once-a-day': 'Finding by meaning is not working: waivebot cannot save what it prepares for this on this PC, and it sends all of the memory to a service only once a day. Until tomorrow a search finds words only.',
    paused: 'Finding by meaning is not working: all bots are paused. Until you let them go on, a search finds words only.',
  } satisfies Record<MeaningTrouble, string>,
} as const;

/** What stands under the choice while a model is chosen: one sentence on how it is going, and what is left out. */
export function statusWords(status: MeaningStatus): { main: string; more: string[] } {
  const waiting = status.lines - status.ready - status.skipped;
  const main = status.trouble !== null ? words.trouble[status.trouble] : !status.looked ? words.starting : waiting > 0 ? words.working(status) : words.ready(status);
  const unsaved = !status.saved && status.trouble !== 'once-a-day';
  return { main, more: [...(unsaved ? [words.unsaved] : []), ...(status.leftOut > 0 ? [words.leftOut(status.leftOut)] : []), ...(status.skipped > 0 ? [words.skipped(status.skipped)] : [])] };
}
