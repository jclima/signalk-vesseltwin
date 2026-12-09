import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_PERMISSION_COPY,
  EXPIRED_COPY,
  GENERIC_STATUS_COPY,
  KNOWN_STATES,
  LEGACY_COPY,
  LEGACY_SEND_WARNING,
  SENDING_OFF_COPY,
  SENDING_ON_COPY,
  SUBSCRIPTIONS_COPY,
  SUBSCRIPTIONS_UNAVAILABLE,
  SENSOR_SETUP_COPY,
  SENSOR_SETUP_URL,
  actionsFor,
  cleanText,
  describeProblem,
  describeStatus,
  formatCountdown,
  parseStatus,
  remainingSeconds,
  safeVerificationUrl,
  formatLastSent,
  uploadLines,
  UNREACHABLE_COPY,
} from '../web/view.js';

const BIDI = '‮';
const ZWSP = '​';

describe('safeVerificationUrl', () => {
  it('accepts https and loopback http', () => {
    expect(safeVerificationUrl('https://app.vesseltwin.io/connect?c=1')).toBe(
      'https://app.vesseltwin.io/connect?c=1',
    );
    for (const host of ['localhost:3000', '127.0.0.1:8080', '[::1]:3000']) {
      expect(safeVerificationUrl(`http://${host}/x`), host).not.toBeNull();
    }
  });
  it('rejects everything else', () => {
    const bad: unknown[] = [
      'http://example.com/x',
      'javascript:alert(1)',
      'data:text/html,hi',
      'ftp://example.com',
      'https://user:pw@example.com/',
      'https://exa mple.com/',
      `https://example.com/${BIDI}x`,
      `https://example.com/${ZWSP}x`,
      'https://example.com/\nx',
      `https://example.com/${'a'.repeat(300)}`,
      '',
      '/relative',
      42,
      null,
      undefined,
      {},
    ];
    for (const v of bad) expect(safeVerificationUrl(v), String(v)).toBeNull();
  });
});

describe('parseStatus', () => {
  const pairingBody = {
    state: 'pairing',
    paired: false,
    vesselLabel: null,
    apiOrigin: 'https://api.vesseltwin.io',
    pairing: {
      userCode: 'ABCD-EFGH',
      verificationUrl: 'https://app.vesseltwin.io/connect',
      expiresAt: '2030-01-01T00:00:00.000Z',
      expiresInSeconds: 600,
    },
    updateRecommended: false,
    clockSkewWarning: false,
    lastCheckedAt: null,
    message: 'Pairing in progress.',
  };

  it('reads the fields the page uses', () => {
    const m = parseStatus(pairingBody);
    expect(m).toMatchObject({
      state: 'pairing',
      paired: false,
      apiHint: null,
      userCode: 'ABCD-EFGH',
      verificationUrl: 'https://app.vesseltwin.io/connect',
      expiresInSeconds: 600,
      message: 'Pairing in progress.',
    });
  });
  it('shows the API origin only when it is not the default', () => {
    expect(parseStatus({ ...pairingBody, apiOrigin: 'http://localhost:3001' }).apiHint).toBe(
      'http://localhost:3001',
    );
    expect(parseStatus({ ...pairingBody, apiOrigin: null }).apiHint).toBeNull();
  });
  it('never throws on junk and maps unknown states to unknown', () => {
    for (const j of [null, undefined, 1, 'x', [], {}, { state: 'nope' }, { state: 5 }]) {
      const m = parseStatus(j);
      expect(m.state).toBe('unknown');
      expect(actionsFor(m)).toEqual([]);
      expect(describeStatus(m, null).message).toBe(GENERIC_STATUS_COPY);
    }
    expect(() => parseStatus({ state: 'pairing', pairing: 'x' })).not.toThrow();
  });
  it('drops a bad user code, an unsafe link and bad countdown values', () => {
    const m = parseStatus({
      ...pairingBody,
      pairing: { userCode: '<b>x</b>', verificationUrl: 'javascript:1', expiresInSeconds: 'soon' },
    });
    expect(m.userCode).toBeNull();
    expect(m.verificationUrl).toBeNull();
    expect(m.expiresInSeconds).toBeNull();
    expect(
      parseStatus({ ...pairingBody, pairing: { expiresInSeconds: -5 } }).expiresInSeconds,
    ).toBe(0);
  });
  it('cleans label and message text', () => {
    const m = parseStatus({
      state: 'connected',
      vesselLabel: `Boat${BIDI}\n${ZWSP}X`,
      message: `a${BIDI}b`,
    });
    expect(m.vesselLabel).toBe('Boat X');
    expect(m.message).toBe('a b');
    expect(cleanText('x'.repeat(1000)).length).toBe(400);
  });
  it('ignores pairing.expiresAt and lastCheckedAt', () => {
    const m = parseStatus({
      ...pairingBody,
      pairing: { ...pairingBody.pairing, expiresInSeconds: undefined },
    });
    expect(m.expiresInSeconds).toBeNull();
  });
});

describe('countdown', () => {
  it('counts down from the server value and never goes negative or NaN', () => {
    expect(remainingSeconds(600, 0)).toBe(600);
    expect(remainingSeconds(600, 1500)).toBe(599);
    expect(remainingSeconds(10, 10_000)).toBe(0);
    expect(remainingSeconds(10, 99_999)).toBe(0);
    expect(remainingSeconds(null, 5)).toBeNull();
    expect(remainingSeconds(Number.NaN, 5)).toBeNull();
    expect(remainingSeconds(60, Number.NaN)).toBe(60);
    expect(remainingSeconds(60, -1000)).toBe(60);
    expect(remainingSeconds(60, Number.POSITIVE_INFINITY)).toBe(60);
  });
  it('is monotonic and in range over many inputs (property style)', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 500; i++) {
      const start = Math.floor(rnd() * 5000) - 100;
      const a = rnd() * 8_000_000;
      const b = a + rnd() * 1_000_000;
      const ra = remainingSeconds(start, a) ?? 0;
      const rb = remainingSeconds(start, b) ?? 0;
      expect(Number.isInteger(ra)).toBe(true);
      expect(ra).toBeGreaterThanOrEqual(0);
      expect(rb).toBeLessThanOrEqual(ra);
      const text = formatCountdown(ra);
      expect(text).toMatch(/^\d+:\d\d(:\d\d)?$/);
    }
  });
  it('formats', () => {
    expect(formatCountdown(0)).toBe('0:00');
    expect(formatCountdown(65)).toBe('1:05');
    expect(formatCountdown(3600)).toBe('1:00:00');
    expect(formatCountdown(-4)).toBe('0:00');
    expect(formatCountdown(Number.NaN)).toBe('0:00');
  });
});

describe('describeStatus and actions', () => {
  const base = { paired: false, message: 'Hello.' };
  const model = (state: string, extra: Record<string, unknown> = {}) =>
    parseStatus({ ...base, state, ...extra });
  const ids = (state: string, extra: Record<string, unknown> = {}) =>
    actionsFor(model(state, extra)).map((a) => a.label);

  it('matches the action matrix', () => {
    expect(ids('not_paired')).toEqual(['Pair']);
    expect(ids('pairing')).toEqual(['Cancel']);
    expect(ids('checking', { paired: false })).toEqual([]);
    expect(ids('checking', { paired: true })).toEqual(['Unpair']);
    expect(ids('pairing_failed')).toEqual(['Try again']);
    for (const s of ['connected', 'paused', 'offline']) expect(ids(s)).toEqual(['Unpair']);
    expect(ids('update_required')).toEqual(['Unpair']);
    expect(ids('reauth_required')).toEqual(['Pair again', 'Unpair']);
    expect(ids('config_error')).toEqual([]);
  });
  it('covers every known state', () => {
    for (const s of KNOWN_STATES) expect(describeStatus(model(s), null).title).not.toBe('');
  });
  it('shows code, link and countdown while pairing', () => {
    const m = model('pairing', {
      pairing: {
        userCode: 'ABCD-EFGH',
        verificationUrl: 'https://app.vesseltwin.io/c',
        expiresInSeconds: 90,
      },
    });
    const s = describeStatus(m, 90);
    expect(s.code).toBe('ABCD-EFGH');
    expect(s.link).toEqual({
      href: 'https://app.vesseltwin.io/c',
      label: 'Open VesselTwin to approve',
      external: true,
    });
    expect(s.countdown).toBe('1:30');
    expect(describeStatus(m, 0).countdown).toBe(EXPIRED_COPY);
    expect(describeStatus(m, null).countdown).toBeNull();
  });
  it('never shows a code or link outside the pairing state', () => {
    const s = describeStatus(
      model('connected', { pairing: { userCode: 'ABCD-EFGH', verificationUrl: 'https://x.io/' } }),
      null,
    );
    expect(s.code).toBeNull();
    expect(s.link).toBeNull();
  });
  it('never displays the failure reason', () => {
    const m = model('pairing_failed', { pairing: { reason: 'denied' }, message: 'Declined.' });
    expect(m.failureReason).toBe('denied');
    expect(JSON.stringify(describeStatus(m, null))).not.toContain('denied');
  });
  it('links to the plugin settings on config_error and adds the Appstore hint', () => {
    expect(describeStatus(model('config_error'), null).link?.href).toBe(
      '/admin/#/serverConfiguration/plugins/signalk-vesseltwin',
    );
    expect(describeStatus(model('update_required'), null).hint).toContain('Appstore');
  });
  it('shows the credential permission warning only when the status carries the code', () => {
    const w = describeStatus(model('connected', { warnings: ['credential_permissions'] }), null);
    expect(w.warning).toBe(CREDENTIAL_PERMISSION_COPY);
    expect(w.warning).not.toMatch(/credential_permissions|\/|vti_/);
    expect(describeStatus(model('connected'), null).warning).toBeNull();
    expect(describeStatus(model('connected', { warnings: ['other'] }), null).warning).toBeNull();
    expect(
      describeStatus(model('connected', { warnings: 'credential_permissions' }), null).warning,
    ).toBeNull();
  });
  it('shows the server message as it is, with no permanent upload notice', () => {
    const m = model('connected', {
      message: 'Paired with Sea Hag. Sending readings to VesselTwin.',
    });
    expect(describeStatus(m, null).message).toBe(
      'Paired with Sea Hag. Sending readings to VesselTwin.',
    );
  });
});

describe('describeProblem', () => {
  it('maps transport outcomes', () => {
    const p401 = describeProblem(401, null);
    expect(p401.kind).toBe('signin');
    expect(p401.link?.href).toBe('/admin/#/login');
    expect(p401.message).toContain('administrator');
    expect(describeProblem(403, null).message).toBe(
      'Open this page from the Signal K admin UI in this browser tab. Requests from other sites are refused.',
    );
    expect(
      describeProblem(503, {
        error: "The VesselTwin plugin isn't running. Enable it under Server > Plugin Config.",
      }).message,
    ).toBe("The VesselTwin plugin isn't running. Enable it under Server > Plugin Config.");
    for (const body of [
      null,
      {},
      { error: 5 },
      { error: 'x'.repeat(500) },
      { error: `a${BIDI}b` },
      { error: '' },
    ]) {
      expect(describeProblem(503, body).message).toBe('The plugin is not available right now.');
    }
    for (const s of [404, 500, null]) {
      expect(describeProblem(s, null)).toMatchObject({
        kind: 'unreachable',
        message: UNREACHABLE_COPY,
      });
    }
  });
});

describe('upload lines', () => {
  const mk = (upload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    parseStatus({ state: 'connected', paired: true, message: 'x', upload, ...extra });
  const sendingOn = {
    enabled: true,
    categories: { batteries: { active: true } },
    queued: 0,
    lastSentAt: null,
  };

  it('says sending is off, and nothing else, for default settings', () => {
    expect(uploadLines(mk({ enabled: false, categories: {} }))).toEqual([SENDING_OFF_COPY]);
  });
  it('treats a switch with no active category as off', () => {
    const m = mk({ enabled: true, categories: { batteries: { active: false } } });
    expect(uploadLines(m)).toEqual([SENDING_OFF_COPY]);
  });
  it('shows on, queue and never-sent when sending is on', () => {
    expect(uploadLines(mk({ ...sendingOn, queued: 3 }))).toEqual([
      SENDING_ON_COPY,
      '3 readings are waiting to be sent.',
      'No server acceptance has been reported yet.',
    ]);
    expect(uploadLines(mk({ ...sendingOn, queued: 1 }))[1]).toBe(
      '1 reading is waiting to be sent.',
    );
  });
  it('shows how long ago the last batch went out', () => {
    const m = mk({
      ...sendingOn,
      lastSentAt: '2026-01-01T11:55:00.000Z',
      results: { accepted: 1 },
    });
    expect(uploadLines(m).at(-1)).toBe('VesselTwin accepted 1 reading.');
  });
  it('says channels need setup, singular and plural, only above zero', () => {
    const setup = (n: number) => uploadLines(mk({ ...sendingOn, summary: { awaitingSetup: n } }));
    expect(setup(2)).toContain('2 channels need setup in the VesselTwin app.');
    expect(setup(1)).toContain('1 channel needs setup in the VesselTwin app.');
    expect(setup(0).join(' ')).not.toMatch(/setup/);
  });
  it('does not infer mapping confirmation from zero awaitingSetup', () => {
    const m = mk({ ...sendingOn, summary: { channels: 2, awaitingSetup: 0, held: 0 } });
    expect(uploadLines(m).join(' ')).not.toMatch(/confirm|mapped|accepted/);
  });
  it('shows accepted and held results, and an explicit setup link when needed', () => {
    const accepted = mk({ ...sendingOn, results: { accepted: 3 } });
    expect(uploadLines(accepted)).toContain('VesselTwin accepted 3 readings.');
    expect(describeStatus(accepted, null).link).toEqual({
      href: SENSOR_SETUP_URL,
      label: SENSOR_SETUP_COPY,
      external: true,
    });
    const held = mk({ ...sendingOn, results: { held_unconfirmed: 2 } });
    expect(uploadLines(held)).toContain(
      'VesselTwin held 2 readings for review; check mapped equipment in Settings > Integrations > Signal K.',
    );
    const mixed = mk({ ...sendingOn, queued: null, results: { accepted: 3, held_review: 2 } });
    expect(uploadLines(mixed)).toEqual([
      SENDING_ON_COPY,
      'VesselTwin accepted 3 readings.',
      'VesselTwin held 2 readings for review; check mapped equipment in Settings > Integrations > Signal K.',
    ]);
    const setup = mk({ ...sendingOn, summary: { channels: 1, awaitingSetup: 1, held: 1 } });
    const screen = describeStatus(setup, null);
    expect(screen.link).toEqual({
      href: SENSOR_SETUP_URL,
      label: SENSOR_SETUP_COPY,
      external: true,
    });
  });
  it('labels queued readings as local backlog while VesselTwin is unreachable', () => {
    const m = parseStatus({ state: 'offline', paired: true, upload: { ...sendingOn, queued: 2 } });
    expect(uploadLines(m)).toContain(
      '2 readings are queued on this server until VesselTwin is reachable.',
    );
  });
  it('labels queued readings separately while the VesselTwin account is paused', () => {
    const m = parseStatus({ state: 'paused', paired: true, upload: { ...sendingOn, queued: 2 } });
    expect(uploadLines(m)).toContain(
      '2 readings are queued on this server while the VesselTwin account is paused.',
    );
  });
  it('asks to turn sending on again for old settings, but only while it is off', () => {
    expect(
      uploadLines(mk({ enabled: false, categories: {}, warnings: [LEGACY_SEND_WARNING] })),
    ).toEqual([LEGACY_COPY, SENDING_OFF_COPY]);
    expect(LEGACY_COPY).toBe(
      'Sending readings now needs to be turned on again in the plugin settings.',
    );
    const on = mk({ ...sendingOn, warnings: [LEGACY_SEND_WARNING] });
    expect(uploadLines(on)).not.toContain(LEGACY_COPY);
  });
  it('shows only the subscription message when the server cannot provide readings', () => {
    const m = mk({ ...sendingOn, unavailableReason: SUBSCRIPTIONS_UNAVAILABLE });
    expect(uploadLines(m)).toEqual([SUBSCRIPTIONS_COPY]);
  });
  it('shows nothing when unpaired, re-pair is needed, or the block is missing or junk', () => {
    expect(uploadLines(parseStatus({ state: 'not_paired', paired: false }))).toEqual([]);
    expect(
      uploadLines(parseStatus({ state: 'reauth_required', paired: false, upload: sendingOn })),
    ).toEqual([]);
    for (const junk of [null, 'x', 7, [], { queued: 'many', summary: 'x', categories: 'x' }]) {
      const m = parseStatus({ state: 'connected', paired: true, upload: junk });
      expect(uploadLines(m)).toEqual([SENDING_OFF_COPY]);
    }
  });
  it('is carried by describeStatus without timing inference', () => {
    const m = mk({
      ...sendingOn,
      lastSentAt: '2026-01-01T11:00:00.000Z',
      results: { accepted: 1 },
    });
    expect(describeStatus(m, null).uploadLines.at(-1)).toBe('VesselTwin accepted 1 reading.');
    expect(describeStatus(m, null).uploadLines.at(-1)).toBe('VesselTwin accepted 1 reading.');
  });
});

describe('formatLastSent', () => {
  const NOW = Date.parse('2026-01-03T12:00:00.000Z');
  it('rounds down to minutes, hours and days', () => {
    expect(formatLastSent('2026-01-03T11:59:40.000Z', NOW)).toBe('just now');
    expect(formatLastSent('2026-01-03T11:59:00.000Z', NOW)).toBe('1 minute ago');
    expect(formatLastSent('2026-01-03T09:30:00.000Z', NOW)).toBe('2 hours ago');
    expect(formatLastSent('2026-01-01T12:00:00.000Z', NOW)).toBe('2 days ago');
  });
  it('falls back to a UTC stamp without a clock or for a time in the future', () => {
    expect(formatLastSent('2026-01-03T09:30:00.000Z', null)).toBe('2026-01-03 09:30 UTC');
    expect(formatLastSent('2026-01-03T13:30:00.000Z', NOW)).toBe('2026-01-03 13:30 UTC');
    expect(formatLastSent('garbage', NOW)).toBe('');
  });
});
