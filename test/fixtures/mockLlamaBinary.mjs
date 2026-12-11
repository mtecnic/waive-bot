// A stand-in for llama.cpp's `llama-server`, for tests. It takes the same
// arguments the app passes, binds where it is told, and answers the routes the
// managed-runner supervisor reads. It loads no model and generates nothing.
//
// Behaviour switches (environment, set by a test through the supervisor's
// extra environment):
//   MOCK_LLAMA_LOAD_MS      how long /health answers 503 "loading" (default 0)
//   MOCK_LLAMA_CRASH_AFTER_MS  exit with code 3 this long after it was first asked
//                              for its model list (the last question before "ready")
//   MOCK_LLAMA_CRASH_ONCE_FILE crash (as above) only while this file does not
//                              exist; the file is created just before exiting,
//                              so the next start stays up
//   MOCK_LLAMA_ARGS_FILE    write the received argument list and the names of
//                              the environment variables here as JSON
//   MOCK_LLAMA_REFUSE_MODEL "1": refuse the model file as if it were not a model
//   MOCK_LLAMA_IGNORE_TERM  "1": ignore SIGTERM, so only a forced stop ends it
import { createServer } from 'node:http';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { existsSync, statSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);

/** Value of the first of `names` present in the argument list. */
function option(names) {
  for (let i = 0; i < argv.length; i += 1) {
    if (names.includes(argv[i])) return argv[i + 1];
  }
  return undefined;
}
const flag = (names) => argv.some((arg) => names.includes(arg));

const modelPath = option(['-m', '--model']);
const context = Number(option(['-c', '--ctx-size']) ?? '4096');
const parallel = Math.max(1, Number(option(['-np', '--parallel']) ?? '1'));
const port = Number(option(['--port']) ?? '8080');
const host = option(['--host']) ?? '127.0.0.1';
const gpuLayers = option(['-ngl', '--gpu-layers', '--n-gpu-layers']);
const jinja = flag(['--jinja']);

if (process.env.MOCK_LLAMA_ARGS_FILE) {
  writeFileSync(process.env.MOCK_LLAMA_ARGS_FILE, JSON.stringify({ argv, envNames: Object.keys(process.env).sort(), pid: process.pid }));
}

/** Whether the model argument names a regular file. */
function modelIsFile() {
  try {
    return modelPath !== undefined && statSync(modelPath).isFile();
  } catch {
    return false;
  }
}
const isFile = modelIsFile();
if (!isFile || process.env.MOCK_LLAMA_REFUSE_MODEL === '1') {
  process.stderr.write(`error: failed to load model '${modelPath ?? ''}': no such file\n`);
  process.exit(1);
}
if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isFinite(context) || context < 1) {
  process.stderr.write('error: invalid argument\n');
  process.exit(1);
}

if (process.env.MOCK_LLAMA_IGNORE_TERM === '1') process.on('SIGTERM', () => undefined);

const modelId = modelPath.split(/[\\/]/).pop() ?? 'model.gguf';
const loadMs = Number(process.env.MOCK_LLAMA_LOAD_MS ?? '0');
const readyAt = Date.now() + (Number.isFinite(loadMs) ? loadMs : 0);
const perSlot = Math.floor(context / parallel);

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const server = createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0];
  const loading = Date.now() < readyAt;
  if (path === '/health') {
    if (loading) return json(res, 503, { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } });
    return json(res, 200, { status: 'ok' });
  }
  if (loading) return json(res, 503, { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } });
  if (path === '/props') {
    return json(res, 200, {
      default_generation_settings: { id: 0, n_ctx: perSlot, params: { n_predict: -1 } },
      total_slots: parallel,
      model_path: modelPath,
      chat_template: jinja ? '{{ messages }}' : '',
      chat_template_caps: jinja ? { supports_tools: true } : {},
      modalities: { vision: false },
      build_info: 'b0-stand-in',
      // Not a llama-server field: lets a test see what the stand-in was started with.
      stand_in: { context, parallel, gpuLayers: gpuLayers ?? null, jinja, host },
    });
  }
  if (path === '/v1/models') {
    armCrash();
    return json(res, 200, { object: 'list', data: [{ id: modelId, object: 'model', owned_by: 'llamacpp', meta: { n_ctx_train: 131072 } }] });
  }
  if (path === '/v1/chat/completions' && req.method === 'POST') {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const chunk = (delta, finish) =>
        `data: ${JSON.stringify({ id: 'chatcmpl-stand-in', object: 'chat.completion.chunk', model: modelId, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.write(chunk({ role: 'assistant', content: 'Hello from the stand-in runner.' }, null));
      res.write(chunk({}, 'stop'));
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stand-in', object: 'chat.completion.chunk', model: modelId, choices: [], usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    return undefined;
  }
  return json(res, 404, { error: { code: 404, message: 'File Not Found', type: 'not_found_error' } });
});

server.on('error', (err) => {
  process.stderr.write(`error: couldn't bind HTTP server socket, hostname: ${host}, port: ${port} (${err.code ?? 'unknown'})\n`);
  process.exit(1);
});
server.listen(port, host, () => {
  process.stderr.write(`main: server is listening on http://${host}:${port}\n`);
});

// The crash is counted from the moment the runner was asked for its model list, which is the last thing the
// supervisor asks before it calls the runner ready. Counting from the start of this process made the tests depend
// on how fast a process starts: where that takes longer than the delay (Windows), the "crash after it was ready"
// happened before it was ever ready.
const crashAfter = Number(process.env.MOCK_LLAMA_CRASH_AFTER_MS ?? '');
const onceFile = process.env.MOCK_LLAMA_CRASH_ONCE_FILE;
let crashArmed = process.env.MOCK_LLAMA_CRASH_AFTER_MS !== undefined && Number.isFinite(crashAfter) && (onceFile === undefined || !existsSync(onceFile));
function armCrash() {
  if (!crashArmed) return;
  crashArmed = false;
  setTimeout(() => {
    if (onceFile !== undefined) writeFileSync(onceFile, 'crashed');
    process.stderr.write('error: out of memory while evaluating (stand-in crash)\n');
    process.exit(3);
  }, crashAfter);
}
