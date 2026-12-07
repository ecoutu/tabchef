// The store images (docs/store/images, rendered by npm run store:assets) and the places that name them stay in step:
// renaming a screenshot in store/captions.json must not leave a doc pointing at the old file, or the old file behind.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Captions } from '../../store/art';

const ROOT = join(__dirname, '../..');
const IMAGES = 'docs/store/images';
const TILES = ['promo-small-440x280.png', 'promo-marquee-1400x560.png'];
const captions = JSON.parse(readFileSync(join(ROOT, 'store/captions.json'), 'utf8')) as Captions;
const rendered = [...captions.screenshots.map((s) => s.file), ...TILES];
const docs = execFileSync('git', ['ls-files', '-z', '--', '*.md'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0')
  .filter((f) => f !== '' && !f.startsWith('docs/superpowers/') && f !== 'CHANGELOG.md');

describe('store images', () => {
  it('holds exactly the images store:assets renders', () => {
    const onDisk = readdirSync(join(ROOT, IMAGES))
      .filter((f) => f.endsWith('.png'))
      .sort();
    expect(onDisk).toEqual([...rendered].sort());
  });

  it("are all in the listing's Graphic assets table, screenshots in caption order", () => {
    const listing = readFileSync(join(ROOT, 'docs/store/listing.md'), 'utf8');
    const named = [...listing.matchAll(new RegExp(`\`${IMAGES}/([\\w.-]+\\.png)\``, 'g'))].map((m) => m[1]);
    expect(named).toEqual(rendered);
  });

  for (const f of docs) {
    it(`${f} names only images that exist`, () => {
      const text = readFileSync(join(ROOT, f), 'utf8');
      for (const m of text.matchAll(new RegExp(`${IMAGES}/([\\w.-]+\\.png)`, 'g'))) {
        expect(existsSync(join(ROOT, IMAGES, m[1]!)), `${f} names ${m[0]}`).toBe(true);
      }
    });
  }
});
