import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WINDOWS } from './platform';

/**
 * Real programs for a real PATH that say when they were started: each writes its own path into a file. For tests
 * about what the app starts outside every container, where "it was not started" is the whole point.
 *
 * On Windows they are `.cmd` files, which PATH finds under the same bare name (PATHEXT), so nothing here is
 * skipped there.
 */
export interface Planted {
  /** Puts a program that works into `dir`, and gives its path. `then`: what it hands its arguments to, by its full path. `uses`: a program it looks up on PATH itself. */
  plant(dir: string, name: string, more?: { then?: string; uses?: string }): string;
  /** Every program that was started, by its path, in order. */
  started(): string[];
  /** The folder each of them stood in when it was started. */
  stoodIn(): string[];
}

/** Spelled as PATHEXT has it: a look along PATH puts names together from that, and the tests compare whole paths. */
const EXTENSION = WINDOWS ? ((process.env['PATHEXT'] ?? '').split(';').find((ext) => ext.toLowerCase() === '.cmd') ?? '.CMD') : '';

/**
 * Lines of a `.cmd` file that add `text` to `file`. Of several programs started at the same moment only one can have
 * the file open for `>>`, and `cmd` goes on without the line of the others: such a start would not be on record. So it
 * is tried until it is written, and a program that cannot say that it was started fails.
 */
const addLine = (label: string, file: string, text: string): string[] => [
  'set planted_tries=0',
  `:${label}`,
  'set /a planted_tries+=1',
  `>>"${file}" echo ${text}&& goto done_${label}`,
  `if %planted_tries% lss 2000 goto ${label}`,
  'exit /b 97',
  `:done_${label}`,
];

export function plantedPrograms(record: string): Planted {
  const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line !== '') : []);
  return {
    plant(dir, name, more = {}) {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${name}${EXTENSION}`);
      const script = WINDOWS
        ? ['@echo off', ...addLine('planted_file', record, file), ...addLine('planted_cwd', `${record}.cwd`, '%cd%'), ...(more.uses !== undefined ? [`call ${more.uses}`] : []), ...(more.then !== undefined ? [`"${more.then}" %*`, 'exit /b %errorlevel%'] : ['exit /b 0'])]
        : ['#!/bin/sh', `echo '${file}' >> '${record}'`, `pwd >> '${record}.cwd'`, ...(more.uses !== undefined ? [more.uses] : []), more.then !== undefined ? `exec '${more.then}' "$@"` : 'exit 0'];
      writeFileSync(file, `${script.join(WINDOWS ? '\r\n' : '\n')}\n`);
      if (!WINDOWS) chmodSync(file, 0o755);
      return file;
    },
    started: () => lines(record),
    stoodIn: () => lines(`${record}.cwd`),
  };
}

/** Puts `value` into this process's PATH, under the name it has there, and gives back what puts the old one back. */
export function withPath(value: string): () => void {
  const name = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const before = process.env[name];
  process.env[name] = value;
  return () => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  };
}

/** This process's PATH as it is. */
export const pathNow = (): string => process.env['PATH'] ?? '';
