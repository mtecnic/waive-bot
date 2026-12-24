// The scorecard: how well one real model does the jobs under test/evals/tasks. Needs a model server that speaks
// the OpenAI-compatible protocol (Ollama, LM Studio, llama-server, vLLM, or a hosted service).
//
//   node scripts/scorecard.mjs                                  looks for a server on this PC and lists its models
//   node scripts/scorecard.mjs --model <name>                   uses the server it finds
//   node scripts/scorecard.mjs --url <address> --model <name>   uses this one
//
// A key for a hosted service is read from the environment (WAIVEBOT_EVAL_KEY), never from the command line, where
// it would stay in the history. Mail, web pages, documents and the database are made up and served on this PC.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const HELP = `Usage: node scripts/scorecard.mjs [--url <address>] [--model <name>] [--runs 3] [--job <name>] [--context <tokens>] [--minutes 10]

  --url      The model server, for example http://127.0.0.1:11434/v1. Left out: the usual local addresses are tried.
  --model    The model's name, as the server lists it. Left out: the names are shown.
  --runs     How often each job is run (3). One run says little: a model does not do the same thing twice.
  --job      Only this job; may be given more than once. The names are the folders in test/evals/tasks.
  --context  The model's real window in tokens, when the server does not say.
  --minutes  The longest one message may take (10).

A hosted service's key goes in the environment variable WAIVEBOT_EVAL_KEY. A hosted model costs what its service asks.`;

const stop = (message) => {
  console.error(message);
  process.exit(1);
};

let options;
try {
  options = parseArgs({
    options: {
      url: { type: 'string' },
      model: { type: 'string' },
      runs: { type: 'string', default: '3' },
      job: { type: 'string', multiple: true, default: [] },
      context: { type: 'string' },
      minutes: { type: 'string', default: '10' },
      help: { type: 'boolean', default: false },
    },
  }).values;
} catch (err) {
  stop(`${err.message}\n\n${HELP}`);
}
if (options.help) {
  console.log(HELP);
  process.exit(0);
}
const whole = (name, least, most) => {
  const value = Number(options[name]);
  if (!Number.isInteger(value) || value < least || value > most) stop(`--${name} takes a whole number from ${least} to ${most}.`);
  return value;
};
const runs = whole('runs', 1, 50);
const minutes = whole('minutes', 1, 120);
if (options.context !== undefined) whole('context', 1024, 2_000_000);
for (const job of options.job) if (!existsSync(join(root, 'test', 'evals', 'tasks', job, 'task.json'))) stop(`There is no job called "${job}" in test/evals/tasks.`);

const key = process.env.WAIVEBOT_EVAL_KEY?.trim() ?? '';
/** The names a server lists, or null when nothing answers there. */
const modelsAt = async (url, timeoutMs) => {
  try {
    const res = await fetch(`${url}/models`, { headers: key === '' ? {} : { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = await res.json();
    return Array.isArray(body?.data) ? body.data.map((model) => model?.id).filter((id) => typeof id === 'string') : null;
  } catch {
    return null;
  }
};

let url = options.url?.trim().replace(/\/+$/, '');
let model = options.model?.trim();
if (url !== undefined) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    stop(`"${options.url}" is not an address. Example: http://127.0.0.1:11434/v1`);
  }
  if (!/^https?:$/.test(parsed.protocol)) stop('The address starts with http:// or https://.');
  if (parsed.username !== '' || parsed.password !== '') stop('Leave the key out of the address and put it in WAIVEBOT_EVAL_KEY.');
  if (parsed.pathname === '/') url = `${url}/v1`;
  if (model === undefined) {
    const names = await modelsAt(url, 10_000);
    stop(names === null ? `Say which model with --model. ${url} did not list any.` : `Say which model with --model. This server has:\n${names.map((name) => `  ${name}`).join('\n')}`);
  }
} else {
  // The addresses these programs use unless told otherwise. Only this PC is asked.
  const usual = [
    ['Ollama', 'http://127.0.0.1:11434/v1'],
    ['LM Studio', 'http://127.0.0.1:1234/v1'],
    ['llama-server', 'http://127.0.0.1:8080/v1'],
    ['vLLM', 'http://127.0.0.1:8000/v1'],
  ];
  const found = (await Promise.all(usual.map(async ([label, address]) => ({ label, address, names: await modelsAt(address, 3000) })))).filter((server) => (server.names?.length ?? 0) > 0);
  if (found.length === 0) stop(`No model server answered on this PC. Start it, or give its address with --url.\n\n${HELP}`);
  const list = found.map((server) => `${server.label} at ${server.address}:\n${server.names.map((name) => `  ${name}`).join('\n')}`).join('\n');
  if (model === undefined) stop(`Say which model with --model. Found:\n${list}`);
  const holds = found.filter((server) => server.names.includes(model));
  if (holds.length === 0) stop(`No server on this PC lists "${model}". Found:\n${list}`);
  url = holds[0].address;
}

const file = join(root, 'test', 'evals', 'scorecard.md');
rmSync(file, { force: true });
console.log(`Running the jobs with ${model} at ${url}, ${runs} time${runs === 1 ? '' : 's'} each. On an ordinary PC this can take an hour or more; Ctrl+C stops it and keeps what was found.\n`);
const result = spawnSync(process.execPath, [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--config', 'vitest.scorecard.config.ts'], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    VITE_CONFIG_NATIVE_IGNORE_WARNING: 'true',
    WAIVEBOT_EVAL_URL: url,
    WAIVEBOT_EVAL_MODEL: model,
    WAIVEBOT_EVAL_RUNS: String(runs),
    WAIVEBOT_EVAL_TURN_SECONDS: String(minutes * 60),
    WAIVEBOT_EVAL_JOBS: options.job.join(','),
    WAIVEBOT_EVAL_CONTEXT: options.context ?? '',
  },
});
if (existsSync(file)) console.log(`\n${readFileSync(file, 'utf8')}\nAlso in ${file}`);
process.exit(result.status ?? 1);
