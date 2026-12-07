// The store images' HTML (store/art.ts) carries caption text into single-quoted data-* attributes as JSON: a caption
// with an apostrophe must not end the attribute early.
import { describe, expect, it } from 'vitest';
import { marquee, type Captions } from '../../store/art';
import type { Brand } from '../../store/brand';

const brand: Brand = {
  name: 'Tabchef',
  tagline: 'Recipes for your tabs.',
  iconSvg: '<svg xmlns="http://www.w3.org/2000/svg"/>',
};
const captions = (legend: Captions['marquee']['legend']): Captions => ({
  screenshots: [],
  smallTile: { chips: [] },
  marquee: { tagline: 'The tab manager', ruleLabel: 'rule.yaml', before: 'Before', after: 'After', legend },
});
/** The value of `attr='…'` in `html`, with the HTML character references undone. */
const attr = (html: string, name: string): string => {
  const m = new RegExp(`${name}='([^']*)'`).exec(html);
  if (!m) throw new Error(`no ${name}`);
  return m[1]!.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
};

describe('marquee', () => {
  it('keeps a legend with an apostrophe inside its data-legend attribute', () => {
    const legend = { duplicate: "doesn't repeat", finished: 'done' };
    expect(JSON.parse(attr(marquee(brand, captions(legend), 'match: {}'), 'data-legend'))).toEqual(legend);
  });
});
