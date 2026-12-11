#!/usr/bin/env node
/**
 * A stand-in for the `docker` program. It starts no container. It writes
 * down exactly what it was started with (one JSON line per start, in the
 * file MOCK_DOCKER_LOG names) and answers the few sub-commands the Docker
 * backend uses, so that the backend's argument list and its handling of
 * time-outs and left-over containers can be tested without Docker.
 *
 * MOCK_DOCKER_MODE:
 *   ok        (default) `run` prints the command it was given, and whatever arrives on standard input when `-i` is there
 *   down      `version` fails, as when the Docker service is not running
 *   conflict  the first `run` fails the way Docker does when the container name is taken
 *   hang      `run` never ends by itself
 *   exit7     `run` ends with exit code 7 and a line on standard error
 *
 * This says nothing about what a real Docker does with the same arguments.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { setInterval } from 'node:timers';

const argv = process.argv.slice(2);
const logFile = process.env.MOCK_DOCKER_LOG;
const mode = process.env.MOCK_DOCKER_MODE ?? 'ok';
const earlier = (() => {
  try {
    return readFileSync(logFile, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
  } catch {
    return [];
  }
})();
if (logFile) appendFileSync(logFile, `${JSON.stringify({ argv, env: Object.keys(process.env).sort(), cwd: process.cwd() })}\n`);

const sub = argv[0];
if (sub === 'version') {
  if (mode === 'down') {
    process.stderr.write('Cannot connect to the Docker daemon. Is the docker daemon running?\n');
    process.exit(1);
  }
  process.stdout.write('27.0.0-mock\n');
  process.exit(0);
}
if (sub === 'rm') process.exit(0);
if (sub === 'run') {
  const name = argv[argv.indexOf('--name') + 1];
  if (mode === 'conflict' && !earlier.some((entry) => entry.argv[0] === 'run')) {
    process.stderr.write(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use by container "abc".\n`);
    process.exit(125);
  }
  if (mode === 'exit7') {
    process.stderr.write('the command failed\n');
    process.exit(7);
  }
  if (mode === 'hang') {
    setInterval(() => undefined, 1000);
  } else {
    const image = process.env.MOCK_DOCKER_IMAGE;
    const at = image ? argv.lastIndexOf(image) : -1;
    process.stdout.write(`MOCK RAN ${JSON.stringify(at === -1 ? [] : argv.slice(at + 1))}\n`);
    if (argv.includes('-i')) {
      process.stdin.pipe(process.stdout);
      process.stdin.on('end', () => process.exit(0));
    } else process.exit(0);
  }
} else {
  process.stderr.write(`mock docker: unknown command ${String(sub)}\n`);
  process.exit(64);
}
