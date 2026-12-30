import { exec } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, removeTempDirAsync } from '../fixtures/platform';
import { plantedPrograms } from '../fixtures/plantedPrograms';

/** The stand-ins that say when they were started. A start they leave out would make "it was not started" true by accident. */
describe('planted programs', () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir('wb-planted-');
  });
  afterEach(() => removeTempDirAsync(dir));

  it('each say that they were started, also when many are at the same moment', async () => {
    const planted = plantedPrograms(join(dir, 'started.txt'));
    const files = Array.from({ length: 12 }, (_, at) => planted.plant(join(dir, 'tools'), `tool${String(at)}`));
    const codes = await Promise.all(files.map((file) => new Promise((resolve) => exec(`"${file}"`, { cwd: dir }, (err) => resolve(err?.code ?? 0)))));
    expect(codes).toEqual(files.map(() => 0));
    expect(planted.started().sort()).toEqual([...files].sort());
    expect(planted.stoodIn()).toEqual(files.map(() => dir));
  });
});
