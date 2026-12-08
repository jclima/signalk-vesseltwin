import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseOptions } from '../src/config';
import { categoryFor } from '../src/mapping';
import { CredentialStore } from '../src/credential-store';
import { uuidv7 } from '../src/ids';
import { ReadingQueue } from '../src/queue';
import {
  COPY,
  createPlugin,
  FAILURE_COPY,
  type PluginDeps,
  PLUGIN_VERSION,
  type RequestLike,
  type ResponseLike,
  type SignalKApp,
} from '../src/plugin';

const OFF = 'Sending readings is off in the plugin settings.';
const WAITING = 'Sending is on; waiting for readings from Signal K.';

const tempDirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'vt-plugin-'));
  tempDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

const fakeApp = (dir: string): SignalKApp & { statuses: string[] } => {
  const statuses: string[] = [];
  return {
    statuses,
    getDataDirPath: () => dir,
    getSelfPath: () => undefined,
    setPluginStatus: (m) => statuses.push(m),
    setPluginError: (m) => statuses.push(`ERR ${m}`),
    debug: vi.fn(),
    error: vi.fn(),
  };
};

describe('router access', () => {
  it('never lowers the admin-only default on the plugin router', () => {
    const plugin = createPlugin(fakeApp(tempDir()), {
      fetch: () => Promise.reject(new Error('x')),
    });
    const calls: string[] = [];
    const access = vi.fn();
    plugin.registerWithRouter({
      get: (p) => {
        calls.push(`GET ${p}`);
      },
      post: (p) => {
        calls.push(`POST ${p}`);
      },
      access,
    } as Parameters<typeof plugin.registerWithRouter>[0]);
    expect(calls.length).toBeGreaterThan(0);
    expect(access).not.toHaveBeenCalled();
  });
});

describe('plugin shell', () => {
  it('exposes the SignalK plugin shape and reports unpaired status', async () => {
    const app = fakeApp(tempDir());
    const p = createPlugin(app);
    expect(p.id).toBe('signalk-vesseltwin');
    expect(p.schema().properties.apiBaseUrl.default).toBe('https://api.vesseltwin.io');
    p.start({});
    await vi.waitFor(() => {
      expect(app.statuses.at(-1)).toMatch(/Not paired/);
    });
    p.stop();
  });

  it('shows neutral busy copy when pairing is throttled', async () => {
    const app = fakeApp(tempDir());
    const fetchFn = () =>
      Promise.resolve(new Response('{}', { status: 429, headers: { 'retry-after': '60' } }));
    const p = createPlugin(app, { fetch: fetchFn });
    p.start({});
    const routes: Record<string, () => void | Promise<void>> = {};
    const res = { status: () => res, json: () => undefined };
    p.registerWithRouter({
      get: () => undefined,
      post: (path, h) => {
        routes[path] = () => h({}, res);
      },
    });
    await vi.waitFor(() => {
      expect(app.statuses.at(-1)).toMatch(/Not paired/);
    });
    await routes['/pair']?.();
    await vi.waitFor(() => {
      expect(app.statuses.at(-1)).toBe(
        'ERR VesselTwin is busy. Try pairing again in a few minutes.',
      );
    });
    p.stop();
  });

  it('never categorizes location-like paths', () => {
    expect(categoryFor('navigation.position')).toBeNull();
  });
});

describe('PLUGIN_VERSION', () => {
  it('matches package.json', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(PLUGIN_VERSION).toBe(pkg.version);
  });
});

describe('parseOptions', () => {
  it('defaults safely, flags non-https remote URLs and clamps the queue cap', () => {
    const d = parseOptions(undefined);
    expect(d.apiBaseUrl).toBe('https://api.vesseltwin.io');
    expect(d.categories.vesselInfo).toBe(false);
    expect(parseOptions({ apiBaseUrl: 'http://evil.example' }).apiBaseUrl).toBeNull();
    expect(parseOptions({ apiBaseUrl: 'http://localhost:3001' }).apiBaseUrl).toBe(
      'http://localhost:3001',
    );
    expect(parseOptions({ queueMaxReadings: 10 ** 9 }).queueMaxReadings).toBe(50_000);
  });
});

// ---- pairing lifecycle and route hardening -------------------------------------------------

const realSetTimeout = setTimeout;
// Date is faked by the harness; the wall-clock deadline in `until` needs the real one.
const realNow = Date.now.bind(Date);
// Polling is bounded at 15 s in `until`; the default 5 s test timeout is only a safety net on slow runners.
vi.setConfig({ testTimeout: 30_000 });
const realPause = (ms: number) =>
  new Promise<void>((r) => {
    realSetTimeout(r, ms);
  });

const FAKE_CRED = `vti_${'F'.repeat(43)}`;
const tokenBody = {
  credential: FAKE_CRED,
  credentialId: 'cid-1',
  scopes: ['meters:write'],
  vesselLabel: 'Sea Hag',
  provider: 'signalk',
};

interface Deferred {
  resolve: (r: Response) => void;
}

const okStatusBody = () => ({
  provider: 'signalk',
  minContract: 1,
  latestContract: 1,
  pluginUpdateRecommended: false,
  serverTime: new Date().toISOString(),
  summary: null,
});

const READINGS_URL = '/v1/integrations/signalk/readings';
type ReadingsReply = (init: RequestInit | undefined) => Response | Promise<Response>;

function harness(opts: { dir?: string; deps?: PluginDeps; sm?: FakeSm } = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const dir = opts.dir ?? tempDir();
  const app = fakeApp(dir);
  if (opts.sm) app.subscriptionmanager = opts.sm.manager;
  const calls: string[] = [];
  /** Readings POSTs seen (url and parsed body), and scripted replies consumed in order. */
  const readingCalls: { url: string; body: { readings: Record<string, unknown>[] } }[] = [];
  const readingReplies: ReadingsReply[] = [];
  const held: Deferred[] = [];
  let starts = 0;
  /** Replies for GET /v1/integrations/status, consumed in order; then a healthy 200. */
  const statusReplies: (() => Response)[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push(url);
    if (url.endsWith(READINGS_URL)) {
      const body = JSON.parse(init?.body as string) as { readings: Record<string, unknown>[] };
      readingCalls.push({ url, body });
      const r = readingReplies.shift();
      if (r) return r(init);
      return new Response(
        JSON.stringify({
          serverTime: new Date().toISOString(),
          results: body.readings.map((x) => ({
            clientReadingId: x.clientReadingId,
            status: 'accepted',
          })),
        }),
        { status: 200 },
      );
    }
    if (url.endsWith('/v1/integrations/status')) {
      const r = statusReplies.shift();
      return Promise.resolve(
        r ? r() : new Response(JSON.stringify(okStatusBody()), { status: 200 }),
      );
    }
    if (url.endsWith('/pairing/start')) {
      starts += 1;
      const code = starts === 1 ? 'AAAA-AAAA' : 'BBBB-BBBB';
      return Promise.resolve(
        new Response(
          JSON.stringify({
            deviceCode: `dc_${code}_abcdefghijklmnop`,
            userCode: code,
            verificationUrl: 'https://vesseltwin.io/connect',
            interval: 5,
            expiresIn: 600,
          }),
          { status: 200 },
        ),
      );
    }
    return new Promise<Response>((resolve) => {
      held.push({ resolve });
    });
  };
  const plugin = createPlugin(app, { fetch: fetchFn, ...opts.deps });
  const routes: Record<string, RouteFn> = {};
  plugin.registerWithRouter({
    get: (p, h) => {
      routes[`GET ${p}`] = h;
    },
    post: (p, h) => {
      routes[`POST ${p}`] = h;
    },
  });
  const call = async (route: string, headers?: Record<string, string>) => {
    let status = 200;
    let body: unknown;
    const res: ResponseLike = {
      status: (c) => {
        status = c;
        return res;
      },
      json: (b) => {
        body = b;
      },
    };
    await routes[route]?.({ ...(headers ? { headers } : {}) }, res);
    return { status, body: body as Record<string, unknown> };
  };
  // Fake timers drive the poll loop; real file I/O needs a real pause to settle.
  const tick = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    await realPause(40);
  };
  /**
   * Poll until `cond` holds (real fs I/O has no fixed completion time). Polls every few real
   * milliseconds and is bounded by a wall-clock deadline well inside the test timeout, so a slow
   * runner makes it wait longer instead of burning a fixed 40 ms per attempt.
   */
  const until = async (cond: () => boolean | Promise<boolean>) => {
    const started = realNow();
    while (realNow() - started < 15_000) {
      if (await cond()) return;
      await vi.advanceTimersByTimeAsync(0);
      await realPause(4);
    }
    throw new Error('condition not reached');
  };
  const untilState = (state: string) =>
    until(async () => (await call('GET /status')).body.state === state);
  /** Answer the first held (pairing poll) request once it has actually been issued. */
  const resolveHeld = async (r: Response) => {
    await until(() => held.length > 0);
    held[0]?.resolve(r);
  };
  const ok = () => new Response(JSON.stringify(tokenBody), { status: 200 });
  const files = () => readdirSync(dir);
  /** Wait for in-flight temp-file writes to settle, then assert the directory listing. */
  const untilFiles = async (expected: string[]) => {
    await until(() => JSON.stringify(readdirSync(dir)) === JSON.stringify(expected));
    expect(readdirSync(dir)).toEqual(expected);
  };
  const statusCalls = () => calls.filter((u) => u.endsWith('/v1/integrations/status')).length;
  return {
    app,
    plugin,
    call,
    tick,
    until,
    untilState,
    untilFiles,
    resolveHeld,
    calls,
    held,
    ok,
    files,
    dir,
    statusReplies,
    statusCalls,
    readingCalls,
    readingReplies,
  };
}
interface FakeSm {
  manager: NonNullable<SignalKApp['subscriptionmanager']>;
  subscriptions: unknown[];
  unsubscribed: () => number;
  deliver: (d: unknown) => void;
}
/**
 * By default nothing is replayed, like a signalk-server with token security on (the cached-value
 * replay is filtered per principal and a plugin has none). `replay` models a security-off server:
 * it is delivered synchronously inside subscribe().
 */
function fakeSm(replay?: () => unknown): FakeSm {
  const subscriptions: unknown[] = [];
  let deliver: (d: unknown) => void = () => undefined;
  let unsubscribed = 0;
  return {
    manager: {
      subscribe: (cmd, u, _onError, onDelta) => {
        subscriptions.push(cmd);
        u.push(() => {
          unsubscribed += 1;
        });
        deliver = onDelta;
        if (replay) onDelta(replay());
      },
    },
    subscriptions,
    unsubscribed: () => unsubscribed,
    deliver: (d) => {
      deliver(d);
    },
  };
}
type RouteFn = (req: RequestLike, res: ResponseLike) => void | Promise<void>;

afterEach(() => {
  vi.useRealTimers();
});

describe('pairing lifecycle', () => {
  it('pairs end to end: 0600 credential bound to the API origin, label shown, code only while pending', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    expect((await h.call('POST /pair')).status).toBe(202);
    await h.tick();
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'pairing',
      paired: false,
      pairing: { userCode: 'AAAA-AAAA', verificationUrl: 'https://vesseltwin.io/connect' },
    });
    await h.tick(5_000);
    await h.resolveHeld(h.ok());
    await h.untilState('connected');
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'connected',
      paired: true,
      vesselLabel: 'Sea Hag',
      apiOrigin: 'https://api.vesseltwin.io',
      pairing: null,
    });
    expect(h.statusCalls()).toBe(1); // probe right after pairing
    const file = join(h.dir, 'credential.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      credential: FAKE_CRED,
      apiOrigin: 'https://api.vesseltwin.io',
    });
    expect(h.app.statuses.at(-1)).toBe(`Paired with Sea Hag. ${OFF}`);
    expect(h.app.statuses).toContain(COPY.pairingInProgress);
    // The status line is broadcast to anonymous clients: it never carries the code or the URL.
    for (const line of h.app.statuses) {
      expect(line).not.toContain('AAAA-AAAA');
      expect(line).not.toContain('vesseltwin.io/connect');
    }
    expect(h.app.statuses.join('\n')).not.toContain(FAKE_CRED);
    h.plugin.stop();
  });

  it('never reports not_paired while the approved credential is still being saved', async () => {
    const h = harness();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound via .call(this)
    const realWrite = CredentialStore.prototype.write;
    const spy = vi.spyOn(CredentialStore.prototype, 'write').mockImplementation(async function (
      this: CredentialStore,
      c,
    ) {
      await gate;
      return realWrite.call(this, c);
    });
    try {
      h.plugin.start({});
      await h.tick();
      await h.call('POST /pair');
      await h.tick(5_000);
      await h.resolveHeld(h.ok());
      await h.until(() => spy.mock.calls.length > 0); // the save is now held open
      const mid = (await h.call('GET /status')).body;
      expect(mid.state).toBe('checking');
      expect(mid.pairing).toBeNull();
      expect(String(mid.message)).not.toContain('AAAA-AAAA');
      expect(String(mid.message)).not.toContain(FAKE_CRED);
      await h.untilFiles([]);
      release();
      await h.untilState('connected');
      expect((await h.call('GET /status')).body).toMatchObject({ paired: true });
      h.plugin.stop();
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('shows distinct unexpected-answer copy when the token response is malformed', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000);
    await h.resolveHeld(new Response(JSON.stringify({ credential: 'bad' }), { status: 200 }));
    await h.untilState('pairing_failed');
    const st = (await h.call('GET /status')).body;
    expect(st.pairing).toEqual({ reason: 'unexpected_response' });
    expect(st.message).toBe(FAILURE_COPY.unexpected_response);
    expect(FAILURE_COPY.unexpected_response).not.toBe(FAILURE_COPY.unavailable);
    expect(FAILURE_COPY.unexpected_response).not.toBe(FAILURE_COPY.local_failure);
    const logged = (h.app.debug as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(logged).toContain('pairing/token response unusable');
    expect(logged.join('\n')).not.toContain('bad');
    expect(String(st.message)).not.toMatch(/AAAA-AAAA|vesseltwin\.io\/connect/);
    h.plugin.stop();
  });

  it('shows distinct local-failure copy when the credential cannot be saved, without logging it', async () => {
    const h = harness();
    const spy = vi
      .spyOn(CredentialStore.prototype, 'write')
      .mockRejectedValue(new Error(`EACCES ${FAKE_CRED}`));
    try {
      h.plugin.start({});
      await h.tick();
      await h.call('POST /pair');
      await h.tick(5_000);
      await h.resolveHeld(h.ok());
      await h.untilState('pairing_failed');
      const st = (await h.call('GET /status')).body;
      expect(st).toMatchObject({ paired: false, pairing: { reason: 'local_failure' } });
      expect(st.message).toBe(FAILURE_COPY.local_failure);
      const logged = (h.app.debug as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
      expect(logged.join('\n')).not.toContain(FAKE_CRED);
      expect(h.app.statuses.join('\n')).not.toContain(FAKE_CRED);
      h.plugin.stop();
    } finally {
      spy.mockRestore();
    }
  });

  it('unpair during a pending pairing wins over a late approval', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000); // token poll now in flight
    expect(h.held).toHaveLength(1);
    const un = await h.call('POST /unpair');
    expect(un.status).toBe(200);
    expect(String(un.body.message)).toMatch(/revoke this device in VesselTwin/);
    await h.resolveHeld(h.ok());
    await h.tick();
    await h.untilFiles([]);
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'not_paired',
      paired: false,
      pairing: null,
    });
    // The revoke reminder stays in the status line after an unpair.
    expect(h.app.statuses.at(-1)).toBe(COPY.unpaired);
    expect(h.statusCalls()).toBe(0);
    h.plugin.stop();
  });

  it('answers 500 with neutral copy when the credential cannot be removed', async () => {
    const dir = tempDir();
    const h = harness({ dir });
    h.plugin.start({});
    await h.tick();
    // Make credential.json a non-empty directory so removal fails.
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(dir, 'credential.json'));
    await writeFile(join(dir, 'credential.json', 'x'), '1');
    const r = await h.call('POST /unpair');
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toMatch(/ENOTEMPTY|EISDIR|credential\.json|\/tmp|\/var/);
    h.plugin.stop();
  });

  it('stop() while the token POST is in flight leaves no credential', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000);
    expect(h.held).toHaveLength(1);
    h.plugin.stop();
    await h.resolveHeld(h.ok());
    await h.tick();
    await h.untilFiles([]);
  });

  it('a stale run cannot disturb a restarted one; duplicate /pair is a no-op; stop() cancels it', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair'); // run A, sleeping
    await h.tick();
    h.plugin.stop();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair'); // run B
    await h.tick();
    const startsBefore = h.calls.filter((u) => u.endsWith('/pairing/start')).length;
    expect(startsBefore).toBe(2);
    await h.tick(5_000); // A wakes (cancelled), B polls
    expect((await h.call('GET /status')).body).toMatchObject({
      pairing: { userCode: 'BBBB-BBBB' },
    });
    expect(h.held).toHaveLength(1); // only B reached the token endpoint
    const before = h.calls.length;
    expect((await h.call('POST /pair')).status).toBe(202);
    await h.tick();
    expect(h.calls.length).toBe(before); // no extra pairing/start
    h.plugin.stop();
    await h.resolveHeld(h.ok());
    await h.tick();
    await h.untilFiles([]);
  });

  it('refuses /pair when already paired, with no pairing requests', async () => {
    const dir = tempDir();
    await writeFile(
      join(dir, 'credential.json'),
      JSON.stringify({
        credential: FAKE_CRED,
        credentialId: 'c',
        apiOrigin: 'https://api.vesseltwin.io',
      }),
    );
    const h = harness({ dir });
    h.plugin.start({});
    await h.tick();
    expect((await h.call('GET /status')).body.paired).toBe(true);
    expect((await h.call('POST /pair')).status).toBe(409);
    expect(h.calls.filter((u) => u.includes('/pairing/'))).toEqual([]);
    h.plugin.stop();
  });

  it('refuses /pair when the plugin is not started, with no requests', async () => {
    const h = harness();
    expect((await h.call('POST /pair')).status).toBe(503);
    h.plugin.start({});
    h.plugin.stop();
    expect((await h.call('POST /pair')).status).toBe(503);
    expect(h.calls).toEqual([]);
  });
});

describe('origin check', () => {
  it('rejects a cross-origin browser request on every route, allows same-origin and none', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    const evil = { origin: 'https://evil.example', host: 'boat:3000' };
    for (const r of ['GET /status', 'POST /pair', 'POST /pair/cancel', 'POST /unpair']) {
      const out = await h.call(r, evil);
      expect(out.status).toBe(403);
      expect(JSON.stringify(out.body)).not.toMatch(/evil|origin/i);
    }
    expect((await h.call('POST /pair', { origin: 'null', host: 'boat:3000' })).status).toBe(403);
    expect(h.calls).toEqual([]);
    expect(
      (await h.call('GET /status', { origin: 'http://boat:3000', host: 'boat:3000' })).status,
    ).toBe(200);
    expect((await h.call('GET /status')).status).toBe(200);
    expect((await h.call('POST /pair')).status).toBe(202);
    h.plugin.stop();
  });
});

describe('label and token handling', () => {
  it('takes the vessel label only from the server response, cleaned', async () => {
    const h = harness();
    const asked: string[] = [];
    h.app.getSelfPath = (p: string) => {
      asked.push(p);
      return p === 'name' ? 'SIGNALK VESSEL NAME' : undefined;
    };
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000);
    await h.resolveHeld(
      new Response(
        JSON.stringify({ ...tokenBody, vesselLabel: `Sea\u0007Hag\n${'x'.repeat(200)}` }),
        {
          status: 200,
        },
      ),
    );
    await h.untilState('connected');
    const line = h.app.statuses.at(-1) ?? '';
    expect(line).toMatch(/^Paired with Sea Hag x+\. /);
    expect(line).not.toContain('SIGNALK VESSEL NAME');
    expect(line.length).toBeLessThan(160);
    expect(asked).not.toContain('name');
    expect(asked.every((p) => p === 'uuid')).toBe(true);
    h.plugin.stop();
  });

  it('falls back to neutral copy when the server sends no label', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000);
    await h.resolveHeld(
      new Response(JSON.stringify({ ...tokenBody, vesselLabel: null }), { status: 200 }),
    );
    await h.untilState('connected');
    expect(h.app.statuses.at(-1)).toBe(`Paired with VesselTwin. ${OFF}`);
    h.plugin.stop();
  });

  it('does not store a malformed credential', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000);
    await h.resolveHeld(
      new Response(JSON.stringify({ ...tokenBody, credential: 'vti_short' }), { status: 200 }),
    );
    await h.until(() => /^ERR /.test(h.app.statuses.at(-1) ?? ''));
    await h.untilFiles([]);
    expect(h.app.statuses.at(-1)).toMatch(/^ERR /);
    h.plugin.stop();
  });
});

describe('origin check without an Origin header', () => {
  it('lets curl and scripts through (no Origin, no Host)', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    expect((await h.call('GET /status')).status).toBe(200);
    expect((await h.call('GET /status', { 'user-agent': 'curl/8' })).status).toBe(200);
    h.plugin.stop();
  });
});

describe('config error', () => {
  it('reports a neutral error and makes no network calls for an invalid API URL', async () => {
    const h = harness();
    h.plugin.start({ apiBaseUrl: 'http://evil.example' });
    await h.tick();
    expect(h.app.statuses.at(-1)).toMatch(/^ERR The VesselTwin API URL .* isn't valid/);
    const r = await h.call('POST /pair');
    expect(r.status).toBe(503);
    await h.tick(10_000);
    expect(h.calls).toEqual([]);
    h.plugin.stop();
  });

  it('pairs through a base path in the API URL', async () => {
    const h = harness();
    h.plugin.start({ apiBaseUrl: 'https://h.example/api' });
    await h.tick();
    await h.call('POST /pair');
    await h.tick();
    expect(h.calls[0]).toBe('https://h.example/api/v1/integrations/pairing/start');
    h.plugin.stop();
  });
});

describe('pairing failure copy', () => {
  async function run(startReply: () => Response) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const app = fakeApp(tempDir());
    const plugin = createPlugin(app, { fetch: () => Promise.resolve(startReply()) });
    const routes: Record<string, RouteFn> = {};
    plugin.registerWithRouter({
      get: () => undefined,
      post: (p, h) => {
        routes[p] = h;
      },
    });
    plugin.start({});
    await vi.advanceTimersByTimeAsync(0);
    await realPause(40);
    const res: ResponseLike = { status: () => res, json: () => undefined };
    await routes['/pair']?.({}, res);
    await vi.advanceTimersByTimeAsync(0);
    await realPause(40);
    plugin.stop();
    return app.statuses.at(-1) ?? '';
  }
  const j = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });

  it('contract unsupported asks for a plugin update', async () => {
    expect(await run(j(400, { code: 'integration_contract_unsupported' }))).toBe(
      'ERR This plugin version is not supported by VesselTwin. Update the plugin.',
    );
  });
  it('other 400s say pairing could not start, without raw codes', async () => {
    const m = await run(j(400, { code: 'integration_scope_invalid' }));
    expect(m).toMatch(/couldn't start pairing/);
    expect(m).not.toMatch(/integration_/);
  });
  it('503 says try again later', async () => {
    expect(await run(j(503, { code: 'integration_feature_unavailable' }))).toBe(
      'ERR VesselTwin is not available right now. Try again later.',
    );
  });
  it('a network failure says try again later and leaks nothing', async () => {
    const m = await run(() => {
      throw new Error('boom');
    });
    expect(m).toBe('ERR VesselTwin is not available right now. Try again later.');
  });
});

describe('expired and denied copy', () => {
  it('expired hints the integration may not be enabled yet; denied is neutral', async () => {
    for (const [error, re] of [
      ['expired_token', /may not be enabled for your account yet/],
      ['access_denied', /declined in VesselTwin/],
    ] as const) {
      const h = harness();
      h.plugin.start({});
      await h.tick();
      await h.call('POST /pair');
      await h.tick(5_000);
      await h.resolveHeld(new Response(JSON.stringify({ error }), { status: 400 }));
      await h.tick();
      expect(h.app.statuses.at(-1)).toMatch(re);
      expect(h.app.statuses.at(-1)).not.toMatch(/expired_token|access_denied/);
      h.plugin.stop();
    }
  });
});

// ---- state machine -------------------------------------------------------------------------

const ORIGIN = 'https://api.vesseltwin.io';
const MIN = 60_000;

async function seed(dir: string, over: Record<string, unknown> = {}) {
  await writeFile(
    join(dir, 'credential.json'),
    JSON.stringify({
      credential: FAKE_CRED,
      credentialId: 'c0',
      vesselLabel: 'Sea Hag',
      pairedAt: '2030-01-01T00:00:00.000Z',
      apiOrigin: ORIGIN,
      ...over,
    }),
  );
}
const reply =
  (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), { status, headers });

describe('state machine', () => {
  it('full flow: pending, paired, probe ok, 401 reauth_required, re-pair succeeds', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'not_paired',
      paired: false,
    });

    await h.call('POST /pair');
    await h.tick();
    expect(h.app.statuses.at(-1)).toBe(COPY.pairingInProgress);
    await h.tick(5_000);
    await h.resolveHeld(h.ok());
    await h.untilState('connected');
    expect(h.statusCalls()).toBe(1);
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'connected', paired: true });

    // An hour later the probe gets a 401: keep the credential, stop, ask for a new pairing.
    h.statusReplies.push(reply(401, { code: 'integration_unauthorized' }));
    await h.tick(70 * MIN);
    expect(h.statusCalls()).toBe(2);
    const st = (await h.call('GET /status')).body;
    expect(st).toMatchObject({ state: 'reauth_required', paired: false, vesselLabel: 'Sea Hag' });
    expect(h.app.statuses.at(-1)).toBe(
      `ERR Pairing with VesselTwin is no longer valid. Pair again.`,
    );
    // The tombstone write (temp file, rename, dir fsync) is async: wait for it to settle.
    await h.untilFiles(['credential.json']);
    await h.until(async () =>
      (await readFile(join(h.dir, 'credential.json'), 'utf8')).includes('reauthRequired'),
    );
    // The dead credential is replaced by a secret-free tombstone (same 0600 file).
    const tomb = JSON.parse(await readFile(join(h.dir, 'credential.json'), 'utf8')) as object;
    expect(Object.keys(tomb).sort()).toEqual([
      'apiOrigin',
      'pairedAt',
      'reauthRequired',
      'vesselLabel',
    ]);
    expect(tomb).toMatchObject({ reauthRequired: true, vesselLabel: 'Sea Hag', apiOrigin: ORIGIN });
    expect(JSON.stringify(tomb)).not.toContain('vti_');
    expect(statSync(join(h.dir, 'credential.json')).mode & 0o777).toBe(0o600);
    await h.tick(5 * 60 * MIN);
    expect(h.statusCalls()).toBe(2); // never retried

    // /pair is allowed in reauth_required, and success overwrites the credential.
    expect((await h.call('POST /pair')).status).toBe(202);
    await h.tick();
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'pairing',
      pairing: { userCode: 'BBBB-BBBB' },
    });
    await h.tick(5_000);
    h.held[1]?.resolve(
      new Response(
        JSON.stringify({
          ...tokenBody,
          credentialId: 'cid-2',
          credential: `vti_${'G'.repeat(43)}`,
        }),
        { status: 200 },
      ),
    );
    await h.untilState('connected');
    await h.until(() => h.statusCalls() === 3);
    expect(h.statusCalls()).toBe(3);
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'connected', paired: true });
    await h.until(async () =>
      (await readFile(join(h.dir, 'credential.json'), 'utf8')).includes('cid-2'),
    );
    expect(JSON.parse(await readFile(join(h.dir, 'credential.json'), 'utf8'))).toMatchObject({
      credentialId: 'cid-2',
    });
    h.plugin.stop();
  });

  it('a restart during pairing means pairing again: no resume, no stale polling', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000);
    expect(h.held).toHaveLength(1);
    h.plugin.stop();
    h.plugin.start({});
    await h.tick();
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'not_paired',
      pairing: null,
    });
    await h.tick(10 * MIN);
    expect(h.calls.filter((u) => u.endsWith('/pairing/token'))).toHaveLength(1); // only the old one
    expect(h.calls.filter((u) => u.endsWith('/pairing/start'))).toHaveLength(1);
    await h.resolveHeld(h.ok());
    await h.tick();
    await h.untilFiles([]);
    h.plugin.stop();
  });

  it.each([
    ['missing', undefined, COPY.reauth],
    ['different', 'https://other.example', COPY.reauthOrigin],
  ])(
    'a credential with a %s origin goes to reauth_required with zero network calls',
    async (_n, origin, copy) => {
      const dir = tempDir();
      await seed(dir, { apiOrigin: origin });
      const h = harness({ dir });
      h.plugin.start({});
      await h.tick();
      await h.untilState('reauth_required');
      expect((await h.call('GET /status')).body).toMatchObject({
        state: 'reauth_required',
        paired: false,
      });
      await h.tick(3 * 60 * MIN);
      expect(h.calls).toEqual([]);
      expect(h.app.statuses.at(-1)).toBe(`ERR ${copy}`);
      h.plugin.stop();
    },
  );

  it('origin-change copy is neutral: no URLs, no server codes; real 401s keep the generic copy', () => {
    expect(COPY.reauthOrigin).toBe(
      `The VesselTwin API address changed since pairing. Pair again, or restore the previous address.`,
    );
    expect(COPY.reauthOrigin).not.toMatch(/https?:|integration_|\.example/);
    expect(COPY.reauth).toMatch(/no longer valid/);
    expect(COPY.reauth).not.toBe(COPY.reauthOrigin);
  });

  it('a changed API URL after pairing shows the origin copy', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.plugin.start({ apiBaseUrl: 'https://other.example' });
    await h.tick();
    await h.until(() => h.app.statuses.at(-1) === `ERR ${COPY.reauthOrigin}`);
    expect(h.app.statuses.at(-1)).toBe(`ERR ${COPY.reauthOrigin}`);
    expect(h.app.statuses.at(-1)).not.toMatch(/other\.example|vesseltwin\.io/);
    h.plugin.stop();
  });

  it('a real 401 keeps the generic re-pair copy, not the origin copy', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.statusReplies.push(reply(401, { code: 'integration_unauthorized' }));
    h.plugin.start({});
    await h.tick();
    await h.untilState('reauth_required');
    expect(h.app.statuses.at(-1)).toBe(`ERR ${COPY.reauth}`);
    h.plugin.stop();
  });

  it('a stale error is cleared when pairing starts again', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    // Reuse the rig: first pairing fails (a held reply is never used; make start fail via expiry).
    await h.call('POST /pair');
    await h.tick(5_000);
    await h.resolveHeld(new Response(JSON.stringify({ error: 'expired_token' }), { status: 400 }));
    await h.untilState('pairing_failed');
    expect(h.app.statuses.at(-1)).toBe(`ERR ${FAILURE_COPY.expired}`);
    const before = h.app.statuses.length;
    await h.call('POST /pair');
    await h.untilState('pairing');
    const after = h.app.statuses.slice(before);
    expect(after).toEqual(['ERR ', COPY.pairingInProgress]); // error cleared, then the status line
    h.plugin.stop();
  });

  it('a stale reauth error is cleared once re-paired and connected', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.statusReplies.push(reply(401, { code: 'integration_unauthorized' }));
    h.plugin.start({});
    await h.tick();
    await h.untilState('reauth_required');
    expect(h.app.statuses.at(-1)).toBe(`ERR ${COPY.reauth}`);
    // Re-pair and connect: the reauth error must not linger.
    await h.call('POST /pair');
    await h.tick(5_000);
    await h.resolveHeld(h.ok());
    await h.untilState('connected');
    const i = h.app.statuses.lastIndexOf('ERR ');
    expect(i).toBeGreaterThan(-1);
    expect(h.app.statuses.slice(i).every((l) => !l.startsWith('ERR ') || l === 'ERR ')).toBe(true);
    expect(h.app.statuses.at(-1)).toMatch(/^Paired with Sea Hag/);
    h.plugin.stop();
  });

  it('a credential issued for a configured non-default origin works against it', async () => {
    const dir = tempDir();
    await seed(dir, { apiOrigin: 'https://h.example' });
    const h = harness({ dir });
    h.plugin.start({ apiBaseUrl: 'https://h.example/api' });
    await h.tick();
    expect(h.calls).toEqual(['https://h.example/api/v1/integrations/status']);
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'connected',
      apiOrigin: 'https://h.example',
    });
    h.plugin.stop();
  });

  const lines: [string, () => Response, string, Record<string, unknown>, boolean][] = [
    [
      'connected',
      () => new Response(JSON.stringify(okStatusBody()), { status: 200 }),
      `Paired with Sea Hag. ${OFF}`,
      { state: 'connected', updateRecommended: false, clockSkewWarning: false },
      false,
    ],
    [
      'connected with update hint and clock skew (hint stays out of the line)',
      () =>
        new Response(
          JSON.stringify({
            ...okStatusBody(),
            pluginUpdateRecommended: true,
            serverTime: new Date(Date.now() + 10 * MIN).toISOString(),
          }),
          { status: 200 },
        ),
      `Paired with Sea Hag. This device's clock differs from VesselTwin's. Check the date and time. ${OFF}`,
      { state: 'connected', updateRecommended: true, clockSkewWarning: true },
      false,
    ],
    [
      'connected with a newer server contract (no update claim in the line)',
      () => new Response(JSON.stringify({ ...okStatusBody(), latestContract: 3 }), { status: 200 }),
      `Paired with Sea Hag. ${OFF}`,
      { state: 'connected', updateRecommended: true, clockSkewWarning: false },
      false,
    ],
    [
      'paused (feature off)',
      reply(503, { code: 'integration_feature_unavailable' }),
      `Paired with Sea Hag. VesselTwin integrations are not available for your account right now. The plugin will keep checking.`,
      { state: 'paused', paired: true },
      false,
    ],
    [
      'paused (plan)',
      reply(403, { code: 'integration_paused_plan' }),
      `Paired with Sea Hag. The connection is paused for your VesselTwin plan. The plugin will keep checking.`,
      { state: 'paused', paired: true },
      false,
    ],
    [
      'offline',
      reply(503, {}),
      `Paired with Sea Hag. Can't reach VesselTwin right now. The plugin will keep trying.`,
      { state: 'offline', paired: true },
      false,
    ],
    [
      'update_required (426)',
      reply(426, { code: 'integration_contract_unsupported' }),
      `Paired with Sea Hag. This plugin version is not supported by VesselTwin. Update the plugin.`,
      { state: 'update_required', paired: true },
      true,
    ],
    [
      'update_required (minContract)',
      () => new Response(JSON.stringify({ ...okStatusBody(), minContract: 3 }), { status: 200 }),
      `Paired with Sea Hag. This plugin version is not supported by VesselTwin. Update the plugin.`,
      { state: 'update_required', paired: true },
      true,
    ],
    [
      'stopped by a scope error (reported as update_required)',
      reply(403, { code: 'integration_scope' }),
      `Paired with Sea Hag. This plugin version is not supported by VesselTwin. Update the plugin.`,
      { state: 'update_required', paired: true },
      true,
    ],
    [
      'reauth_required',
      reply(401, { code: 'integration_unauthorized' }),
      `Pairing with VesselTwin is no longer valid. Pair again.`,
      { state: 'reauth_required', paired: false },
      true,
    ],
  ];
  it.each(lines)('status line and /status for %s', async (_n, r, line, body, isError) => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.statusReplies.push(r);
    h.plugin.start({});
    const expected = `${isError ? 'ERR ' : ''}${line}`;
    await h.tick();
    // The credential read is real fs I/O; wait for the settled line, not a fixed pause.
    await h.until(() => h.app.statuses.at(-1) === expected);
    expect(h.app.statuses.at(-1)).toBe(expected);
    const out = (await h.call('GET /status')).body;
    expect(out).toMatchObject(body);
    expect(out.message).toBe(line);
    expect(JSON.stringify(out)).not.toMatch(/integration_|vti_|dc_/);
    expect(typeof out.lastCheckedAt).toBe('string');
    h.plugin.stop();
  });

  it('shows the checking line until the first probe returns', async () => {
    const dir = tempDir();
    await seed(dir);
    const app = fakeApp(dir);
    const plugin = createPlugin(app, { fetch: () => new Promise<Response>(() => undefined) });
    plugin.start({});
    await vi.waitFor(() => {
      expect(app.statuses.at(-1)).toBe(`Paired with Sea Hag. Checking the connection.`);
    });
    plugin.stop();
  });

  it('keeps probing hourly while paused or offline, never faster than Retry-After', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.statusReplies.push(
      reply(503, { code: 'integration_feature_unavailable' }, { 'retry-after': '7200' }),
    );
    h.plugin.start({});
    await h.tick();
    expect(h.statusCalls()).toBe(1);
    await h.tick(110 * MIN);
    expect(h.statusCalls()).toBe(1);
    await h.tick(11 * MIN);
    expect(h.statusCalls()).toBe(2);
    expect((await h.call('GET /status')).body.state).toBe('connected');
    h.plugin.stop();
  });

  it('/pair is refused with 409 in every credentialed working state', async () => {
    for (const r of [
      reply(503, {}),
      reply(503, { code: 'integration_feature_unavailable' }),
      reply(426, {}),
      () => new Response(JSON.stringify(okStatusBody()), { status: 200 }),
    ]) {
      const dir = tempDir();
      await seed(dir);
      const h = harness({ dir });
      h.statusReplies.push(r);
      h.plugin.start({});
      // The credential load (which precedes the first probe) must be done, or /pair answers 503.
      await h.until(() => h.statusCalls() === 1);
      expect((await h.call('POST /pair')).status).toBe(409);
      expect(h.calls.some((u) => u.includes('/pairing/'))).toBe(false);
      h.plugin.stop();
    }
  });

  it('pairing_failed exposes the reason, and /pair can start again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const dir = tempDir();
    const app = fakeApp(dir);
    let n = 0;
    const plugin = createPlugin(app, {
      fetch: (url) => {
        if (url.endsWith('/pairing/start')) {
          n += 1;
          return Promise.resolve(
            n === 1
              ? new Response('{}', { status: 503 })
              : new Response(
                  JSON.stringify({
                    deviceCode: 'dc_abcdefghijklmnop',
                    userCode: 'CCCC-DDDD',
                    verificationUrl: 'https://vesseltwin.io/connect',
                    interval: 5,
                    expiresIn: 600,
                  }),
                  { status: 200 },
                ),
          );
        }
        return new Promise<Response>(() => undefined);
      },
    });
    const routes: Record<string, RouteFn> = {};
    plugin.registerWithRouter({
      get: (p, hd) => {
        routes[`GET ${p}`] = hd;
      },
      post: (p, hd) => {
        routes[`POST ${p}`] = hd;
      },
    });
    const call = async (r: string) => {
      let body: unknown;
      const res: ResponseLike = { status: () => res, json: (b) => (body = b) };
      await routes[r]?.({}, res);
      return body as Record<string, unknown>;
    };
    plugin.start({});
    await vi.advanceTimersByTimeAsync(0);
    await realPause(40);
    await call('POST /pair');
    await vi.advanceTimersByTimeAsync(0);
    await realPause(40);
    expect(await call('GET /status')).toMatchObject({
      state: 'pairing_failed',
      paired: false,
      pairing: { reason: 'unavailable' },
      message: 'VesselTwin is not available right now. Try again later.',
    });
    expect(app.statuses.at(-1)).toBe('ERR VesselTwin is not available right now. Try again later.');
    await call('POST /pair');
    await vi.advanceTimersByTimeAsync(0);
    await realPause(40);
    expect(await call('GET /status')).toMatchObject({
      state: 'pairing',
      pairing: { userCode: 'CCCC-DDDD' },
    });
    plugin.stop();
  });

  it('/unpair stops the monitor and stop() clears its timer: no probes afterwards', async () => {
    for (const how of ['unpair', 'stop'] as const) {
      const dir = tempDir();
      await seed(dir);
      const h = harness({ dir });
      h.plugin.start({});
      await h.tick();
      expect(h.statusCalls()).toBe(1);
      if (how === 'unpair') await h.call('POST /unpair');
      else h.plugin.stop();
      await h.tick(5 * 60 * MIN);
      expect(h.statusCalls()).toBe(1);
      h.plugin.stop();
    }
  });

  it('a config error with a stored credential makes no calls and reads nothing', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.plugin.start({ apiBaseUrl: 'ftp://nope' });
    await h.tick(2 * 60 * MIN);
    expect(h.calls).toEqual([]);
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'config_error',
      apiOrigin: null,
      paired: false,
    });
    h.plugin.stop();
  });

  it('an unreadable credential file is reported neutrally as config_error', async () => {
    const dir = tempDir();
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(dir, 'credential.json'));
    const h = harness({ dir });
    h.plugin.start({});
    await h.tick();
    const out = (await h.call('GET /status')).body;
    expect(out.state).toBe('config_error');
    expect(String(out.message)).toMatch(/Can't read the stored VesselTwin connection/);
    expect(JSON.stringify(out)).not.toMatch(/EISDIR|credential\.json|\/var|\/tmp/);
    expect(h.calls).toEqual([]);
    h.plugin.stop();
  });

  it('never exposes the credential or device code in /status or the status lines', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000);
    const pending = JSON.stringify((await h.call('GET /status')).body);
    await h.resolveHeld(h.ok());
    await h.untilState('connected');
    const done = JSON.stringify((await h.call('GET /status')).body);
    for (const text of [pending, done, h.app.statuses.join('\n')]) {
      expect(text).not.toContain(FAKE_CRED);
      expect(text).not.toContain('dc_');
      expect(text).not.toContain('deviceCode');
    }
    h.plugin.stop();
  });
});

describe('tombstone after a 401', () => {
  const credFile = (dir: string) => join(dir, 'credential.json');

  async function reachReauth() {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.statusReplies.push(reply(401, { code: 'integration_unauthorized' }));
    h.plugin.start({});
    await h.tick();
    expect(h.statusCalls()).toBe(1);
    // The 401 handler rewrites the credential file asynchronously; wait for the tombstone to land.
    await h.until(() => {
      try {
        const f = JSON.parse(readFileSync(credFile(dir), 'utf8')) as Record<string, unknown>;
        return f.reauthRequired === true && !('credential' in f);
      } catch {
        return false;
      }
    });
    h.plugin.stop();
    return { dir, h };
  }

  it('a 401 leaves a file with no credential or credentialId', async () => {
    const { dir } = await reachReauth();
    const tomb = JSON.parse(await readFile(credFile(dir), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(tomb)).not.toContain('credential');
    expect(Object.keys(tomb)).not.toContain('credentialId');
    expect(tomb).toMatchObject({
      reauthRequired: true,
      vesselLabel: 'Sea Hag',
      apiOrigin: ORIGIN,
      pairedAt: '2030-01-01T00:00:00.000Z',
    });
    expect(readFileSyncText(credFile(dir))).not.toContain(FAKE_CRED);
  });

  it('a restart over the tombstone is reauth_required and makes zero network calls', async () => {
    const { dir } = await reachReauth();
    const h2 = harness({ dir });
    h2.plugin.start({});
    // Wait for the restart's credential load to finish (state leaves its initial value), then let
    // three hours of fake time pass so any timer that could trigger a probe has fired.
    await h2.untilState('reauth_required');
    await h2.tick(3 * 60 * MIN);
    expect(h2.calls).toEqual([]);
    expect((await h2.call('GET /status')).body).toMatchObject({
      state: 'reauth_required',
      paired: false,
      vesselLabel: 'Sea Hag',
    });
    expect(h2.app.statuses.at(-1)).toBe(`ERR ${COPY.reauth}`);
    h2.plugin.stop();
  });

  it('a hand-made tombstone is also reauth_required with zero calls', async () => {
    const dir = tempDir();
    await writeFile(credFile(dir), JSON.stringify({ reauthRequired: true, apiOrigin: ORIGIN }));
    const h = harness({ dir });
    h.plugin.start({});
    await h.tick();
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'reauth_required' });
    expect(h.calls).toEqual([]);
    h.plugin.stop();
  });

  it('re-pairing overwrites the tombstone with a fresh credential', async () => {
    const { dir } = await reachReauth();
    const h2 = harness({ dir });
    h2.plugin.start({});
    await h2.tick();
    expect((await h2.call('POST /pair')).status).toBe(202);
    await h2.tick(5_000);
    await h2.resolveHeld(h2.ok());
    await h2.untilState('connected');
    expect((await h2.call('GET /status')).body).toMatchObject({ state: 'connected', paired: true });
    const file = JSON.parse(await readFile(credFile(dir), 'utf8')) as Record<string, unknown>;
    expect(file).toMatchObject({ credential: FAKE_CRED, credentialId: 'cid-1' });
    expect(file).not.toHaveProperty('reauthRequired');
    expect(statSync(credFile(dir)).mode & 0o777).toBe(0o600);
    h2.plugin.stop();
  });

  it('/unpair deletes the tombstone', async () => {
    const { dir } = await reachReauth();
    const h2 = harness({ dir });
    h2.plugin.start({});
    await h2.tick();
    expect((await h2.call('POST /unpair')).status).toBe(200);
    await h2.untilFiles([]);
    expect((await h2.call('GET /status')).body).toMatchObject({ state: 'not_paired' });
    h2.plugin.stop();
  });

  it('an origin mismatch (no call made) does not tombstone the credential', async () => {
    const dir = tempDir();
    await seed(dir, { apiOrigin: 'https://elsewhere.test' });
    const h = harness({ dir });
    h.plugin.start({});
    await h.tick();
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'reauth_required' });
    expect(h.calls).toEqual([]);
    expect(JSON.parse(await readFile(credFile(dir), 'utf8'))).toHaveProperty('credential');
    h.plugin.stop();
  });
});

function readFileSyncText(file: string): string {
  return readFileSync(file, 'utf8');
}

describe('unpair, cleanup and route hardening', () => {
  it('unpair bumps the epoch first: a racing credential load cannot start a monitor', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.plugin.start({}); // the credential read is now in flight
    expect((await h.call('POST /unpair')).status).toBe(200);
    await h.tick(2 * MIN);
    expect(h.statusCalls()).toBe(0);
    await h.untilFiles([]);
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'not_paired' });
    expect(h.app.statuses.at(-1)).toBe(COPY.unpaired);
    h.plugin.stop();
  });

  it('refuses /pair while an unpair is still clearing the store', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realClear = CredentialStore.prototype.clear.bind(new CredentialStore(dir));
    const spy = vi.spyOn(CredentialStore.prototype, 'clear').mockImplementation(async () => {
      await gate;
      return realClear();
    });
    try {
      h.plugin.start({});
      await h.tick();
      const un = h.call('POST /unpair');
      await h.tick();
      const during = await h.call('POST /pair');
      expect(during.status).toBe(503);
      expect(during.body).toEqual({ error: COPY.starting });
      release();
      expect((await un).status).toBe(200);
      expect((await h.call('POST /pair')).status).toBe(202);
      h.plugin.stop();
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('logs, redacted, when the stale-run cleanup cannot clear the file', async () => {
    const h = harness();
    const debug = vi.fn<(m: string) => void>();
    h.app.debug = debug;
    h.plugin.start({});
    await h.tick();
    const write = vi.spyOn(CredentialStore.prototype, 'write').mockImplementation(() => {
      h.plugin.stop(); // cancelled while the file is being written
      return Promise.resolve();
    });
    const clear = vi
      .spyOn(CredentialStore.prototype, 'clear')
      .mockRejectedValue(new Error(`boom ${FAKE_CRED}`));
    try {
      await h.call('POST /pair');
      await h.tick(5_000);
      await h.resolveHeld(h.ok());
      await h.until(() => clear.mock.calls.length > 0);
      await h.tick();
      expect(clear).toHaveBeenCalled();
      const logged = debug.mock.calls.map((c) => c[0]);
      expect(logged.some((l) => l.startsWith('stale pairing cleanup failed'))).toBe(true);
      expect(logged.join('\n')).not.toContain(FAKE_CRED);
    } finally {
      write.mockRestore();
      clear.mockRestore();
    }
  });

  it('Sec-Fetch-Site same-origin or none is allowed; Origin null or unparsable stays 403', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    const proxied = { origin: 'https://boat.example', host: 'internal:3000' };
    expect((await h.call('GET /status', proxied)).status).toBe(403);
    for (const site of ['same-origin', 'none', 'Same-Origin']) {
      expect((await h.call('GET /status', { ...proxied, 'sec-fetch-site': site })).status).toBe(
        200,
      );
    }
    for (const site of ['cross-site', 'same-site']) {
      expect((await h.call('GET /status', { ...proxied, 'sec-fetch-site': site })).status).toBe(
        403,
      );
    }
    for (const origin of ['null', 'not a url']) {
      const hdrs = { origin, host: 'boat:3000', 'sec-fetch-site': 'same-origin' };
      expect((await h.call('POST /pair', hdrs)).status).toBe(403);
    }
    expect(h.calls).toEqual([]);
    // no Origin at all: still allowed
    expect((await h.call('GET /status', { 'sec-fetch-site': 'cross-site' })).status).toBe(200);
    h.plugin.stop();
  });

  it('GET /status says the plugin is not running before start and after stop', async () => {
    const h = harness();
    const before = await h.call('GET /status');
    expect(before.status).toBe(503);
    expect(before.body).toEqual({ error: COPY.notRunning });
    h.plugin.start({});
    await h.tick();
    expect((await h.call('GET /status')).status).toBe(200);
    h.plugin.stop();
    const after = await h.call('GET /status');
    expect(after.status).toBe(503);
    expect(after.body).toEqual({ error: COPY.notRunning });
  });

  it('strips invisible format characters from the vessel label', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000);
    await h.resolveHeld(
      new Response(JSON.stringify({ ...tokenBody, vesselLabel: 'Sea\u202eHag\u200b\ufeff' }), {
        status: 200,
      }),
    );
    await h.untilState('connected');
    expect((await h.call('GET /status')).body.vesselLabel).toBe('Sea Hag');
    h.plugin.stop();
  });

  it('a pairing start with an unsafe verification URL is rejected without showing it', async () => {
    const dir = tempDir();
    const app = fakeApp(dir);
    const fetchFn = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            deviceCode: 'dc_x',
            userCode: 'AAAA-AAAA',
            verificationUrl: 'javascript:alert(1)',
            interval: 5,
            expiresIn: 600,
          }),
          { status: 200 },
        ),
      );
    const p = createPlugin(app, { fetch: fetchFn });
    p.start({});
    const routes: Record<string, RouteFn> = {};
    p.registerWithRouter({
      get: () => undefined,
      post: (path, hd) => {
        routes[path] = hd;
      },
    });
    await vi.waitFor(() => {
      expect(app.statuses.at(-1)).toMatch(/Not paired/);
    });
    const res: ResponseLike = { status: () => res, json: () => undefined };
    await routes['/pair']?.({}, res);
    await vi.waitFor(() => {
      expect(app.statuses.at(-1)).toBe(`ERR ${FAILURE_COPY.rejected}`);
    });
    expect(app.statuses.join('\n')).not.toMatch(/javascript|AAAA/);
    p.stop();
  });

  it('copy never points at a plugin page', () => {
    for (const text of [...Object.values(FAILURE_COPY), ...Object.values(COPY)]) {
      expect(text).not.toMatch(/plugin page/i);
    }
  });
});

function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => {
    open = r;
  });
  return { p, open };
}

describe('lifecycle races and the status line', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never puts the pairing code or URL in a status line, only in the admin /status body', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick();
    expect(h.app.statuses.at(-1)).toBe(COPY.pairingInProgress);
    expect(COPY.pairingInProgress).toContain('Webapps');
    expect((await h.call('GET /status')).body.pairing).toMatchObject({ userCode: 'AAAA-AAAA' });
    for (const line of h.app.statuses) expect(line).not.toMatch(/AAAA|connect/);
    h.plugin.stop();
  });

  it('POST /pair is refused until the stored credential has loaded, with zero network calls', async () => {
    const dir = tempDir();
    await seed(dir);
    const g = gate();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with .call below
    const read = CredentialStore.prototype.read;
    vi.spyOn(CredentialStore.prototype, 'read').mockImplementation(async function (
      this: CredentialStore,
    ) {
      await g.p;
      return read.call(this);
    });
    const h = harness({ dir });
    h.plugin.start({});
    await h.tick();
    const early = await h.call('POST /pair');
    expect(early.status).toBe(503);
    expect(early.body).toEqual({ error: COPY.starting });
    expect(h.calls).toHaveLength(0);
    g.open();
    await h.untilState('connected');
    // Loaded and paired: now it is the normal refusal, still without a pairing/start call.
    expect((await h.call('POST /pair')).status).toBe(409);
    expect(h.calls.some((u) => u.endsWith('/pairing/start'))).toBe(false);
    h.plugin.stop();
  });

  it('a pairing write that outlives stop() cannot leave file and monitor out of step', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000); // token poll in flight

    const writeGate = gate();
    const clearGate = gate();
    const readGate = gate();
    let clearCalled = false;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with .call below
    const { write, clear, read } = CredentialStore.prototype;
    vi.spyOn(CredentialStore.prototype, 'write').mockImplementation(async function (
      this: CredentialStore,
      c,
    ) {
      await writeGate.p;
      return write.call(this, c);
    });
    vi.spyOn(CredentialStore.prototype, 'clear').mockImplementation(async function (
      this: CredentialStore,
    ) {
      clearCalled = true;
      await clearGate.p;
      return clear.call(this);
    });
    vi.spyOn(CredentialStore.prototype, 'read').mockImplementation(async function (
      this: CredentialStore,
    ) {
      await readGate.p;
      return read.call(this);
    });

    await h.resolveHeld(h.ok()); // approval arrives; the credential write is now pending
    await h.tick();
    h.plugin.stop();
    h.plugin.start({}); // the next lifecycle begins while the old write is pending
    await h.tick();
    writeGate.open(); // file lands, the stale run then tries to clear it
    await h.until(() => clearCalled);
    readGate.open(); // a load that did not wait for the stale run would now see the file
    await h.tick();
    clearGate.open();
    await h.until(() => h.files().length === 0);
    await h.tick(2 * MIN);

    await h.untilFiles([]);
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'not_paired',
      paired: false,
    });
    expect(h.statusCalls()).toBe(0); // no monitor on a credential that was deleted
    h.plugin.stop();
  });

  it('an unrecognised 401 stops probing but keeps the credential file untouched', async () => {
    for (const body of [{}, { code: 'something_else' }]) {
      const dir = tempDir();
      await seed(dir);
      const before = await readFile(join(dir, 'credential.json'), 'utf8');
      const h = harness({ dir });
      h.statusReplies.push(reply(401, body));
      h.plugin.start({});
      await h.tick();
      expect(h.statusCalls()).toBe(1);
      expect((await h.call('GET /status')).body).toMatchObject({
        state: 'reauth_required',
        paired: false,
      });
      await h.tick(3 * 60 * MIN);
      expect(h.statusCalls()).toBe(1); // stopped
      expect(await readFile(join(dir, 'credential.json'), 'utf8')).toBe(before);
      await h.untilFiles(['credential.json']);
      h.plugin.stop();
    }
  });

  it('a restart during an unpair waits for the clear and does not start a monitor on a doomed credential', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    const clearGate = gate();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with .call below
    const clear = CredentialStore.prototype.clear;
    vi.spyOn(CredentialStore.prototype, 'clear').mockImplementation(async function (
      this: CredentialStore,
    ) {
      await clearGate.p;
      return clear.call(this);
    });
    h.plugin.start({});
    await h.tick();
    const before = h.statusCalls(); // the first lifecycle's own probe
    const un = h.call('POST /unpair');
    await h.tick();
    h.plugin.start({}); // restart while the clear is still pending
    await h.tick(2 * MIN);
    expect(h.statusCalls()).toBe(before); // the new lifecycle has not read the soon-deleted credential
    clearGate.open();
    expect((await un).status).toBe(200);
    await h.tick(2 * MIN);
    expect(h.statusCalls()).toBe(before);
    await h.untilFiles([]);
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'not_paired' });
    // The stale unpair must not stamp the new lifecycle with the revoke reminder.
    expect(h.app.statuses.at(-1)).not.toBe(COPY.unpaired);
    h.plugin.stop();
  });

  it('a stop during an unpair leaves the stopped state untouched when the clear finishes', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    const clearGate = gate();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with .call below
    const clear = CredentialStore.prototype.clear;
    vi.spyOn(CredentialStore.prototype, 'clear').mockImplementation(async function (
      this: CredentialStore,
    ) {
      await clearGate.p;
      return clear.call(this);
    });
    h.plugin.start({});
    await h.tick();
    const un = h.call('POST /unpair');
    await h.tick();
    h.plugin.stop();
    const before = h.app.statuses.length;
    clearGate.open();
    expect((await un).status).toBe(200);
    expect(h.app.statuses.length).toBe(before);
    await h.untilFiles([]);
  });

  it('keeps the revoke reminder after unpair until the next start or pairing', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.plugin.start({});
    await h.untilState('connected');
    await h.call('POST /unpair');
    expect(h.app.statuses.at(-1)).toBe(COPY.unpaired);
    h.plugin.stop();
    h.plugin.start({});
    await h.until(() => h.app.statuses.at(-1) === COPY.notPaired);
    h.plugin.stop();
  });
});

describe('credential file permission warning', () => {
  const unrestrictable = (mode: number) => {
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (...a: Parameters<typeof fsp.open>) => {
      const fh = await realOpen(...a);
      if (a[1] !== 'wx') return fh;
      vi.spyOn(fh, 'chmod').mockRejectedValue(Object.assign(new Error('x'), { code: 'EPERM' }));
      const real = fh.stat.bind(fh);
      vi.spyOn(fh, 'stat').mockImplementation(async (...x: []) =>
        Object.assign(await real(...x), { mode: 0o100000 | mode }),
      );
      return fh;
    });
  };
  const pairOnce = async (h: ReturnType<typeof harness>) => {
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick();
    await h.tick(5_000);
    await h.resolveHeld(h.ok());
    await h.untilState('connected');
  };

  it.skipIf(process.platform === 'win32')(
    'warns on /status (admin-only) after a save that could not be restricted, never in the status line',
    async () => {
      unrestrictable(0o644);
      const h = harness();
      const debug = vi.fn<(m: string) => void>();
      h.app.debug = debug;
      await pairOnce(h);
      const body = (await h.call('GET /status')).body;
      expect(body.warnings).toEqual(['credential_permissions']);
      for (const line of h.app.statuses)
        expect(line).not.toMatch(/permission|restrict|credential/i);
      const logged = debug.mock.calls.map((c) => c[0]).filter((m) => /permission/.test(m));
      expect(logged).toHaveLength(1);
      expect(logged[0]).not.toContain(h.dir);
      // unpair clears it
      await h.call('POST /unpair');
      expect((await h.call('GET /status')).body.warnings).toEqual([]);
      h.plugin.stop();
    },
  );

  it('does not warn when the save is restricted', async () => {
    unrestrictable(0o600);
    const h = harness();
    await pairOnce(h);
    expect((await h.call('GET /status')).body.warnings).toEqual([]);
    h.plugin.stop();
  });

  it.skipIf(process.platform === 'win32')(
    'warns after a restart that reads a group/other-readable credential file',
    async () => {
      const dir = tempDir();
      await seed(dir);
      await chmod(join(dir, 'credential.json'), 0o644);
      const h = harness({ dir });
      h.plugin.start({});
      await h.untilState('connected');
      expect((await h.call('GET /status')).body.warnings).toEqual(['credential_permissions']);
      for (const line of h.app.statuses) expect(line).not.toMatch(/permission|restrict/i);
      h.plugin.stop();
      await chmod(join(dir, 'credential.json'), 0o600);
      h.plugin.start({});
      await h.untilState('connected');
      expect((await h.call('GET /status')).body.warnings).toEqual([]);
      h.plugin.stop();
    },
  );
});

describe('overlapping unpairs', () => {
  it('a second unpair waits for the first, and pairing stays refused until the last one finishes', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    const gates = [gate(), gate()];
    let n = 0;
    let running = 0;
    let maxRunning = 0;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with .call below
    const clear = CredentialStore.prototype.clear;
    vi.spyOn(CredentialStore.prototype, 'clear').mockImplementation(async function (
      this: CredentialStore,
    ) {
      const mine = gates[n++];
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await mine?.p;
      await clear.call(this);
      running -= 1;
    });
    h.plugin.start({});
    await h.tick();
    const un1 = h.call('POST /unpair');
    await h.tick();
    const un2 = h.call('POST /unpair');
    await h.tick();
    expect(n).toBe(1); // the second has not started clearing
    gates[0]?.open();
    expect((await un1).status).toBe(200);
    await h.tick();
    expect((await h.call('POST /pair')).status).toBe(503); // second unpair still in flight
    gates[1]?.open();
    expect((await un2).status).toBe(200);
    expect(maxRunning).toBe(1);
    expect((await h.call('POST /pair')).status).toBe(202);
    h.plugin.stop();
  });
});

describe('cancel pairing', () => {
  it('answers 409 with neutral copy when nothing is pending, without any network call', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    const out = await h.call('POST /pair/cancel');
    expect(out.status).toBe(409);
    expect(out.body).toEqual({ error: COPY.nothingToCancel });
    expect(COPY.nothingToCancel).toBe('No pairing is waiting for approval.');
    expect(h.calls).toEqual([]);
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'not_paired' });
    h.plugin.stop();
  });

  it('cancels a pending pairing: idle state, status line reset, a late approval is ignored', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    await h.call('POST /pair');
    await h.tick(5_000);
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'pairing' });
    const out = await h.call('POST /pair/cancel');
    expect(out).toEqual({ status: 200, body: { cancelled: true } });
    // The route reports by itself: no wait for the next poll.
    expect(h.app.statuses.at(-1)).toBe(COPY.notPaired);
    const st = (await h.call('GET /status')).body;
    expect(st).toMatchObject({ state: 'not_paired', paired: false, pairing: null });
    // The owner approves just as Cancel was pressed: nothing is saved or started.
    await h.resolveHeld(h.ok());
    await h.tick(10_000);
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'not_paired' });
    expect(h.files()).toEqual([]);
    expect(h.statusCalls()).toBe(0);
    // A second cancel has nothing to cancel, and pairing can start again.
    expect((await h.call('POST /pair/cancel')).status).toBe(409);
    expect((await h.call('POST /pair')).status).toBe(202);
    await h.tick();
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'pairing',
      pairing: { userCode: 'BBBB-BBBB' },
    });
    h.plugin.stop();
  });

  it('answers 409 while the approved credential is being saved', async () => {
    const h = harness();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound via .call(this)
    const realWrite = CredentialStore.prototype.write;
    const spy = vi.spyOn(CredentialStore.prototype, 'write').mockImplementation(async function (
      this: CredentialStore,
      c,
    ) {
      await gate;
      return realWrite.call(this, c);
    });
    try {
      h.plugin.start({});
      await h.tick();
      await h.call('POST /pair');
      await h.tick(5_000);
      await h.resolveHeld(h.ok());
      await h.until(() => spy.mock.calls.length > 0);
      expect((await h.call('GET /status')).body.state).toBe('checking');
      const out = await h.call('POST /pair/cancel');
      expect(out).toEqual({ status: 409, body: { error: COPY.nothingToCancel } });
      release();
      await h.untilState('connected');
      expect((await h.call('GET /status')).body).toMatchObject({ paired: true });
      h.plugin.stop();
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('keeps the re-pair marker: 409 without a pending pairing, and cancelling a re-pair leaves it', async () => {
    const dir = tempDir();
    const tomb = {
      reauthRequired: true,
      vesselLabel: 'Sea Hag',
      apiOrigin: ORIGIN,
      pairedAt: '2030-01-01T00:00:00.000Z',
    };
    await writeFile(join(dir, 'credential.json'), JSON.stringify(tomb));
    const h = harness({ dir });
    h.plugin.start({});
    await h.untilState('reauth_required');
    expect((await h.call('POST /pair/cancel')).status).toBe(409);
    await h.call('POST /pair');
    await h.tick(5_000);
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'pairing' });
    expect((await h.call('POST /pair/cancel')).status).toBe(200);
    expect((await h.call('GET /status')).body).toMatchObject({
      state: 'reauth_required',
      paired: false,
    });
    expect(JSON.parse(await readFile(join(dir, 'credential.json'), 'utf8'))).toEqual(tomb);
    expect(h.statusCalls()).toBe(0);
    h.plugin.stop();
  });

  it('is 503 when the plugin is not running', async () => {
    const h = harness();
    expect((await h.call('POST /pair/cancel')).status).toBe(503);
  });
});

describe('pairing countdown and cancel before the code exists', () => {
  const startBody = {
    deviceCode: 'dc_AAAA-AAAA_abcdefghijklmnop',
    userCode: 'AAAA-AAAA',
    verificationUrl: 'https://vesseltwin.io/connect',
    interval: 5,
    expiresIn: 600,
  };

  function lazy() {
    const app = fakeApp(tempDir());
    let clock = 1_800_000_000_000;
    let releaseStart: () => void = () => undefined;
    const fetchFn = (url: string): Promise<Response> =>
      url.endsWith('/pairing/start')
        ? new Promise<Response>((resolve) => {
            releaseStart = () => {
              resolve(new Response(JSON.stringify(startBody), { status: 200 }));
            };
          })
        : new Promise<Response>(() => undefined);
    const plugin = createPlugin(app, { fetch: fetchFn, now: () => clock });
    const routes: Record<string, RouteFn> = {};
    plugin.registerWithRouter({
      get: (p, h) => {
        routes[`GET ${p}`] = h;
      },
      post: (p, h) => {
        routes[`POST ${p}`] = h;
      },
    });
    const call = async (route: string) => {
      let status = 200;
      let body: unknown;
      const res: ResponseLike = {
        status: (c) => {
          status = c;
          return res;
        },
        json: (b) => {
          body = b;
        },
      };
      await routes[route]?.({}, res);
      return { status, body: body as Record<string, unknown> };
    };
    return {
      plugin,
      call,
      release: () => {
        releaseStart();
      },
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  it('reports whole seconds left at response time, never negative, only while pending', async () => {
    const p = lazy();
    p.plugin.start({});
    await vi.waitFor(async () => {
      expect((await p.call('POST /pair')).status).toBe(202);
    });
    expect((await p.call('GET /status')).body).toMatchObject({ pairing: null });
    p.release();
    await vi.waitFor(async () => {
      expect((await p.call('GET /status')).body.state).toBe('pairing');
    });
    const read = async () =>
      ((await p.call('GET /status')).body.pairing as Record<string, unknown>).expiresInSeconds;
    expect(await read()).toBe(600);
    p.advance(125_400);
    expect(await read()).toBe(475);
    p.advance(125_600);
    expect(await read()).toBe(349);
    p.advance(10_000_000);
    expect(await read()).toBe(0);
    const body = (await p.call('GET /status')).body.pairing as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      'expiresAt',
      'expiresInSeconds',
      'userCode',
      'verificationUrl',
    ]);
    p.plugin.stop();
  });

  it('cancel in the window before the code arrives stops the run cleanly', async () => {
    const p = lazy();
    p.plugin.start({});
    await vi.waitFor(async () => {
      expect((await p.call('POST /pair')).status).toBe(202);
    });
    expect((await p.call('GET /status')).body.state).toBe('not_paired');
    expect((await p.call('POST /pair/cancel')).status).toBe(200);
    p.release(); // the start answer arrives late and must be ignored
    await realPause(50);
    expect((await p.call('GET /status')).body).toMatchObject({
      state: 'not_paired',
      pairing: null,
    });
    p.plugin.stop();
  });
});

describe('page copy', () => {
  it('points to the Webapps page and never carries the code or a route', () => {
    expect(COPY.notPaired).toBe(
      'Not paired. Open VesselTwin under Webapps in the Signal K admin UI to pair.',
    );
    expect(COPY.pairingInProgress).toBe(
      'Pairing in progress. Open VesselTwin under Webapps, signed in as an administrator, to see the code.',
    );
    expect(COPY.pairingInProgress).not.toMatch(/\/plugins|status/);
  });
});

describe('admin status upload summary', () => {
  it('is null before a summary and carries the server counts once connected; never in the line', async () => {
    const h = harness();
    h.plugin.start({});
    await h.tick();
    expect(((await h.call('GET /status')).body.upload as { summary: unknown }).summary).toBeNull();

    const dir = tempDir();
    await seed(dir);
    const h2 = harness({ dir });
    h2.statusReplies.push(
      () =>
        new Response(
          JSON.stringify({
            ...okStatusBody(),
            summary: { channels: 4, awaitingSetup: 2, held: 1 },
          }),
          { status: 200 },
        ),
    );
    h2.plugin.start({});
    await h2.tick();
    const body = (await h2.call('GET /status')).body;
    expect((body.upload as { summary: unknown }).summary).toEqual({
      channels: 4,
      awaitingSetup: 2,
      held: 1,
    });
    expect(h2.app.statuses.at(-1)).not.toMatch(/\d/);
    h2.plugin.stop();
    h.plugin.stop();
  });
});

describe('admin status upload block', () => {
  it('reports the effective upload settings and neutral warnings', async () => {
    const h = harness();
    h.plugin.start({
      uploadEnabled: true,
      engineHours: {
        enabled: true,
        recordIntervalMinutes: 120,
        instances: { mode: 'selected', ids: ['bad id'] },
      },
      batteries: { enabled: false },
      tanks: { enabled: true, instances: { mode: 'selected', ids: ['fuel.0', 'nope'] } },
      queueMaxReadings: 2_000,
    });
    await h.tick();
    const body = (await h.call('GET /status')).body;
    expect(body.upload).toEqual({
      available: true,
      enabled: true,
      unavailableReason: null,
      queued: 0,
      lastSentAt: null,
      results: null,
      rejectedReasons: null,
      dropped: 0,
      invalid: 0,
      categories: {
        engineHours: {
          enabled: true,
          active: false,
          recordIntervalMinutes: 120,
          instanceMode: 'selected',
        },
        batteries: {
          enabled: false,
          active: false,
          recordIntervalMinutes: 1440,
          instanceMode: 'all',
        },
        tanks: {
          enabled: true,
          active: true,
          recordIntervalMinutes: 1440,
          instanceMode: 'selected',
        },
      },
      warnings: expect.arrayContaining([expect.stringMatching(/not valid/)]) as unknown,
      summary: null,
    });
    const w = (body.upload as { warnings: string[] }).warnings.join(' ');
    expect(w).toMatch(/no valid instances/);
    expect(w).toMatch(/queue cap/);
    expect(w).not.toMatch(/bad id|nope|fuel/);
    h.plugin.stop();
  });

  it('a failed unpair restores the real state: not stuck in checking, and a retry succeeds', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.plugin.start({});
    await h.untilState('connected');
    const clear = vi
      .spyOn(CredentialStore.prototype, 'clear')
      .mockRejectedValueOnce(new Error('EIO: cannot remove'));
    try {
      const failed = await h.call('POST /unpair');
      expect(failed.status).toBe(500);
      expect(failed.body.error).toBe(COPY.unpairFailed);
      await h.untilState('connected'); // the credential is still there: the monitor is back
      expect((await h.call('GET /status')).body).toMatchObject({ paired: true });
      const retry = await h.call('POST /unpair'); // clear() works again
      expect(retry.status).toBe(200);
      expect((await h.call('GET /status')).body).toMatchObject({
        state: 'not_paired',
        paired: false,
      });
      await h.untilFiles([]);
    } finally {
      clear.mockRestore();
      h.plugin.stop();
    }
  });

  it('reports checking, not not_paired, while the stored credential is still loading', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.plugin.start({}); // the credential read is in flight
    const early = (await h.call('GET /status')).body;
    expect(early).toMatchObject({ state: 'checking', paired: false });
    expect(early.message).toBe(COPY.starting);
    await h.untilState('connected');
    h.plugin.stop();
  });

  it('keeps the broadcast status line free of upload settings', async () => {
    const h = harness();
    h.plugin.start({ engineHours: { recordIntervalMinutes: 120 }, queueMaxReadings: 2_000 });
    await h.tick();
    for (const line of h.app.statuses) expect(line).not.toMatch(/interval|queue|instance|120/i);
    h.plugin.stop();
  });

  it('every status line that mentions a connection says whether readings are sent', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir });
    h.statusReplies.push(reply(503, { code: 'integration_feature_unavailable' }));
    h.plugin.start({});
    await h.tick();
    const msgs = [(await h.call('GET /status')).body.message as string, ...h.app.statuses];
    await h.tick(61 * MIN);
    msgs.push((await h.call('GET /status')).body.message as string);
    const connected = msgs.filter((m) => m.startsWith('Paired with'));
    expect(connected.length).toBeGreaterThan(0);
    // Sending is off here, so nothing is queued and the lines never promise to keep readings.
    for (const m of connected) expect(m).not.toContain('kept');
    h.plugin.stop();
  });
});

// ---- upload pipeline: collector, queue, uploader and the monitor under one coordinator ----------

describe('upload pipeline', () => {
  const BAT = 'electrical.batteries.house.voltage';
  const UP = { uploadEnabled: true, batteries: { enabled: true } };
  const on = { uploadAvailable: true, rng: () => 0 } satisfies PluginDeps;
  const delta = (path: string, value: unknown = 12.6) => ({
    context: 'vessels.urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000000',
    updates: [{ timestamp: new Date().toISOString(), values: [{ path, value }] }],
  });
  const segs = (dir: string) => {
    try {
      return readdirSync(join(dir, 'queue')).filter((n) => n.startsWith('seg-'));
    } catch {
      return [];
    }
  };
  const uploadBlock = async (h: ReturnType<typeof harness>) =>
    (await h.call('GET /status')).body.upload as Record<string, unknown>;
  const json =
    (status: number, body: unknown = {}) =>
    () =>
      new Response(JSON.stringify(body), { status });
  /** Seeded credential, plugin started with the upload settings, first delta queued. */
  async function running(
    over: { replies?: ReadingsReply[]; settings?: unknown; sm?: FakeSm } = {},
  ) {
    const dir = tempDir();
    await seed(dir);
    const sm = over.sm ?? fakeSm();
    const h = harness({ dir, deps: on, sm });
    h.readingReplies.push(...(over.replies ?? []));
    h.plugin.start(over.settings ?? UP);
    await h.untilState('connected');
    // A delta delivered before the collector has subscribed is dropped; wait for the subscription.
    if (over.settings === undefined) await h.until(() => sm.subscriptions.length > 0);
    return { h, dir, sm };
  }
  const queueOne = async (h: ReturnType<typeof harness>, sm: FakeSm) => {
    await h.until(() => sm.subscriptions.length > 0);
    sm.deliver(delta(BAT));
    await h.until(async () => (await uploadBlock(h)).queued === 1);
  };
  /** Fires the uploader's first attempt (60 s with rng 0). */
  const firstAttempt = async (h: ReturnType<typeof harness>) => {
    await h.tick(61_000);
    await h.until(() => h.readingCalls.length >= 1);
  };
  const existing = (over: Partial<{ path: string }> = {}) => ({
    clientReadingId: uuidv7(),
    path: BAT,
    value: 12.4,
    recordedAt: new Date().toISOString(),
    ...over,
  });

  it('security-off server: the value replayed synchronously inside subscribe() is queued and uploaded', async () => {
    const dir = tempDir();
    await seed(dir);
    const sm = fakeSm(() => delta(BAT));
    const h = harness({ dir, deps: on, sm });
    h.plugin.start(UP);
    await h.untilState('connected');
    await h.until(async () => (await uploadBlock(h)).queued === 1);
    await firstAttempt(h);
    expect(h.readingCalls[0]?.body.readings).toHaveLength(1);
    await h.until(async () => (await uploadBlock(h)).queued === 0);
    h.plugin.stop();
  });

  // ---- current values read at start (a security-on server does not replay them) ----
  const leaf = (value: unknown, timestamp: unknown = new Date().toISOString()) => ({
    value,
    timestamp,
    $source: 'x.y',
  });
  const treeApp = (h: ReturnType<typeof harness>, tree: Record<string, unknown>) => {
    const asked: string[] = [];
    h.app.getSelfPath = (p: string) => {
      asked.push(p);
      return tree[p];
    };
    return asked;
  };
  const batTree = (v: unknown = 12.6, ts?: unknown) => ({
    electrical: undefined,
    'electrical.batteries': { house: { voltage: leaf(v, ts) } },
  });
  /**
   * Distinct readings seen so far, queued on disk or posted. Counted by clientReadingId: the
   * `queued` stat lags an ack by a real fs round-trip, so adding it to the posted count could
   * count a reading that is in flight twice.
   */
  const total = (h: ReturnType<typeof harness>): Promise<number> => {
    const ids = new Set<unknown>();
    for (const c of h.readingCalls) for (const r of c.body.readings) ids.add(r.clientReadingId);
    for (const name of segs(h.dir)) {
      const text = readFileSync(join(h.dir, 'queue', name), 'utf8');
      for (const line of text.split('\n')) {
        try {
          ids.add((JSON.parse(line) as { clientReadingId?: unknown }).clientReadingId);
        } catch {
          // blank or torn line
        }
      }
    }
    ids.delete(undefined);
    return Promise.resolve(ids.size);
  };

  it('a steady value present only in the self tree is queued once and uploaded', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir, deps: on, sm: fakeSm() });
    treeApp(h, batTree());
    h.plugin.start(UP);
    await h.untilState('connected');
    await h.until(async () => (await uploadBlock(h)).queued === 1);
    await h.tick(10 * MIN);
    expect(await total(h)).toBe(1);
    await firstAttempt(h);
    expect(h.readingCalls[0]?.body.readings).toHaveLength(1);
    expect(h.readingCalls[0]?.body.readings[0]).toMatchObject({ path: BAT, value: 12.6 });
    h.plugin.stop();
  });

  it('a replay and the self tree carrying the same value give exactly one reading', async () => {
    const dir = tempDir();
    await seed(dir);
    const ts = new Date().toISOString();
    const sm = fakeSm(() => ({
      context: 'vessels.self',
      updates: [{ timestamp: ts, values: [{ path: BAT, value: 12.6 }] }],
    }));
    const h = harness({ dir, deps: on, sm });
    treeApp(h, batTree(12.6, ts));
    h.plugin.start(UP);
    await h.untilState('connected');
    await h.until(async () => (await total(h)) >= 1);
    await h.tick(10 * MIN);
    expect(await total(h)).toBe(1);
    h.plugin.stop();
  });

  it('reads only the rule prefixes and queues nothing that is not permitted', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir, deps: on, sm: fakeSm() });
    const asked = treeApp(h, {
      name: 'SECRET BOAT',
      mmsi: '123456789',
      'navigation.position': {
        value: { latitude: 1, longitude: 2 },
        timestamp: new Date().toISOString(),
      },
      design: { length: { value: 10 } },
      propulsion: { main: { temperature: leaf(300) } },
      'electrical.batteries': {
        house: {
          voltage: {
            ...leaf(12.6),
            values: { 'a.b': { value: 99, timestamp: new Date().toISOString() } },
          },
          name: leaf(5),
        },
      },
    });
    h.plugin.start(UP);
    await h.untilState('connected');
    await h.until(async () => (await uploadBlock(h)).queued === 1);
    await h.tick(10 * MIN);
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked)).toEqual(new Set(['electrical.batteries']));
    expect(await total(h)).toBe(1);
    h.plugin.stop();
  });

  it('garbage leaves queue nothing and do not crash', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir, deps: on, sm: fakeSm() });
    treeApp(h, {
      'electrical.batteries': {
        a: { voltage: leaf('12.6') },
        b: { voltage: { value: 12.6 } },
        c: { voltage: leaf(12.6, 'not a date') },
        d: { voltage: leaf(12.6, new Date(Date.now() + 3600_000).toISOString()) },
        e: 'text',
      },
    });
    h.plugin.start(UP);
    await h.untilState('connected');
    await h.tick(10 * MIN);
    expect(await total(h)).toBe(0);
    h.plugin.stop();
    const h2 = harness({ dir, deps: on, sm: fakeSm() });
    h2.app.getSelfPath = () => 'not an object';
    h2.plugin.start(UP);
    await h2.untilState('connected');
    expect(await total(h2)).toBe(0);
    h2.plugin.stop();
    const h3 = harness({ dir, deps: on, sm: fakeSm() });
    h3.app.getSelfPath = () => {
      throw new Error('boom');
    };
    h3.plugin.start(UP);
    await h3.untilState('connected');
    expect(await total(h3)).toBe(0);
    h3.plugin.stop();
  });

  /**
   * stop() is synchronous but its final sampler-state save runs in the background. Wait until that
   * save has really finished, so the test never races it (a late save would overwrite the file the
   * test edits next). Deterministic: awaits the save promise itself, no fixed sleep.
   */
  async function stopAndSettle(h: ReturnType<typeof harness>) {
    const saves: Promise<void>[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const real = ReadingQueue.prototype.saveChannels;
    const spy = vi.spyOn(ReadingQueue.prototype, 'saveChannels').mockImplementation(function (
      this: ReadingQueue,
      state: unknown,
    ) {
      const p = real.call(this, state);
      saves.push(p);
      return p;
    });
    try {
      h.plugin.stop();
      await h.until(() => saves.length > 0); // the final save has been issued
      await Promise.all(saves);
    } finally {
      spy.mockRestore();
    }
  }

  it('uploads the final short-trip engine hours without another delta', async () => {
    const runtime = 'propulsion.port.runTime';
    const { h, sm } = await running({
      settings: {
        uploadEnabled: true,
        uploadIntervalMinutes: 5,
        engineHours: { enabled: true, recordIntervalMinutes: 60 },
      },
    });
    try {
      await h.until(() => sm.subscriptions.length > 0);
      // A prior value qualifies the sampler; the delayed short-trip value below is 120.5 h.
      sm.deliver(delta(runtime, 432000));
      await h.until(async () => (await uploadBlock(h)).queued === 1);
      await firstAttempt(h);
      await h.until(async () => (await uploadBlock(h)).queued === 0);
      await h.tick(30 * MIN);
      const observation = new Date().toISOString();
      sm.deliver(delta(runtime, 433800));
      expect(h.readingCalls.flatMap((call) => call.body.readings)).toHaveLength(1);

      await h.tick(31 * MIN);
      await h.until(
        async () =>
          (await uploadBlock(h)).queued === 1 ||
          h.readingCalls.flatMap((call) => call.body.readings).length === 2,
      );
      await h.tick(6 * MIN);
      await h.until(() => h.readingCalls.flatMap((call) => call.body.readings).length === 2);
      expect(h.readingCalls.flatMap((call) => call.body.readings).at(-1)).toMatchObject({
        path: runtime,
        value: 433800,
        recordedAt: observation,
      });
    } finally {
      await stopAndSettle(h);
    }
  });

  it('a restart with the same steady value queues nothing new; a newer one after the interval does', async () => {
    const dir = tempDir();
    await seed(dir);
    const ts = new Date().toISOString();
    const file = join(dir, 'queue', 'channels.json');
    const h = harness({ dir, deps: on, sm: fakeSm() });
    treeApp(h, batTree(12.6, ts));
    h.plugin.start(UP);
    await h.untilState('connected');
    await h.until(async () => (await uploadBlock(h)).queued === 1);
    await stopAndSettle(h);
    vi.useRealTimers();

    const h2 = harness({ dir, deps: on, sm: fakeSm() });
    expect(readFileSync(file, 'utf8')).toContain(BAT);
    treeApp(h2, batTree(12.6, ts));
    h2.plugin.start(UP);
    await h2.untilState('connected');
    await h2.tick(10 * MIN);
    expect(await total(h2)).toBe(1); // the one from before the restart; no new one
    await stopAndSettle(h2); // its final save must land before the file is edited below
    vi.useRealTimers();

    // Pretend the last kept reading is older than the 24 h default interval: the same tree value is now newer and recorded.
    const st = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { lastKeptMs: number }>;
    (st[BAT] as { lastKeptMs: number }).lastKeptMs -= 25 * 60 * MIN;
    writeFileSync(file, JSON.stringify(st));
    const h3 = harness({ dir, deps: on, sm: fakeSm() });
    treeApp(h3, batTree(13.9));
    h3.plugin.start(UP);
    await h3.untilState('connected');
    await h3.until(async () => (await total(h3)) === 1); // the old one went out already
    h3.plugin.stop();
  });

  it('with the release flag off: no subscription, no readings request, no queue directory', async () => {
    const dir = tempDir();
    await seed(dir);
    const sm = fakeSm();
    const h = harness({ dir, sm, deps: { uploadAvailable: false } });
    h.plugin.start(UP);
    await h.untilState('connected');
    sm.deliver(delta(BAT));
    await h.tick(3 * 60 * MIN);
    expect(sm.subscriptions).toHaveLength(0);
    expect(h.readingCalls).toHaveLength(0);
    expect(h.calls.every((u) => u.endsWith('/v1/integrations/status'))).toBe(true);
    expect(readdirSync(dir)).toEqual(['credential.json']);
    expect(await uploadBlock(h)).toMatchObject({ available: false, enabled: true, queued: 0 });
    expect(h.app.statuses.at(-1)).toBe(`Paired with Sea Hag. ${OFF}`);
    h.plugin.stop();
  });

  it('subscribes to the active categories only, sends one clean batch and reports it to the admin', async () => {
    const { h, sm } = await running();
    expect(sm.subscriptions).toEqual([
      {
        context: 'vessels.self',
        subscribe: [
          { path: 'electrical.batteries.*.voltage', policy: 'instant', minPeriod: 60_000 },
          {
            path: 'electrical.batteries.*.capacity.stateOfCharge',
            policy: 'instant',
            minPeriod: 60_000,
          },
        ],
      },
    ]);
    // Deltas that must never reach the queue: location, identity, free text, other categories.
    for (const [path, value] of [
      ['navigation.position.latitude', 41.1],
      ['navigation.position.longitude', -8.6],
      ['navigation.courseOverGroundTrue', 1.2],
      ['mmsi', 123456789],
      ['name', 7],
      ['communication.callsignVhf', 1],
      ['design.length.overall', 12],
      ['electrical.batteries.house.name', 3],
      ['propulsion.main.runTime', 3600],
      ['tanks.fuel.0.currentLevel', 0.5],
    ] as const) {
      sm.deliver(delta(path, value));
    }
    await queueOne(h, sm);
    await firstAttempt(h);
    await h.until(async () => (await uploadBlock(h)).queued === 0);
    expect(h.readingCalls).toHaveLength(1);
    const body = h.readingCalls[0]?.body.readings ?? [];
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ path: BAT, value: 12.6 });
    expect(Object.keys(body[0] ?? {}).sort()).toEqual([
      'clientReadingId',
      'path',
      'recordedAt',
      'value',
    ]);
    const wire = JSON.stringify(h.readingCalls);
    expect(wire).not.toMatch(
      /navigation|position|latitude|mmsi|callsign|design|name|propulsion|tanks/i,
    );
    const block = await uploadBlock(h);
    expect(block).toMatchObject({
      available: true,
      enabled: true,
      unavailableReason: null,
      queued: 0,
      dropped: 0,
      invalid: 0,
      results: { accepted: 1 },
    });
    expect(typeof block.lastSentAt).toBe('string');
    // The broadcast line carries no numbers, URL or code.
    for (const line of h.app.statuses) {
      expect(line).not.toMatch(/\d|https?:|[A-Z0-9]{4}-[A-Z0-9]{4}/);
    }
    expect(h.app.statuses.at(-1)).toBe('Paired with Sea Hag. Sending readings to VesselTwin.');
    expect(h.calls.every((u) => u.startsWith(ORIGIN))).toBe(true);
    h.plugin.stop();
  });

  it('reports upload unavailable on this server when the subscription manager is missing', async () => {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir, deps: on }); // no subscriptionmanager
    h.plugin.start(UP);
    await h.untilState('connected');
    await h.tick(10 * MIN);
    expect(await uploadBlock(h)).toMatchObject({
      available: false,
      unavailableReason: 'subscriptions_unavailable',
    });
    expect(h.readingCalls).toHaveLength(0);
    expect(readdirSync(dir)).toEqual(['credential.json']);
    expect(h.app.statuses.at(-1)).not.toMatch(/\d/);
    h.plugin.stop();
  });

  it('does not collect when upload is switched off or nothing is selected', async () => {
    for (const settings of [{}, { uploadEnabled: true }]) {
      const dir = tempDir();
      await seed(dir);
      const sm = fakeSm();
      const h = harness({ dir, deps: on, sm });
      h.plugin.start(settings);
      await h.untilState('connected');
      await h.tick(10 * MIN);
      expect(sm.subscriptions).toHaveLength(0);
      expect(h.readingCalls).toHaveLength(0);
      h.plugin.stop();
      vi.useRealTimers();
    }
  });

  describe('error matrix at plugin level', () => {
    it('401 on readings: re-pair state, tombstone, collector and monitor stopped, queue kept, pairing allowed', async () => {
      const { h, dir, sm } = await running({
        replies: [json(401, { code: 'integration_unauthorized' })],
      });
      await queueOne(h, sm);
      await firstAttempt(h);
      await h.untilState('reauth_required');
      await h.until(async () => {
        const f = JSON.parse(await readFile(join(dir, 'credential.json'), 'utf8')) as Record<
          string,
          unknown
        >;
        return f.reauthRequired === true;
      });
      expect(await readFile(join(dir, 'credential.json'), 'utf8')).not.toContain(FAKE_CRED);
      expect(sm.unsubscribed()).toBe(1);
      const probes = h.statusCalls();
      await h.tick(3 * 60 * MIN);
      expect(h.statusCalls()).toBe(probes);
      expect(h.readingCalls).toHaveLength(1);
      expect(segs(dir).length).toBeGreaterThan(0);
      expect((await h.call('GET /status')).body).toMatchObject({
        state: 'reauth_required',
        paired: false,
      });
      expect(h.app.statuses.at(-1)).toMatch(/Pair again/);
      expect((await h.call('POST /pair')).status).toBe(202);
      h.plugin.stop();
    });

    it('a 401 without the platform code stops everything but keeps the credential file', async () => {
      const { h, dir, sm } = await running({ replies: [json(401, { message: 'proxy' })] });
      await queueOne(h, sm);
      await firstAttempt(h);
      await h.untilState('reauth_required');
      await h.tick(MIN);
      expect(JSON.parse(await readFile(join(dir, 'credential.json'), 'utf8'))).toMatchObject({
        credential: FAKE_CRED,
      });
      expect(sm.unsubscribed()).toBe(1);
      h.plugin.stop();
    });

    it('update required is sticky: a connected monitor does not revive uploading', async () => {
      const { h, sm } = await running({
        replies: [json(426, { code: 'integration_contract_unsupported' })],
      });
      await queueOne(h, sm);
      await firstAttempt(h);
      await h.untilState('update_required');
      const probes = h.statusCalls();
      await h.tick(61 * MIN);
      await h.until(() => h.statusCalls() > probes);
      expect((await h.call('GET /status')).body.state).toBe('update_required');
      expect(h.app.statuses.at(-1)).toMatch(/Update the plugin/);
      await h.tick(3 * 60 * MIN);
      expect(h.readingCalls).toHaveLength(1);
      expect(await uploadBlock(h)).toMatchObject({ queued: 1 });
      h.plugin.stop();
    });

    it('paused by the readings route keeps the queue; the monitor reporting connected resumes it', async () => {
      const { h, sm } = await running({
        replies: [json(503, { code: 'integration_feature_unavailable' })],
      });
      await queueOne(h, sm);
      await firstAttempt(h);
      await h.untilState('paused');
      expect(await uploadBlock(h)).toMatchObject({ queued: 1 });
      await h.tick(61 * MIN); // the next monitor probe is healthy and kicks the uploader
      await h.until(() => h.readingCalls.length === 2);
      expect(h.readingCalls[1]?.body.readings[0]?.clientReadingId).toBe(
        h.readingCalls[0]?.body.readings[0]?.clientReadingId,
      );
      await h.untilState('connected');
      await h.until(async () => (await uploadBlock(h)).queued === 0);
      h.plugin.stop();
    });

    it('a paused monitor holds the uploader, a later connected probe releases it', async () => {
      const dir = tempDir();
      await seed(dir);
      const sm = fakeSm();
      const h = harness({ dir, deps: on, sm });
      h.statusReplies.push(reply(503, { code: 'integration_feature_unavailable' }));
      h.plugin.start(UP);
      await h.untilState('paused');
      await queueOne(h, sm);
      await h.tick(30 * MIN);
      expect(h.readingCalls).toHaveLength(0);
      await h.tick(40 * MIN); // hourly probe now answers 200
      await h.untilState('connected');
      await h.until(() => h.readingCalls.length === 1);
      h.plugin.stop();
    });

    it('network failure backs off and the same reading is replayed', async () => {
      const { h, sm } = await running({
        replies: [
          () => {
            throw new Error('ECONNRESET');
          },
        ],
      });
      await queueOne(h, sm);
      await firstAttempt(h);
      await h.tick(60_000);
      await h.until(() => h.readingCalls.length === 2);
      expect(h.readingCalls[1]?.body).toEqual(h.readingCalls[0]?.body);
      await h.until(async () => (await uploadBlock(h)).queued === 0);
      h.plugin.stop();
    });
  });

  it('the status line stops claiming to send after repeated failures and recovers on success', async () => {
    const SENDING = 'Paired with Sea Hag. Sending readings to VesselTwin.';
    const CANT =
      "Paired with Sea Hag. Can't reach VesselTwin right now. The plugin will keep trying. Readings are kept for up to 7 days.";
    const { h, sm } = await running({ replies: [json(502), json(502), json(502)] });
    await queueOne(h, sm);
    await firstAttempt(h);
    await h.until(() => h.app.statuses.at(-1) === SENDING && h.readingCalls.length === 1);
    expect(h.app.statuses).not.toContain(CANT);
    await h.tick(30_000);
    await h.until(() => h.readingCalls.length === 2);
    expect(h.app.statuses.at(-1)).toBe(SENDING); // two failures are not enough
    await h.tick(60_000);
    await h.until(() => h.readingCalls.length === 3);
    await h.until(() => h.app.statuses.at(-1) === CANT);
    expect(CANT).not.toMatch(/\d{2}|503|502/);
    await h.tick(10 * 60_000); // the fourth attempt succeeds
    await h.until(() => h.readingCalls.length === 4);
    await h.until(() => h.app.statuses.at(-1) === SENDING);
    h.plugin.stop();
  });

  describe('lifecycle', () => {
    it('stop() aborts the in-flight POST; the next start replays the same reading', async () => {
      let aborted = false;
      const { h, sm } = await running({
        replies: [
          (init) =>
            new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener('abort', () => {
                aborted = true;
                rej(new DOMException('aborted', 'AbortError'));
              });
            }),
        ],
      });
      await queueOne(h, sm);
      await firstAttempt(h);
      const id = h.readingCalls[0]?.body.readings[0]?.clientReadingId;
      h.plugin.stop();
      expect(aborted).toBe(true);
      h.plugin.start(UP);
      await h.untilState('connected');
      await h.tick(61_000);
      await h.until(() => h.readingCalls.length === 2);
      expect(h.readingCalls[1]?.body.readings[0]?.clientReadingId).toBe(id);
      await h.until(async () => (await uploadBlock(h)).queued === 0);
      expect(sm.subscriptions).toHaveLength(2);
      h.plugin.stop();
    });

    it('a reading whose write is refused because the pipeline stopped is recorded after a restart', async () => {
      const { h, sm } = await running();
      const stamp = new Date().toISOString();
      const BAT2 = 'electrical.batteries.starter.voltage';
      const two = {
        context: 'vessels.urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000000',
        updates: [
          {
            timestamp: stamp,
            values: [
              { path: BAT, value: 12.6 },
              { path: BAT2, value: 12.7 },
            ],
          },
        ],
      };
      sm.deliver(two); // the first write is in flight ...
      h.plugin.stop(); // ... when the pipeline stops: the second is refused and must be taken back
      await h.tick(MIN);
      const sm2 = fakeSm();
      h.app.subscriptionmanager = sm2.manager;
      h.plugin.start(UP);
      await h.untilState('connected');
      await h.until(() => sm2.subscriptions.length > 0);
      sm2.deliver(two); // the same values again: only the one that never reached the queue counts
      await h.until(async () => (await uploadBlock(h)).queued === 2);
      const logged = (h.app.debug as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
      expect(logged.some((l) => l.includes('reading not recorded'))).toBe(false); // a stop is no error
      h.plugin.stop();
    });

    it('a failure while starting the sampler or collector is logged and leaves the plugin running', async () => {
      const dir = tempDir();
      await seed(dir);
      const sm = fakeSm();
      const h = harness({ dir, deps: on, sm });
      // Object.entries() on this throws inside createSampler, after the pipeline exists.
      const boom = new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('boom');
          },
        },
      );
      const load = vi.spyOn(ReadingQueue.prototype, 'loadChannels').mockResolvedValue(boom);
      try {
        h.plugin.start(UP);
        await h.untilState('connected');
        await h.until(() =>
          (h.app.debug as ReturnType<typeof vi.fn>).mock.calls.some((c) =>
            String(c[0]).includes('starting the collector failed'),
          ),
        );
        expect(sm.subscriptions).toHaveLength(0);
        expect((await h.call('GET /status')).body).toMatchObject({ state: 'connected' });
      } finally {
        load.mockRestore();
        h.plugin.stop();
      }
    });

    it('a late delta after stop() is not queued', async () => {
      const { h, dir, sm } = await running();
      h.plugin.stop();
      sm.deliver(delta(BAT));
      await h.tick(MIN);
      expect(segs(dir)).toHaveLength(0);
    });

    it('a restart with a pending queue resumes and replays the same clientReadingIds', async () => {
      const dir = tempDir();
      await seed(dir);
      const sm = fakeSm();
      const h = harness({ dir, deps: on, sm });
      h.readingReplies.push(json(502));
      h.plugin.start(UP);
      await h.untilState('connected');
      await queueOne(h, sm);
      await firstAttempt(h);
      const first = h.readingCalls[0]?.body.readings.map((r) => r.clientReadingId);
      h.plugin.stop();
      vi.useRealTimers();

      const h2 = harness({ dir, deps: on, sm: fakeSm() });
      h2.plugin.start(UP);
      await h2.untilState('connected');
      await firstAttempt(h2);
      expect(h2.readingCalls[0]?.body.readings.map((r) => r.clientReadingId)).toEqual(first);
      h2.plugin.stop();
    });

    it('never sends to an origin other than the one the credential was issued for', async () => {
      const dir = tempDir();
      await seed(dir, { apiOrigin: 'https://elsewhere.example' });
      const sm = fakeSm();
      const h = harness({ dir, deps: on, sm });
      h.plugin.start(UP);
      await h.untilState('reauth_required');
      await h.tick(3 * 60 * MIN);
      expect(h.calls).toHaveLength(0);
      expect(sm.subscriptions).toHaveLength(0);
      h.plugin.stop();
      vi.useRealTimers();

      const dir2 = tempDir();
      await seed(dir2, { apiOrigin: 'http://localhost:3999' });
      const sm2 = fakeSm();
      const h2 = harness({ dir: dir2, deps: on, sm: sm2 });
      h2.plugin.start({ ...UP, apiBaseUrl: 'http://localhost:3999' });
      await h2.untilState('connected');
      await queueOne(h2, sm2);
      await firstAttempt(h2);
      expect(h2.calls.length).toBeGreaterThan(1);
      expect(h2.calls.every((u) => u.startsWith('http://localhost:3999/'))).toBe(true);
      h2.plugin.stop();
    });
  });

  describe('queue clearing', () => {
    it('on start while upload is off (and only when the release flag is on)', async () => {
      for (const [available, remaining] of [
        [true, 0],
        [false, 1],
      ] as const) {
        const dir = tempDir();
        await seed(dir);
        const q = new ReadingQueue({ dir: join(dir, 'queue') });
        await q.append(existing());
        await q.close();
        const h = harness({
          dir,
          deps: { uploadAvailable: available, rng: () => 0 },
          sm: fakeSm(),
        });
        h.plugin.start({});
        await h.untilState('connected');
        await h.until(() => segs(dir).length === remaining);
        await h.tick(MIN);
        expect(segs(dir)).toHaveLength(remaining);
        h.plugin.stop();
        vi.useRealTimers();
      }
    });

    it('on unpair', async () => {
      const { h, dir, sm } = await running();
      await queueOne(h, sm);
      expect(segs(dir).length).toBeGreaterThan(0);
      expect((await h.call('POST /unpair')).status).toBe(200);
      expect(segs(dir)).toHaveLength(0);
      sm.deliver(delta(BAT)); // collector is gone
      await h.tick(MIN);
      expect(segs(dir)).toHaveLength(0);
      expect(sm.unsubscribed()).toBe(1);
      h.plugin.stop();
    });

    it('a new pairing clears the old queue before it stores the new credential', async () => {
      const dir = tempDir();
      const q = new ReadingQueue({ dir: join(dir, 'queue') });
      await q.append(existing());
      await q.close();
      const h = harness({ dir, deps: on, sm: fakeSm() });
      h.plugin.start(UP);
      await h.tick();
      // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound via .call(this)
      const realWrite = CredentialStore.prototype.write;
      let queueAtWrite = -1;
      const spy = vi.spyOn(CredentialStore.prototype, 'write').mockImplementation(function (
        this: CredentialStore,
        c,
      ) {
        queueAtWrite = segs(dir).length;
        return realWrite.call(this, c);
      });
      try {
        await h.call('POST /pair');
        await h.tick(5_000);
        await h.resolveHeld(h.ok());
        await h.untilState('connected');
        expect(queueAtWrite).toBe(0);
      } finally {
        spy.mockRestore();
      }
      h.plugin.stop();
    });

    it('a start() racing the post-pairing clear waits for it: no second writer, no stored credential', async () => {
      const dir = tempDir();
      const q = new ReadingQueue({ dir: join(dir, 'queue') });
      await q.append(existing());
      await q.close();
      const h = harness({ dir, deps: on, sm: fakeSm() });
      h.plugin.start(UP);
      await h.tick();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound via .call(this)
      const realClear = ReadingQueue.prototype.clear;
      const clearSpy = vi.spyOn(ReadingQueue.prototype, 'clear').mockImplementation(async function (
        this: ReadingQueue,
      ) {
        await gate;
        return realClear.call(this);
      });
      // eslint-disable-next-line @typescript-eslint/unbound-method -- counting only
      const realRead = CredentialStore.prototype.read;
      let reads = 0;
      const readSpy = vi.spyOn(CredentialStore.prototype, 'read').mockImplementation(function (
        this: CredentialStore,
      ) {
        reads += 1;
        return realRead.call(this);
      });
      try {
        await h.call('POST /pair');
        await h.tick(5_000);
        await h.resolveHeld(h.ok());
        await h.until(() => clearSpy.mock.calls.length === 1); // the clear is held open
        const before = reads;
        h.plugin.start(UP); // a restart while the clear is in flight
        await h.tick(200);
        expect(reads).toBe(before); // the new lifecycle has not loaded anything yet
        release();
        await h.until(() => reads > before);
        await h.until(() => segs(dir).length === 0);
        expect(h.files()).not.toContain('credential.json'); // the cancelled pairing stored nothing
        expect(clearSpy).toHaveBeenCalledTimes(1);
      } finally {
        release();
        clearSpy.mockRestore();
        readSpy.mockRestore();
      }
      h.plugin.stop();
    });

    it('on a successful new pairing, before the new credential uploads anything', async () => {
      const dir = tempDir();
      const q = new ReadingQueue({ dir: join(dir, 'queue') });
      await q.append(existing());
      await q.append(existing());
      await q.close();
      const sm = fakeSm();
      const h = harness({ dir, deps: on, sm });
      h.plugin.start(UP);
      await h.tick();
      expect((await h.call('POST /pair')).status).toBe(202);
      await h.tick();
      await h.tick(5_000);
      await h.resolveHeld(h.ok());
      await h.untilState('connected');
      expect(segs(dir)).toHaveLength(0);
      await h.until(() => sm.subscriptions.length === 1);
      await h.tick(61_000);
      expect(h.readingCalls).toHaveLength(0);
      h.plugin.stop();
    });
  });
});

// ---- broadcast status line copy while sending is on or off -----------------------------------------

describe('status line copy for sending readings', () => {
  const UP = { uploadEnabled: true, batteries: { enabled: true } };
  const withSummary = (awaitingSetup: number) => () =>
    new Response(
      JSON.stringify({ ...okStatusBody(), summary: { channels: 3, awaitingSetup, held: 0 } }),
      { status: 200 },
    );

  async function started(settings: unknown, replies: (() => Response)[] = [], sm?: FakeSm) {
    const dir = tempDir();
    await seed(dir);
    const h = harness({ dir, ...(sm ? { sm } : {}) });
    h.statusReplies.push(...replies);
    h.plugin.start(settings);
    await h.until(() => h.app.statuses.length > 0 && h.statusCalls() > 0);
    await h.tick();
    return h;
  }

  it('says sending is on, without numbers, a URL or a code', async () => {
    const h = await started(UP, [], fakeSm());
    expect(h.app.statuses.at(-1)).toBe(`Paired with Sea Hag. ${WAITING}`);
    h.plugin.stop();
  });

  it('adds the setup prompt only when channels are waiting, and never the count', async () => {
    const h = await started(UP, [withSummary(2)], fakeSm());
    expect(h.app.statuses.at(-1)).toBe(
      `Paired with Sea Hag. ${WAITING} Some sensors need setup in VesselTwin.`,
    );
    expect(h.app.statuses.at(-1)).not.toMatch(/\d/);
    const body = (await h.call('GET /status')).body.upload as { summary: unknown };
    expect(body.summary).toEqual({ channels: 3, awaitingSetup: 2, held: 0 });
    h.plugin.stop();
    const h2 = await started(UP, [withSummary(0)], fakeSm());
    expect(h2.app.statuses.at(-1)).toBe(`Paired with Sea Hag. ${WAITING}`);
    h2.plugin.stop();
  });

  it('says sending is off in the plugin settings when it is not switched on', async () => {
    for (const settings of [{}, { uploadEnabled: true }, { batteries: { enabled: true } }]) {
      const h = await started(settings, [withSummary(2)]);
      expect(h.app.statuses.at(-1)).toBe(`Paired with Sea Hag. ${OFF}`);
      h.plugin.stop();
      vi.useRealTimers();
    }
  });

  it('old send* settings alone send nothing and the page is told to turn sending on again', async () => {
    const h = await started({ sendBatteries: true, sendEngineHours: true, sendTanks: true });
    expect(h.app.statuses.at(-1)).toBe(`Paired with Sea Hag. ${OFF}`);
    const up = (await h.call('GET /status')).body.upload as {
      enabled: boolean;
      warnings: string[];
    };
    expect(up.enabled).toBe(false);
    expect(up.warnings).toContain('legacy_send_settings');
    expect(h.readingCalls).toHaveLength(0);
    h.plugin.stop();
  });

  it('says readings are kept for up to 7 days while paused or offline with sending on', async () => {
    const paused = await started(
      UP,
      [reply(503, { code: 'integration_feature_unavailable' })],
      fakeSm(),
    );
    expect(paused.app.statuses.at(-1)).toBe(
      'Paired with Sea Hag. VesselTwin integrations are not available for your account right now. The plugin will keep checking. Readings are kept for up to 7 days.',
    );
    paused.plugin.stop();
    vi.useRealTimers();
    const plan = await started(UP, [reply(403, { code: 'integration_paused_plan' })], fakeSm());
    expect(plan.app.statuses.at(-1)).toBe(
      'Paired with Sea Hag. The connection is paused for your VesselTwin plan. The plugin will keep checking. Readings are kept for up to 7 days.',
    );
    plan.plugin.stop();
    vi.useRealTimers();
    const offline = await started(UP, [reply(500)], fakeSm());
    expect(offline.app.statuses.at(-1)).toBe(
      "Paired with Sea Hag. Can't reach VesselTwin right now. The plugin will keep trying. Readings are kept for up to 7 days.",
    );
    offline.plugin.stop();
  });

  it('does not promise to keep readings when sending is off', async () => {
    const h = await started({}, [reply(500)]);
    expect(h.app.statuses.at(-1)).toBe(
      "Paired with Sea Hag. Can't reach VesselTwin right now. The plugin will keep trying.",
    );
    h.plugin.stop();
  });

  it('says so when this Signal K server cannot provide readings', async () => {
    const h = await started(UP); // no subscription manager
    expect(h.app.statuses.at(-1)).toBe(
      "Paired with Sea Hag. This Signal K server can't provide readings to the plugin.",
    );
    h.plugin.stop();
  });

  it('keeps the neutral update and re-pair copy', async () => {
    const upd = await started(
      UP,
      [reply(426, { code: 'integration_contract_unsupported' })],
      fakeSm(),
    );
    expect(upd.app.statuses.at(-1)).toBe(
      'ERR Paired with Sea Hag. This plugin version is not supported by VesselTwin. Update the plugin.',
    );
    upd.plugin.stop();
    vi.useRealTimers();
    const re = await started(UP, [reply(401, { code: 'integration_unauthorized' })], fakeSm());
    expect(re.app.statuses.at(-1)).toBe(
      'ERR Pairing with VesselTwin is no longer valid. Pair again.',
    );
    re.plugin.stop();
  });

  it('never hands the server the same line twice in a row', async () => {
    const dir = tempDir();
    await seed(dir);
    const sm = fakeSm();
    const h = harness({ dir, sm, deps: { rng: () => 0 } });
    h.plugin.start(UP);
    await h.untilState('connected');
    await h.until(() => sm.subscriptions.length > 0); // a delta before the subscription is dropped
    sm.deliver({
      context: 'vessels.self',
      updates: [
        {
          timestamp: new Date().toISOString(),
          values: [{ path: 'electrical.batteries.house.voltage', value: 12.6 }],
        },
      ],
    });
    await h.tick(61_000);
    await h.until(() => h.readingCalls.length >= 1);
    await h.tick(3 * 60 * MIN);
    const lines = h.app.statuses;
    expect(lines.length).toBeGreaterThan(0);
    lines.forEach((l, i) => {
      if (i > 0) expect(l).not.toBe(lines[i - 1]);
    });
    h.plugin.stop();
  });
});

describe('review fixes', () => {
  const BAT = 'electrical.batteries.house.voltage';
  const UP = { uploadEnabled: true, batteries: { enabled: true } };
  const on = { uploadAvailable: true, rng: () => 0 };
  const delta = () => ({
    context: 'vessels.self',
    updates: [{ timestamp: new Date().toISOString(), values: [{ path: BAT, value: 12.6 }] }],
  });
  const seg = (dir: string) => readdirSync(join(dir, 'queue')).some((n) => n.startsWith('seg-'));
  const seedReading = async (dir: string) => {
    const q = new ReadingQueue({ dir: join(dir, 'queue') });
    await q.append({
      clientReadingId: uuidv7(),
      path: BAT,
      value: 12.4,
      recordedAt: new Date().toISOString(),
    });
    await q.close();
  };

  it('a state save armed by an append in flight at stop() cannot recreate channels.json after the clear', async () => {
    const dir = tempDir();
    await seed(dir);
    const sm = fakeSm();
    const h = harness({ dir, deps: on, sm });
    h.plugin.start(UP);
    await h.untilState('connected');
    const realAppend = fsp.appendFile.bind(fsp);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered = false;
    const spy = vi.spyOn(fsp, 'appendFile').mockImplementation(async (...a: unknown[]) => {
      entered = true;
      await gate;
      return (realAppend as (...x: unknown[]) => Promise<void>)(...a);
    });
    await h.until(() => sm.subscriptions.length > 0); // a delta before the subscription is dropped
    sm.deliver(delta());
    await h.until(() => entered);
    h.plugin.stop();
    await h.tick(0);
    release();
    await h.tick(0);
    spy.mockRestore();
    h.plugin.start({ uploadEnabled: false });
    await h.until(
      async () => (await h.call('GET /status')).body.message === `Paired with Sea Hag. ${OFF}`,
    );
    await h.until(() => !seg(dir));
    await h.tick(3_000);
    await h.tick(100);
    expect(existsSync(join(dir, 'queue', 'channels.json'))).toBe(false);
    h.plugin.stop();
  });

  it('master switch on with every category off clears waiting readings', async () => {
    const dir = tempDir();
    await seed(dir);
    await seedReading(dir);
    expect(seg(dir)).toBe(true);
    const h = harness({ dir, deps: on, sm: fakeSm() });
    h.plugin.start({ uploadEnabled: true });
    await h.untilState('connected');
    await h.until(() => !seg(dir));
    h.plugin.stop();
  });

  it('a 401 while sampler state is loading never starts the collector', async () => {
    const dir = tempDir();
    await seed(dir);
    await seedReading(dir);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const real = ReadingQueue.prototype.loadChannels;
    const spy = vi.spyOn(ReadingQueue.prototype, 'loadChannels').mockImplementation(async function (
      this: ReadingQueue,
    ) {
      await gate;
      return real.call(this);
    });
    const sm = fakeSm();
    const h = harness({ dir, deps: on, sm });
    h.readingReplies.push(
      () => new Response(JSON.stringify({ code: 'integration_unauthorized' }), { status: 401 }),
    );
    h.plugin.start(UP);
    await h.untilState('connected');
    await h.tick(61_000);
    await h.untilState('reauth_required');
    release();
    await h.tick(100);
    spy.mockRestore();
    expect(sm.subscriptions).toHaveLength(0);
    h.plugin.stop();
  });

  it('says it is waiting until a reading is recorded, then the normal line', async () => {
    const dir = tempDir();
    await seed(dir);
    const sm = fakeSm();
    const h = harness({ dir, deps: on, sm });
    h.plugin.start(UP);
    await h.untilState('connected');
    expect(h.app.statuses.at(-1)).toBe(`Paired with Sea Hag. ${WAITING}`);
    expect(h.app.statuses.at(-1)).not.toMatch(/\d/);
    await h.until(() => sm.subscriptions.length > 0); // a delta before the subscription is dropped
    sm.deliver(delta());
    await h.until(
      () => h.app.statuses.at(-1) === 'Paired with Sea Hag. Sending readings to VesselTwin.',
    );
    h.plugin.stop();
  });
});

describe('lifecycle consistency fixes', () => {
  const UP = { uploadEnabled: true, batteries: { enabled: true } };
  const on = { uploadAvailable: true, rng: () => 0 };

  it('re-pair from reauth_required with a failed credential write stays consistent and can be retried', async () => {
    const dir = tempDir();
    await seed(dir, { reauthRequired: true, credential: undefined, credentialId: undefined });
    const h = harness({ dir });
    h.plugin.start({});
    await h.untilState('reauth_required');
    const write = vi
      .spyOn(CredentialStore.prototype, 'write')
      .mockRejectedValueOnce(new Error('ENOSPC: no space'));
    expect((await h.call('POST /pair')).status).toBe(202);
    await h.tick(5_000);
    await h.resolveHeld(h.ok());
    await h.untilState('pairing_failed');
    const st = (await h.call('GET /status')).body;
    expect(st).toMatchObject({ state: 'pairing_failed', paired: false });
    // Pairing is accepted again (not 409 "Already paired").
    expect((await h.call('POST /pair')).status).toBe(202);
    write.mockRestore();
    h.plugin.stop();
  });

  it('unpair clears the unreadable-credential flag', async () => {
    const dir = tempDir();
    await seed(dir);
    vi.spyOn(CredentialStore.prototype, 'read').mockRejectedValueOnce(new Error('EIO'));
    const h = harness({ dir });
    h.plugin.start({});
    await h.untilState('config_error');
    expect((await h.call('POST /unpair')).status).toBe(200);
    expect((await h.call('GET /status')).body).toMatchObject({ state: 'not_paired' });
    expect((await h.call('POST /pair')).status).toBe(202);
    h.plugin.stop();
  });

  it('a queue clear from start() is awaited by the next start before its pipeline opens the queue', async () => {
    const dir = tempDir();
    await seed(dir);
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(dir, 'queue'), { recursive: true });
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(ReadingQueue.prototype, 'clear').mockImplementation(async () => {
      events.push('clear-start');
      await gate;
      events.push('clear-end');
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const realLoad = ReadingQueue.prototype.loadChannels;
    vi.spyOn(ReadingQueue.prototype, 'loadChannels').mockImplementation(function (
      this: ReadingQueue,
    ) {
      events.push('open');
      return realLoad.call(this);
    });
    const h = harness({ dir, deps: on, sm: fakeSm() });
    h.plugin.start({}); // upload off: clears the queue
    await h.until(() => events.includes('clear-start'));
    h.plugin.start(UP); // upload on: must wait for the clear
    await h.tick(100);
    expect(events).toEqual(['clear-start']);
    release();
    await h.until(() => events.includes('open'));
    expect(events.indexOf('clear-end')).toBeLessThan(events.indexOf('open'));
    h.plugin.stop();
  });
});
