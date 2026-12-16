import { describe, expect, it } from 'vitest';
import { NAV_GROUP, navItemsFor } from '../../../src/renderer/src/shell/navItems';

/** The menu on the left leaves a little room between groups of places. The groups are data, so they are checked as data. */
describe('the groups of the menu', () => {
  const all = { simple: false, reviewsWaiting: 1, reviewedBots: 1 };

  it('give every place a group, and keep each group together in the order the places are listed', () => {
    const groups = navItemsFor(all).map((item) => NAV_GROUP[item.view]);
    expect(groups.every((group) => typeof group === 'string')).toBe(true);
    // A group that has ended does not start again further down.
    const runs = groups.filter((group, index) => index === 0 || group !== groups[index - 1]);
    expect(runs).toEqual([...new Set(runs)]);
    expect(runs).toEqual(['daily', 'bots', 'reach', 'record']);
  });

  it('start with the two places an owner uses every day', () => {
    const everyday = navItemsFor({ simple: true, reviewsWaiting: 0, reviewedBots: 0 }).filter((item) => NAV_GROUP[item.view] === 'daily');
    expect(everyday.map((item) => item.view)).toEqual(['chat', 'approvals']);
  });
});
