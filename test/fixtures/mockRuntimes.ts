import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';

export interface MockRuntime {
  port: number;
  rootUrl: string;
  /** Paths requested so far, in order. */
  requests: string[];
  close(): Promise<void>;
}

type Routes = Record<string, unknown>;

function listen(server: Server, wanted = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // Port 0: the OS picks a free port, so parallel test files cannot collide.
    server.listen(wanted, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    // Without this, close() waits for keep-alive and never-answered sockets.
    server.closeAllConnections();
  });
}

async function start(handler: (req: IncomingMessage, res: ServerResponse) => void, wanted = 0): Promise<MockRuntime> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    handler(req, res);
  });
  const port = await listen(server, wanted);
  return { port, rootUrl: `http://127.0.0.1:${String(port)}`, requests, close: () => closeServer(server) };
}

/** Serves fixed JSON bodies for GET paths; everything else is a 404, as on the real servers. */
function startJson(routes: Routes): Promise<MockRuntime> {
  return start((req, res) => {
    const url = req.url ?? '';
    // A route may name a full URL with its query; otherwise the query is ignored.
    const path = url in routes ? url : (url.split('?')[0] ?? '');
    if (req.method === 'GET' && path in routes) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(routes[path]));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
}

export interface MockOllamaOptions {
  /** The port of a stand-in that was closed before, for one that is started while the app is open. Default: a free one. */
  port?: number;
  /** Installed models (names as in /api/tags). */
  models?: string[];
  /** Models currently in memory; omit contextLength to emulate an older Ollama. */
  loaded?: Array<{ name: string; contextLength?: number }>;
  /** What /api/show reports as the most each model can hold (`model_info["<arch>.context_length"]`). Default 131072. */
  maxContext?: number;
  /** 'reject': /api/create answers 400, as an Ollama too old for `from` does. 'ignore-parameters': the copy is made without the setting. */
  create?: 'reject' | 'ignore-parameters';
  /**
   * Where chat requests (/v1/chat/completions) are passed on to, so the app
   * can really talk to a "model" here. Without it they answer 404. A copy
   * made with its own `num_ctx` is then also listed as loaded with that
   * window, as Ollama does once a model has answered.
   */
  chatUpstream?: string;
  /**
   * The window a model without a `num_ctx` of its own gets once it has answered a chat request (with
   * `chatUpstream`): it is then listed as loaded with it. Ollama gives 4096 on most computers. Without it only
   * `loaded` and the copies are listed.
   */
  defaultContext?: number;
  /**
   * What POST /api/pull does, called once per request; the test writes the answer through `call`. Without it a
   * model of two parts is pulled at once.
   */
  onPull?: (call: MockPullCall) => void;
}

/** One POST /api/pull, answered by the test. */
export interface MockPullCall {
  /** The body as it came. */
  body: Record<string, unknown>;
  /** The model it names. */
  model: string;
  /** One line of the answer. */
  line(entry: Record<string, unknown>): void;
  /** Progress of one part, as Ollama words it. Part 1 is the first. */
  part(part: number, completed: number, total: number): void;
  /** Bytes as they are, for an answer that is not what the interface describes. */
  raw(text: string): void;
  /** The model is there now, and the last word. */
  success(): void;
  /** Ends the answer in good order. */
  end(): void;
  /** Cuts the connection in the middle. */
  cut(): void;
  /** Refuses with a status and a body instead of an answer of lines. */
  refuse(status: number, body: unknown): void;
  /** Settles when the connection is closed, by whichever side: closing it is how a download is stopped. */
  closed: Promise<void>;
}

/** The digest of one part, as Ollama writes it. */
export function mockDigest(part: number): string {
  return `sha256:${part.toString(16).padStart(2, '0').repeat(32)}`;
}

export interface MockOllamaRuntime extends MockRuntime {
  /** JSON bodies of the POST and DELETE requests so far, with their paths, in order. */
  posts: Array<{ method: string; path: string; body: unknown }>;
  /** Installed model names now, copies made through /api/create included. */
  installed(): string[];
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(undefined);
      }
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Ollama as far as waivebot talks to it: the model lists, and the calls the
 * one-tap context fix uses. `/api/show` and `/api/create` follow Ollama's
 * published API (create with `from` and `parameters`; show returning the
 * parameters as text and `model_info`). Written from the documentation, not
 * recorded from a real server.
 */
export async function startMockOllama(opts: MockOllamaOptions = {}): Promise<MockOllamaRuntime> {
  // name -> parameters of that model (a copy carries the ones it was made with).
  const models = new Map<string, Record<string, unknown>>((opts.models ?? ['qwen3:14b']).map((name) => [name, {}]));
  const posts: MockOllamaRuntime['posts'] = [];
  const names = (): string[] => [...models.keys()];
  /** Models without a window of their own that have answered: in memory with the default one. */
  const answered = new Set<string>();
  const pull = opts.onPull ?? ((call: MockPullCall): void => {
    call.line({ status: 'pulling manifest' });
    call.part(1, 900, 900);
    call.part(2, 100, 100);
    call.line({ status: 'verifying sha256 digest' });
    call.line({ status: 'writing manifest' });
    call.success();
  });
  const runtime = await start((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (req.method === 'GET') {
      if (path === '/api/tags') return sendJson(res, 200, { models: names().map((name) => ({ name, model: name, size: 1, digest: 'x', details: { format: 'gguf' } })) });
      if (path === '/api/ps') {
        const copies = opts.chatUpstream === undefined ? [] : [...models.entries()].flatMap(([name, parameters]) => (typeof parameters['num_ctx'] === 'number' ? [{ name, contextLength: parameters['num_ctx'] }] : []));
        const { defaultContext } = opts;
        const plain = defaultContext === undefined ? [] : [...answered].map((name) => ({ name, contextLength: defaultContext }));
        return sendJson(res, 200, {
          models: [...(opts.loaded ?? []), ...plain, ...copies].map((m) => ({
            name: m.name,
            model: m.name,
            size: 1,
            size_vram: 1,
            expires_at: '2030-01-01T00:00:00Z',
            ...(m.contextLength === undefined ? {} : { context_length: m.contextLength }),
          })),
        });
      }
      if (path === '/v1/models') return sendJson(res, 200, { object: 'list', data: names().map((id) => ({ id, object: 'model', owned_by: 'library' })) });
      return sendJson(res, 404, { error: 'not found' });
    }
    void readBody(req).then((body) => {
      posts.push({ method: req.method ?? '', path, body });
      const fields = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
      const name = typeof fields.model === 'string' ? fields.model : '';
      if (req.method === 'POST' && path === '/api/show') {
        const parameters = models.get(name);
        if (parameters === undefined) return sendJson(res, 404, { error: `model '${name}' not found` });
        const lines = Object.entries(parameters).map(([key, value]) => `${key.padEnd(30)} ${String(value)}`);
        return sendJson(res, 200, {
          modelfile: `FROM ${name}`,
          ...(lines.length > 0 ? { parameters: lines.join('\n') } : {}),
          details: { format: 'gguf', family: 'qwen3' },
          model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': opts.maxContext ?? 131072 },
        });
      }
      if (req.method === 'POST' && path === '/api/create') {
        const from = typeof fields.from === 'string' ? fields.from : '';
        if (opts.create === 'reject') return sendJson(res, 400, { error: 'neither \'from\' or \'files\' was specified' });
        if (name === '' || !models.has(from)) return sendJson(res, 404, { error: `model '${from}' not found` });
        const parameters = typeof fields.parameters === 'object' && fields.parameters !== null ? (fields.parameters as Record<string, unknown>) : {};
        models.set(name, opts.create === 'ignore-parameters' ? {} : { ...models.get(from), ...parameters });
        return sendJson(res, 200, { status: 'success' });
      }
      if (req.method === 'POST' && path === '/api/pull') {
        const write = (text: string): void => {
          if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          res.write(text);
        };
        const line = (entry: Record<string, unknown>): void => write(`${JSON.stringify(entry)}\n`);
        pull({
          body: fields,
          model: name,
          line,
          part: (part, completed, total) => {
            const digest = mockDigest(part);
            // Ollama leaves out a figure that is zero.
            line({ status: `pulling ${digest.slice(7, 19)}`, digest, total, ...(completed > 0 ? { completed } : {}) });
          },
          raw: write,
          success: () => {
            models.set(name, {});
            line({ status: 'success' });
            res.end();
          },
          end: () => res.end(),
          cut: () => res.destroy(),
          refuse: (status, answer) => sendJson(res, status, answer),
          closed: new Promise((resolve) => res.once('close', () => resolve())),
        });
        return;
      }
      if (req.method === 'POST' && path === '/v1/chat/completions' && opts.chatUpstream !== undefined) {
        if (typeof models.get(name)?.['num_ctx'] !== 'number') answered.add(name);
        // Passed on as it came, and the answer streamed back as it comes.
        void fetch(`${opts.chatUpstream}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(
          async (upstream) => {
            res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
            if (upstream.body !== null) for await (const chunk of upstream.body) res.write(chunk);
            res.end();
          },
          () => sendJson(res, 502, { error: 'upstream not reachable' }),
        );
        return;
      }
      if (req.method === 'DELETE' && path === '/api/delete') {
        return models.delete(name) ? sendJson(res, 200, {}) : sendJson(res, 404, { error: `model '${name}' not found` });
      }
      return sendJson(res, 404, { error: 'not found' });
    });
  }, opts.port);
  return { ...runtime, posts, installed: names };
}

export interface MockLmStudioModel {
  key: string;
  type?: 'llm' | 'embedding';
  /** Context of each loaded instance; empty or omitted means not loaded. */
  loadedContexts?: number[];
  maxContext?: number;
  trainedForToolUse?: boolean;
  vision?: boolean;
}

export interface MockLmStudioOptions {
  models?: MockLmStudioModel[];
  /** The largest context a load call succeeds with; a larger one answers with an error, as a PC short of memory does. */
  loadLimit?: number;
  /** 'v1' serves /api/v1/models (and v0); 'v0' emulates an older build with only /api/v0/models. */
  api?: 'v1' | 'v0';
}

function lmStudioRoutes(models: MockLmStudioModel[], api: 'v1' | 'v0' | undefined): Routes {
  const v0 = {
    object: 'list',
    data: models.map((m) => {
      const ctx = m.loadedContexts?.[0];
      return {
        id: m.key,
        object: 'model',
        type: m.type === 'embedding' ? 'embeddings' : m.vision ? 'vlm' : 'llm',
        state: ctx === undefined ? 'not-loaded' : 'loaded',
        max_context_length: m.maxContext ?? 131072,
        ...(ctx === undefined ? {} : { loaded_context_length: ctx }),
        ...(m.trainedForToolUse === undefined ? {} : { capabilities: m.trainedForToolUse ? ['tool_use'] : [] }),
      };
    }),
  };
  const v1 = {
    models: models.map((m) => ({
      type: m.type ?? 'llm',
      publisher: 'mock',
      key: m.key,
      display_name: m.key,
      loaded_instances: (m.loadedContexts ?? []).map((context_length, i) => ({
        id: i === 0 ? m.key : `${m.key}:${String(i + 1)}`,
        config: { context_length },
      })),
      max_context_length: m.maxContext ?? 131072,
      format: 'gguf',
      ...(m.type === 'embedding'
        ? {}
        : { capabilities: { vision: m.vision ?? false, trained_for_tool_use: m.trainedForToolUse ?? true } }),
    })),
  };
  const routes: Routes = {
    '/api/v0/models': v0,
    '/v1/models': { object: 'list', data: models.map((m) => ({ id: m.key, object: 'model' })) },
  };
  if (api !== 'v0') routes['/api/v1/models'] = v1;
  return routes;
}

export interface MockLmStudioRuntime extends MockRuntime {
  /** Replaces what the server reports, as when a model finishes loading: the next request sees the new state. */
  setModels(models: MockLmStudioModel[]): void;
  /** JSON bodies of the POST requests so far, with their paths, in order. */
  posts: Array<{ path: string; body: unknown }>;
  /** What the server holds now, after any load and unload calls. */
  models(): MockLmStudioModel[];
}

/**
 * LM Studio's model lists, plus the v1 load and unload calls the one-tap
 * context fix uses (`POST /api/v1/models/load` with `context_length` and
 * `echo_load_config`; `POST /api/v1/models/unload` with `instance_id`), as
 * LM Studio's REST API pages describe them. Written from the documentation,
 * not recorded from a real server. With `api: 'v0'` those calls do not exist.
 */
export async function startMockLmStudio(opts: MockLmStudioOptions = {}): Promise<MockLmStudioRuntime> {
  let current = opts.models ?? [{ key: 'qwen/qwen3-14b', loadedContexts: [65536], trainedForToolUse: true }];
  const posts: MockLmStudioRuntime['posts'] = [];
  const runtime = await start((req, res) => {
    const url = req.url ?? '';
    const path = url.split('?')[0] ?? '';
    // Built on every request, so a load, an unload or setModels changes the next answer.
    const routes = lmStudioRoutes(current, opts.api);
    if (req.method === 'GET') {
      // A route may name a full address with its query; otherwise the query is ignored.
      const route = url in routes ? url : path;
      if (route in routes) return sendJson(res, 200, routes[route]);
      return sendJson(res, 404, { error: 'not found' });
    }
    void readBody(req).then((body) => {
      posts.push({ path, body });
      const fields = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
      if (opts.api === 'v0' || req.method !== 'POST') return sendJson(res, 404, { error: 'not found' });
      if (path === '/api/v1/models/unload') {
        const id = typeof fields.instance_id === 'string' ? fields.instance_id : '';
        // Instance ids are the model key, then "<key>:2" and so on, as in lmStudioRoutes.
        const key = id.replace(/:\d+$/, '');
        const model = current.find((m) => m.key === key);
        if (model === undefined || (model.loadedContexts ?? []).length === 0) return sendJson(res, 404, { error: { message: 'no such instance' } });
        current = current.map((m) => (m.key === key ? { ...m, loadedContexts: (m.loadedContexts ?? []).slice(0, -1) } : m));
        return sendJson(res, 200, { instance_id: id });
      }
      if (path === '/api/v1/models/load') {
        const key = typeof fields.model === 'string' ? fields.model : '';
        const model = current.find((m) => m.key === key);
        if (model === undefined) return sendJson(res, 404, { error: { message: 'model not found' } });
        const asked = typeof fields.context_length === 'number' ? fields.context_length : 4096;
        if (opts.loadLimit !== undefined && asked > opts.loadLimit) return sendJson(res, 500, { error: { message: 'failed to load model: insufficient memory' } });
        current = current.map((m) => (m.key === key ? { ...m, loadedContexts: [...(m.loadedContexts ?? []), asked] } : m));
        return sendJson(res, 200, {
          type: 'llm',
          instance_id: key,
          load_time_seconds: 0.1,
          status: 'loaded',
          ...(fields.echo_load_config === true ? { load_config: { context_length: asked } } : {}),
        });
      }
      return sendJson(res, 404, { error: 'not found' });
    });
  });
  return {
    ...runtime,
    posts,
    models: () => current,
    setModels(models) {
      current = models;
    },
  };
}

export interface MockLlamaCppOptions {
  nCtx?: number;
  modelId?: string;
  vision?: boolean;
  /** chat_template_caps.supports_tools; omitted leaves the caps object empty. */
  supportsTools?: boolean;
}

export function startMockLlamaCpp(opts: MockLlamaCppOptions = {}): Promise<MockRuntime> {
  const id = opts.modelId ?? 'qwen3-14b-q4_k_m.gguf';
  return startJson({
    '/props': {
      default_generation_settings: { id: 0, n_ctx: opts.nCtx ?? 65536, params: { n_predict: -1 } },
      total_slots: 1,
      model_path: `/models/${id}`,
      chat_template: '...',
      chat_template_caps: opts.supportsTools === undefined ? {} : { supports_tools: opts.supportsTools },
      modalities: { vision: opts.vision ?? false },
      build_info: 'b1-mock',
      is_sleeping: false,
    },
    '/v1/models': {
      object: 'list',
      data: [{ id, object: 'model', owned_by: 'llamacpp', meta: { n_ctx_train: 131072 } }],
    },
  });
}

export interface MockGenericOptions {
  /** maxModelLen emulates vLLM; leave it out for servers that expose no context. */
  models?: Array<{ id: string; maxModelLen?: number }>;
  basePath?: string;
}

export function startMockGeneric(opts: MockGenericOptions = {}): Promise<MockRuntime> {
  const models = opts.models ?? [{ id: 'mock-model' }];
  return startJson({
    [`${opts.basePath ?? '/v1'}/models`]: {
      object: 'list',
      data: models.map((m) => ({
        id: m.id,
        object: 'model',
        owned_by: 'mock',
        ...(m.maxModelLen === undefined ? {} : { max_model_len: m.maxModelLen }),
      })),
    },
  });
}

export interface MockUnnamedServerOptions {
  modelId?: string;
  /** The window the server states; left out, it states none. */
  context?: number;
}

/**
 * An SGLang server whose model list names nobody (`owned_by` is not
 * "sglang"): only its own `/get_model_info` tells what it is. The window is
 * in `/server_info`. Shapes written from SGLang's documentation, not
 * recorded from a running server.
 */
export function startMockSglang(opts: MockUnnamedServerOptions = {}): Promise<MockRuntime> {
  const id = opts.modelId ?? 'served-model';
  return startJson({
    '/v1/models': { object: 'list', data: [{ id, object: 'model', owned_by: 'organization-owner', root: id }] },
    '/get_model_info': { model_path: `/models/${id}`, tokenizer_path: `/models/${id}`, is_generation: true },
    ...(opts.context === undefined ? {} : { '/server_info': { max_total_num_tokens: opts.context } }),
  });
}

/**
 * A vLLM server reached through something that rewrote `owned_by` (a proxy,
 * a renamed deployment): the list no longer says "vllm", `/version` still
 * does. Shape written from vLLM's documentation, not recorded.
 */
export function startMockVllmUnnamed(opts: MockUnnamedServerOptions = {}): Promise<MockRuntime> {
  const id = opts.modelId ?? 'served-model';
  return startJson({
    '/v1/models': { object: 'list', data: [{ id, object: 'model', owned_by: 'my-company', ...(opts.context === undefined ? {} : { max_model_len: opts.context }) }] },
    '/version': { version: '0.11.0' },
  });
}

/** Arbitrary fixed JSON routes, for servers that imitate part of another runtime's API. */
export function startMockJson(routes: Record<string, unknown>): Promise<MockRuntime> {
  return startJson(routes);
}

/** Accepts connections and reads requests but never responds, to exercise the probe timeout. */
export function startSilentServer(): Promise<MockRuntime> {
  return start(() => {
    /* intentionally never answers */
  });
}

/** Answers every path with 200 and a non-JSON body. */
export function startGarbageServer(): Promise<MockRuntime> {
  return start((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>not a model server</html>');
  });
}

/** A port that was free a moment ago and has nothing listening on it. */
export async function getDeadPort(): Promise<number> {
  const server = createTcpServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export interface HangingTcpServer {
  port: number;
  /** Connections accepted since start. */
  accepted(): number;
  /** Connections still open right now. */
  open(): number;
  close(): Promise<void>;
}

/**
 * A raw TCP listener that accepts every connection and then says nothing:
 * the port looks open to a connect scan but never completes an HTTP exchange.
 * It counts sockets so a test can prove the client let go of them.
 */
export async function startHangingTcpServer(): Promise<HangingTcpServer> {
  let accepted = 0;
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    accepted++;
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    // Swallow whatever is sent; never write back.
    socket.resume();
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  return {
    port,
    accepted: () => accepted,
    open: () => sockets.size,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

/**
 * A llama-server model list as one real server returned it (ids made
 * neutral): the window that was loaded is under `meta.n_ctx`, far below
 * `meta.n_ctx_train`, and nothing at the top level names it.
 */
export const LLAMACPP_MODELS_CASE = {
  models: [
    {
      name: 'recorded-model',
      model: 'recorded-model',
      modified_at: '',
      size: '',
      digest: '',
      type: 'model',
      description: '',
      tags: [''],
      capabilities: ['completion'],
      parameters: '',
      details: { parent_model: '', format: 'gguf', family: '', families: [''], parameter_size: '', quantization_level: '' },
    },
  ],
  object: 'list',
  data: [
    {
      id: 'recorded-model',
      aliases: ['recorded-model'],
      tags: [],
      object: 'model',
      created: 1787285183,
      owned_by: 'llamacpp',
      meta: {
        vocab_type: 2,
        n_vocab: 129280,
        n_ctx: 163840,
        n_ctx_train: 1048576,
        n_embd: 4096,
        n_params: 284334567511,
        size: 104202502492,
        ftype: 'IQ3_XXS - 3.0625 bpw',
      },
    },
  ],
};

/** A vLLM model list as one real server returned it (id made neutral): the window is `max_model_len` on the entry. */
export const VLLM_MODELS_CASE = {
  object: 'list',
  data: [
    {
      id: 'recorded-model',
      object: 'model',
      created: 1786861827,
      owned_by: 'vllm',
      root: 'recorded-model',
      parent: null,
      max_model_len: 262144,
      permission: [
        {
          id: 'modelperm-0001',
          object: 'model_permission',
          created: 1786861827,
          allow_create_engine: false,
          allow_sampling: true,
          allow_logprobs: true,
          allow_search_indices: false,
          allow_view: true,
          allow_fine_tuning: false,
          organization: '*',
          group: null,
          is_blocking: false,
        },
      ],
    },
  ],
};

export interface MockRoute {
  status?: number;
  /** Objects are sent as JSON, strings as they are. */
  body: unknown;
  /** Send the head and keep the body open, as a server that has started to stream does. */
  holdOpen?: boolean;
}

export interface MockRoutesRuntime extends MockRuntime {
  /** Method and path of every request, in order, e.g. "POST /tokenize". */
  calls: string[];
  /** Parsed JSON bodies of POST requests, in order. */
  posted: unknown[];
  /** How many held-open responses the client has closed. */
  closedByClient(): number;
}

/** Fixed answers by "METHOD /path"; everything else is a 404. For servers that answer POST routes such as /tokenize. */
export async function startMockRoutes(routes: Record<string, MockRoute>): Promise<MockRoutesRuntime> {
  const calls: string[] = [];
  const posted: unknown[] = [];
  let closed = 0;
  const runtime = await start((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const key = `${req.method ?? 'GET'} ${path}`;
    calls.push(key);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'POST') {
        try {
          posted.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
        } catch {
          posted.push(undefined);
        }
      }
      const route = routes[key];
      if (route === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      if (route.holdOpen === true) {
        res.writeHead(route.status ?? 200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"index":0,"delta":{"content":"."},"finish_reason":null}]}\n\n');
        res.on('close', () => {
          closed += 1;
        });
        return;
      }
      const text = typeof route.body === 'string' ? route.body : JSON.stringify(route.body);
      res.writeHead(route.status ?? 200, { 'content-type': typeof route.body === 'string' ? 'text/plain' : 'application/json' });
      res.end(text);
    });
  });
  return { ...runtime, calls, posted, closedByClient: () => closed };
}
