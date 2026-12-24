/**
 * Minimal Discord HTTP client: only the calls the bot needs, over `fetch`.
 *
 * Verified against Discord's documentation (github.com/discord/discord-api-docs,
 * folder `developers/`):
 * - reference.mdx: API versions 10 and 9 are "Available"; this client uses v10
 *   (the base address comes from shared/discord.ts). Bots authenticate with
 *   `Authorization: Bot <token>`.
 * - topics/rate-limits.mdx: per-route limits are reported in
 *   `X-RateLimit-Remaining`, `X-RateLimit-Reset-After` (seconds, may have
 *   decimals) and `X-RateLimit-Bucket`; a 429 carries `retry_after` (seconds,
 *   float) and `global` in its JSON body plus a `Retry-After` header.
 */

export type DiscordRestErrorKind =
  'auth' | 'forbidden' | 'not_found' | 'rate_limit' | 'bad_request' | 'server' | 'network';

export class DiscordRestError extends Error {
  readonly kind: DiscordRestErrorKind;
  readonly status: number | undefined;
  /** For 'rate_limit': how long Discord wants to be left alone, where that is known. */
  readonly retryAfterMs: number | undefined;

  constructor(kind: DiscordRestErrorKind, message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = 'DiscordRestError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface DiscordApplication {
  id: string;
  name?: string;
}

export interface DiscordPartialGuild {
  id: string;
  name: string;
}

export interface DiscordChannel {
  id: string;
  type: number;
  name?: string | null;
  position?: number;
  /** For a thread, the channel it was started in. */
  parent_id?: string | null;
}

export interface DiscordMessageRef {
  id: string;
}

/** What the bot sends as a message. Mentions are always switched off: model output must not be able to ping people. */
export interface OutgoingMessage {
  content: string;
  /** Shown as a reply to this message when it still exists. */
  replyTo?: string;
}

/** One button under a message (components/reference.mdx, Button). The id is what Discord hands back when it is pressed. */
export interface OutgoingButton {
  label: string;
  style: 'primary' | 'secondary' | 'success' | 'danger';
  customId: string;
}

/** Primary (1), Secondary (2), Success (3) and Danger (4): the button styles that carry a `custom_id`. */
const BUTTON_STYLES: Record<OutgoingButton['style'], number> = { primary: 1, secondary: 2, success: 3, danger: 4 };

/** 1 << 2, "do not include any embeds when serializing this message" (resources/message.mdx, Message Flags). */
export const SUPPRESS_EMBEDS = 1 << 2;

/** One action row (type 1) of buttons (type 2), or no components at all, which on an edit takes the old ones away. */
function componentsBody(buttons: readonly OutgoingButton[]): unknown[] {
  if (buttons.length === 0) return [];
  return [{ type: 1, components: buttons.map((button) => ({ type: 2, style: BUTTON_STYLES[button.style], label: button.label, custom_id: button.customId })) }];
}

export interface RestOptions {
  /** Without a trailing slash, e.g. https://discord.com/api/v10. */
  apiBase: string;
  token: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Aborts every request in flight; used when the bot is stopped. */
  signal?: AbortSignal;
  log?: (message: string, err?: unknown) => void;
}

interface Bucket {
  remaining: number;
  resetAt: number;
}

interface RequestOptions {
  body?: unknown;
  /** False for interaction and webhook routes, which are authorised by the token in their path. */
  auth?: boolean;
  /**
   * False for a request that must not be sent later than it was asked for: a limit of Discord's is then reported
   * at once ('rate_limit', with how long it lasts) instead of slept through.
   */
  wait?: boolean;
}

const SNOWFLAKE = /^\d{5,25}$/;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_TRANSIENT_RETRIES = 2;
/** A longer wait than this is reported instead of slept through: nobody is helped by a reply a minute late. */
const MAX_RATE_LIMIT_WAIT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** GUILD_TEXT and GUILD_ANNOUNCEMENT (resources/channel.mdx, channel types). */
const TEXT_CHANNEL_TYPES = new Set([0, 5]);

/**
 * View Channel (1 << 10), Send Messages (1 << 11), Read Message History
 * (1 << 16) and Send Messages in Threads (1 << 38): topics/permissions.mdx,
 * which says Send Messages "does not allow sending messages in threads".
 * Written as a sum because bit 38 is beyond JavaScript's 32-bit shifts.
 */
export const INVITE_PERMISSIONS = 2 ** 10 + 2 ** 11 + 2 ** 16 + 2 ** 38;
/** ANNOUNCEMENT_THREAD, PUBLIC_THREAD and PRIVATE_THREAD (resources/channel.mdx, channel types). */
export const THREAD_CHANNEL_TYPES: ReadonlySet<number> = new Set([10, 11, 12]);

/**
 * The link that adds the bot to a server (topics/oauth2.mdx, "Bot Authorization
 * Flow"). Editing its own messages needs no permission (resources/message.mdx,
 * Edit Message: content "can be edited by the original message author").
 */
export function buildInviteUrl(applicationId: string): string {
  const params = new URLSearchParams({
    client_id: applicationId,
    scope: 'bot applications.commands',
    permissions: String(INVITE_PERMISSIONS),
  });
  return `https://discord.com/oauth2/authorize?${params.toString().replace(/\+/g, '%20')}`;
}

function id(value: string): string {
  // Callers are async, so this surfaces as a rejected promise, never a synchronous throw.
  // Ids arrive from the network; a path built from one must not be able to reach another route.
  if (!SNOWFLAKE.test(value))
    throw new DiscordRestError('bad_request', 'Discord sent an id in an unexpected format.');
  return value;
}

/**
 * Groups requests the way Discord limits them: per route and per channel,
 * guild or webhook, with message ids and interaction tokens folded together.
 */
function routeKey(method: string, path: string): string {
  const parts = path.split('?')[0]?.split('/') ?? [];
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    const prev = parts[i - 1] ?? '';
    const major = prev === 'channels' || prev === 'guilds' || prev === 'webhooks';
    if (/^\d{5,25}$/.test(part) && !major) out.push(':id');
    else if (
      prev === 'interactions' ||
      parts[i - 2] === 'webhooks' ||
      parts[i - 2] === 'interactions'
    )
      out.push(':token');
    else out.push(part);
  }
  return `${method} ${out.join('/')}`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function messageBody(message: OutgoingMessage): Record<string, unknown> {
  const body: Record<string, unknown> = {
    content: message.content,
    allowed_mentions: { parse: [] },
  };
  if (message.replyTo !== undefined) {
    body.message_reference = { message_id: id(message.replyTo), fail_if_not_exists: false };
  }
  return body;
}

export class DiscordRest {
  private readonly apiBase: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly signal: AbortSignal | undefined;
  private readonly log: (message: string, err?: unknown) => void;
  private readonly buckets = new Map<string, Bucket>();
  /** Route key to the bucket id Discord reported for it, so routes that share a limit share the count. */
  private readonly bucketIds = new Map<string, string>();
  private globalUntil = 0;

  constructor(opts: RestOptions) {
    this.apiBase = opts.apiBase.replace(/\/+$/, '');
    this.token = opts.token;
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.signal = opts.signal;
    this.log = opts.log ?? (() => undefined);
  }

  getCurrentUser(): Promise<DiscordUser> {
    return this.request<DiscordUser>('GET', '/users/@me');
  }

  getCurrentApplication(): Promise<DiscordApplication> {
    return this.request<DiscordApplication>('GET', '/applications/@me');
  }

  /** events/gateway.mdx, "Get Gateway Bot": the websocket address for this bot. */
  async getGatewayUrl(): Promise<string> {
    const res = await this.request<{ url?: unknown }>('GET', '/gateway/bot');
    if (typeof res.url !== 'string')
      throw new DiscordRestError('server', 'Discord did not say where to connect.');
    return res.url;
  }

  listGuilds(): Promise<DiscordPartialGuild[]> {
    return this.request<DiscordPartialGuild[]>('GET', '/users/@me/guilds');
  }

  /**
   * Text channels the bot can see. Discord leaves out channels the bot may
   * not view (topics/permissions.mdx: "Get Guild Channels will also omit those
   * channels from its response entirely").
   */
  async listGuildTextChannels(guildId: string): Promise<DiscordChannel[]> {
    const all = await this.request<DiscordChannel[]>('GET', `/guilds/${id(guildId)}/channels`);
    return all
      .filter((c) => TEXT_CHANNEL_TYPES.has(c.type))
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  }

  /** resources/channel.mdx, "Get Channel". Used to learn which channel a thread belongs to. */
  async getChannel(channelId: string): Promise<DiscordChannel> {
    return this.request<DiscordChannel>('GET', `/channels/${id(channelId)}`);
  }

  async createMessage(channelId: string, message: OutgoingMessage): Promise<DiscordMessageRef> {
    return this.request<DiscordMessageRef>('POST', `/channels/${id(channelId)}/messages`, {
      body: messageBody(message),
    });
  }

  async editMessage(
    channelId: string,
    messageId: string,
    content: string,
  ): Promise<DiscordMessageRef> {
    return this.request<DiscordMessageRef>(
      'PATCH',
      `/channels/${id(channelId)}/messages/${id(messageId)}`,
      {
        body: messageBody({ content }),
      },
    );
  }

  /**
   * A message with a row of buttons under it (or none). Used only for the owner's approval messages, whose text
   * the main process wrote; mentions are switched off as for every message. It goes now or not at all, as a result does.
   */
  async createMessageWithButtons(channelId: string, content: string, buttons: readonly OutgoingButton[]): Promise<DiscordMessageRef> {
    return this.request<DiscordMessageRef>('POST', `/channels/${id(channelId)}/messages`, {
      body: { ...messageBody({ content }), components: componentsBody(buttons) },
      wait: false,
    });
  }

  /**
   * A scheduled task's result, whose words a model wrote. Mentions are switched off as for every message, and
   * so are link previews (flag 1 << 2, SUPPRESS_EMBEDS; resources/message.mdx, Create Message, allows it when a
   * message is made): Discord fetches a link to draw its preview, and an address can carry something in it.
   *
   * It goes now or not at all. Whether it may go was looked at a moment ago, and that look is worth nothing
   * after a wait.
   */
  async createResultMessage(channelId: string, content: string): Promise<DiscordMessageRef> {
    return this.request<DiscordMessageRef>('POST', `/channels/${id(channelId)}/messages`, {
      body: { ...messageBody({ content }), flags: SUPPRESS_EMBEDS },
      wait: false,
    });
  }

  /**
   * Takes every button off one of the bot's own messages and, when `content` is given, replaces its text
   * (resources/message.mdx, Edit Message: a field left out stays as it is).
   */
  async clearMessageButtons(channelId: string, messageId: string, content?: string): Promise<void> {
    await this.request<unknown>('PATCH', `/channels/${id(channelId)}/messages/${id(messageId)}`, {
      body: { ...(content !== undefined ? messageBody({ content }) : {}), components: [] },
    });
  }

  /** resources/user.mdx, "Create DM": returns the DM channel for that person. */
  async createDm(userId: string, opts: Pick<RequestOptions, 'wait'> = {}): Promise<DiscordChannel> {
    return this.request<DiscordChannel>('POST', '/users/@me/channels', {
      body: { recipient_id: id(userId) },
      ...opts,
    });
  }

  /** resources/channel.mdx, "Trigger Typing Indicator": lasts 10 seconds. */
  async triggerTyping(channelId: string): Promise<void> {
    await this.request<unknown>('POST', `/channels/${id(channelId)}/typing`);
  }

  /**
   * Registers the global /ask command. Creating a command with an existing
   * name overwrites it (interactions/application-commands.mdx), so this is
   * safe to repeat on every start and leaves the app's other commands alone.
   */
  async registerAskCommand(applicationId: string): Promise<void> {
    await this.request<unknown>('POST', `/applications/${id(applicationId)}/commands`, {
      body: {
        name: 'ask',
        type: 1,
        description: 'Ask the assistant a question',
        // GUILD (0) and BOT_DM (1) interaction contexts; installed to servers (integration type 0).
        contexts: [0, 1],
        integration_types: [0],
        options: [
          {
            type: 3,
            name: 'question',
            description: 'What do you want to know?',
            required: true,
            max_length: 1800,
          },
        ],
      },
    });
  }

  /**
   * First answer to an interaction; must arrive within 3 seconds
   * (interactions/receiving-and-responding.mdx). Type 5 shows "thinking" and
   * is filled in later; type 4 answers straight away.
   */
  async interactionCallback(
    interactionId: string,
    interactionToken: string,
    response: { kind: 'defer' } | { kind: 'message'; content: string; ephemeral: boolean },
  ): Promise<void> {
    const body =
      response.kind === 'defer'
        ? { type: 5 }
        : {
            type: 4,
            data: {
              content: response.content,
              allowed_mentions: { parse: [] },
              // 1 << 6 is EPHEMERAL: only the person who ran the command sees it.
              ...(response.ephemeral ? { flags: 64 } : {}),
            },
          };
    await this.request<unknown>(
      'POST',
      `/interactions/${id(interactionId)}/${encodeURIComponent(interactionToken)}/callback`,
      { body, auth: false },
    );
  }

  /**
   * First answer to a pressed button: type 6, DEFERRED_UPDATE_MESSAGE, "ACK an interaction and edit a response
   * later, the user does not see a loading state" (interactions/receiving-and-responding.mdx). Due within 3
   * seconds like every first answer.
   */
  async deferComponentUpdate(interactionId: string, interactionToken: string): Promise<void> {
    await this.request<unknown>('POST', `/interactions/${id(interactionId)}/${encodeURIComponent(interactionToken)}/callback`, { body: { type: 6 }, auth: false });
  }

  /** A follow-up only the person who pressed can see (flag 1 << 6, EPHEMERAL). Fixed text from the caller. */
  async createEphemeralFollowup(applicationId: string, interactionToken: string, content: string): Promise<void> {
    await this.request<unknown>('POST', `/webhooks/${id(applicationId)}/${encodeURIComponent(interactionToken)}`, { body: { ...messageBody({ content }), flags: 64 }, auth: false });
  }

  /** Fills in or updates the deferred answer. The token is valid for 15 minutes. */
  async editInteractionOriginal(
    applicationId: string,
    interactionToken: string,
    content: string,
  ): Promise<void> {
    await this.request<unknown>(
      'PATCH',
      `/webhooks/${id(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
      { body: messageBody({ content }), auth: false },
    );
  }

  async createFollowup(
    applicationId: string,
    interactionToken: string,
    content: string,
  ): Promise<DiscordMessageRef> {
    return this.request<DiscordMessageRef>(
      'POST',
      `/webhooks/${id(applicationId)}/${encodeURIComponent(interactionToken)}`,
      { body: messageBody({ content }), auth: false },
    );
  }

  async editFollowup(
    applicationId: string,
    interactionToken: string,
    messageId: string,
    content: string,
  ): Promise<void> {
    await this.request<unknown>(
      'PATCH',
      `/webhooks/${id(applicationId)}/${encodeURIComponent(interactionToken)}/messages/${id(messageId)}`,
      { body: messageBody({ content }), auth: false },
    );
  }

  private bucketFor(key: string): Bucket | undefined {
    return this.buckets.get(this.bucketIds.get(key) ?? key);
  }

  private async waitForRoom(key: string, mayWait: boolean): Promise<void> {
    const now = this.now();
    let wait = Math.max(0, this.globalUntil - now);
    const bucket = this.bucketFor(key);
    if (bucket !== undefined && bucket.remaining <= 0) wait = Math.max(wait, bucket.resetAt - now);
    if (wait <= 0) return;
    if (wait > MAX_RATE_LIMIT_WAIT_MS || !mayWait) {
      throw new DiscordRestError(
        'rate_limit',
        'Discord asked the bot to slow down. Try again in a minute.',
        429,
        Math.ceil(wait),
      );
    }
    await this.sleep(wait);
  }

  private noteLimits(key: string, headers: Headers): void {
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const resetAfter = Number(headers.get('x-ratelimit-reset-after'));
    if (
      headers.get('x-ratelimit-remaining') === null ||
      !Number.isFinite(remaining) ||
      !Number.isFinite(resetAfter)
    ) {
      return;
    }
    const bucketId = headers.get('x-ratelimit-bucket');
    // The reported bucket is shared by routes, but still counted per channel or guild, which the key carries.
    const storeKey =
      bucketId !== null && bucketId !== '' ? `${bucketId}|${key.replace(/^\S+ /, '')}` : key;
    if (storeKey !== key) this.bucketIds.set(key, storeKey);
    this.buckets.set(storeKey, { remaining, resetAt: this.now() + resetAfter * 1000 });
    // Old entries are only ever a missed optimisation; keep the table from growing without bound.
    if (this.buckets.size > 500) {
      const first = this.buckets.keys().next();
      if (first.done !== true) this.buckets.delete(first.value);
    }
  }

  private scrub(text: string): string {
    return text.split(this.token).join('[token]');
  }

  private async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const key = routeKey(method, path);
    const headers: Record<string, string> = {
      'User-Agent': 'DiscordBot (https://github.com/mtecnic/waive-bot, 0.1)',
    };
    if (opts.auth !== false) headers.Authorization = `Bot ${this.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    // Sending the same new message twice is worse than failing, so only repeatable calls are retried after a fault.
    const repeatable = method !== 'POST';
    let rateLimitRetries = 0;
    let transientRetries = 0;

    for (;;) {
      await this.waitForRoom(key, opts.wait !== false);
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal = this.signal !== undefined ? AbortSignal.any([this.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.apiBase}${path}`, {
          method,
          headers,
          signal,
          // The token goes to Discord's API and nowhere a reply points to: a redirect is an error, never followed (DC6).
          redirect: 'error',
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        });
      } catch (err) {
        if (this.signal?.aborted === true)
          throw new DiscordRestError('network', 'The bot was stopped.');
        if (repeatable && transientRetries < MAX_TRANSIENT_RETRIES) {
          transientRetries += 1;
          await this.sleep(500 * 2 ** (transientRetries - 1));
          continue;
        }
        this.log(
          `discord ${key} failed`,
          err instanceof Error ? new Error(this.scrub(err.message)) : undefined,
        );
        throw new DiscordRestError(
          'network',
          'Could not reach Discord. Check your internet connection and try again.',
        );
      }

      this.noteLimits(key, res.headers);

      if (res.status === 429) {
        const body = (await res.json().catch(() => null)) as {
          retry_after?: unknown;
          global?: unknown;
        } | null;
        const headerSeconds = Number(res.headers.get('retry-after'));
        const seconds =
          typeof body?.retry_after === 'number'
            ? body.retry_after
            : Number.isFinite(headerSeconds)
              ? headerSeconds
              : 1;
        const waitMs = Math.max(0, Math.ceil(seconds * 1000));
        const until = this.now() + waitMs;
        if (body?.global === true || res.headers.get('x-ratelimit-global') === 'true')
          this.globalUntil = until;
        else this.buckets.set(this.bucketIds.get(key) ?? key, { remaining: 0, resetAt: until });
        rateLimitRetries += 1;
        if (rateLimitRetries > MAX_RATE_LIMIT_RETRIES || waitMs > MAX_RATE_LIMIT_WAIT_MS || opts.wait === false) {
          throw new DiscordRestError(
            'rate_limit',
            'Discord asked the bot to slow down. Try again in a minute.',
            429,
            waitMs,
          );
        }
        // The wait itself happens in waitForRoom at the top of the loop.
        continue;
      }

      if (res.status >= 500) {
        await res.body?.cancel().catch(() => undefined);
        if (repeatable && transientRetries < MAX_TRANSIENT_RETRIES) {
          transientRetries += 1;
          await this.sleep(500 * 2 ** (transientRetries - 1));
          continue;
        }
        throw new DiscordRestError(
          'server',
          'Discord is having trouble right now. Try again in a minute.',
          res.status,
        );
      }

      if (res.status === 204) return undefined as T;
      const text = await res.text();
      if (res.ok) {
        if (text === '') return undefined as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new DiscordRestError(
            'server',
            'Discord sent an answer that could not be read.',
            res.status,
          );
        }
      }

      this.log(`discord ${key} answered ${res.status}`);
      if (res.status === 401) {
        throw new DiscordRestError('auth', 'Discord did not accept the bot token.', 401);
      }
      if (res.status === 403) {
        throw new DiscordRestError('forbidden', 'The bot is not allowed to do that here.', 403);
      }
      if (res.status === 404)
        throw new DiscordRestError('not_found', 'Discord could not find that.', 404);
      throw new DiscordRestError(
        'bad_request',
        `Discord refused the request (${res.status}).`,
        res.status,
      );
    }
  }
}
