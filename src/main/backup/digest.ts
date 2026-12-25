import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { openPlain, pour } from './files';

/**
 * One digest over a file, or over a folder with all that is in it: names,
 * sizes and content. A link or anything else that is neither a file nor a
 * folder has no place in a prepared restore, so it is an error.
 */
export async function digestOf(path: string): Promise<string> {
  const hash = createHash('sha256');
  const look = async (abs: string, name: string): Promise<void> => {
    const info = await lstat(abs);
    if (info.isDirectory()) {
      const names = (await readdir(abs)).sort();
      hash.update(`d ${JSON.stringify(name)} ${names.length}\n`);
      for (const inner of names) await look(join(abs, inner), name === '' ? inner : `${name}/${inner}`);
    } else if (info.isFile()) {
      const own = createHash('sha256');
      const file = await openPlain(abs);
      let size = 0;
      try {
        await pour(file, Number.MAX_SAFE_INTEGER, (data) => {
          own.update(data);
          size += data.length;
          return Promise.resolve();
        });
      } finally {
        await file.close();
      }
      hash.update(`f ${JSON.stringify(name)} ${size} ${own.digest('hex')}\n`);
    } else throw new Error('A prepared restore holds something that is not a file.');
  };
  await look(path, '');
  return hash.digest('hex');
}
