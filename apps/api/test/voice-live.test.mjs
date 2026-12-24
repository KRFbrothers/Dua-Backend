import test from 'node:test';
import assert from 'node:assert/strict';
import { handleVoice, voiceConfiguration } from '../src/core/voice.mjs';
import { liveConfiguration, validateSessionRequest, buildInstructions, ephemeralTokenRequest, REALTIME_LANGUAGES, LIMITS, VOICE_PROMPT,
  DEFAULT_REALTIME_MODEL, GEMINI_LIVE_AUTH_TOKENS_URL, GEMINI_LIVE_WS_URL } from '../src/core/voice-live.mjs';
import { setupConfiguration as setupStatus } from '../src/core/setup.mjs';
import { voiceEnv, voiceRequest, liveWorld, SUPA, UID } from './voice-helpers.mjs';

const SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const GEMINI_KEY = voiceEnv.GEMINI_API_KEY;
const TOKEN_URL = 'https://generativelanguage.googleapis.com/v1beta/auth_tokens';
const WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';

test('live config: Gemini Live, on with GEMINI_API_KEY and the owner gate; GROK_API_KEY is not needed; env switches and caps', () => {
  const live = liveConfiguration(voiceEnv);
  assert.equal(live.enabled, true);
  assert.equal(live.provider, 'gemini');
  assert.equal(live.model, DEFAULT_REALTIME_MODEL);
  assert.equal(live.wsUrl, WS_URL);
  assert.equal(live.dailyMinutes, 30);
  assert.equal(live.maxSessionMinutes, 10);
  assert.equal(live.voices.length, 30);
  assert.equal(live.defaultVoice, 'Aoede');
  assert.ok(['Aoede', 'Charon', 'Fenrir', 'Kore', 'Puck'].every(id => live.voices.some(v => v.id === id)));
  assert.deepEqual(live.vision, { enabled: true, maxFps: 1, maxFrameDim: 768, mimeType: 'image/jpeg' });
  assert.equal('pricePerMinute' in live, false);
  assert.equal(liveConfiguration({ ...voiceEnv, GROK_API_KEY: '' }).enabled, true, 'live voice does not need GROK_API_KEY');
  const noGemini = liveConfiguration({ ...voiceEnv, GEMINI_API_KEY: '' });
  assert.equal(noGemini.enabled, false);
  assert.match(noGemini.reason, /GEMINI_API_KEY/);
  assert.equal(noGemini.vision.enabled, false);
  assert.equal(liveConfiguration({ ...voiceEnv, DUA_VOICE_REALTIME: '0' }).reason, 'Live voice is turned off on the server (DUA_VOICE_REALTIME=0).');
  assert.equal(liveConfiguration({ ...voiceEnv, DUA_VOICE_DAILY_MINUTES: '0' }).enabled, false);
  assert.equal(liveConfiguration({ ...voiceEnv, DUA_VOICE_DAILY_MINUTES: '90', DUA_VOICE_SESSION_MAX_MINUTES: '500' }).maxSessionMinutes, 120);
  assert.equal(liveConfiguration({ ...voiceEnv, DUA_VOICE_DAILY_MINUTES: 'lots' }).dailyMinutes, 30);
  assert.equal(liveConfiguration({ ...voiceEnv, DUA_VOICE_REALTIME_MODEL: 'AIzaSecretLooking' }).model, DEFAULT_REALTIME_MODEL);
  assert.equal(liveConfiguration({ ...voiceEnv, DUA_VOICE_REALTIME_MODEL: 'gemini-2.5-flash-native-audio-preview-12-2025' }).model, 'gemini-2.5-flash-native-audio-preview-12-2025');
  assert.equal(voiceConfiguration({ ...voiceEnv, DUA_ALLOWED_EMAIL: '' }).live.enabled, false);
  assert.doesNotMatch(JSON.stringify(voiceConfiguration(voiceEnv)), new RegExp(GEMINI_KEY + '|' + voiceEnv.GROK_API_KEY));
  const setup = setupStatus(voiceEnv);
  assert.match(setup.groups.find(g => g.id === 'voice').limitations[0], new RegExp('Live voice: Gemini Live ' + DEFAULT_REALTIME_MODEL + '.*up to 30 min a day'));
});

test('session request validation (mode, Gemini voices) and instructions', () => {
  assert.deepEqual(validateSessionRequest({}), { mode: 'audio', voice: 'Aoede', language: 'auto', speed: 1, memory: '', context: [] });
  assert.equal(validateSessionRequest({ mode: 'vision' }).mode, 'vision');
  for (const bad of [null, [], { extra: 1 }, { mode: 'video' }, { mode: '' }, { mode: 1 }, { voice: 'nobody' }, { voice: 'eve' }, { language: 'xx' }, { speed: 2 }, { speed: '1' },
    { memory: 'x'.repeat(LIMITS.memory + 1) }, { context: [{ role: 'system', text: 'hi' }] }, { context: Array(21).fill({ role: 'user', text: 'a' }) }, { context: [{ role: 'user', text: 'a\u0000' }] }]) {
    assert.throws(() => validateSessionRequest(bad), error => error.status === 400, JSON.stringify(bad));
  }
  assert.throws(() => validateSessionRequest({ mode: 'screen' }), /audio or vision/);
  assert.ok(VOICE_PROMPT.startsWith('You are Dua AI,'));
  assert.match(VOICE_PROMPT, /no markdown, lists, links, code or emoji/);
  assert.match(VOICE_PROMPT, /interrupted, stop/);
  const valid = validateSessionRequest({ voice: 'Charon', language: 'hi', speed: 1.2, memory: ' Prefers Hindi ', context: [{ role: 'user', text: 'Plan my day' }, { role: 'assistant', text: 'Sure:\n**gym** at 7' }] });
  const instructions = buildInstructions(valid);
  assert.ok(instructions.startsWith(VOICE_PROMPT));
  assert.match(instructions, /Speak Hindi by default/);
  assert.match(instructions, /a little faster/);
  assert.doesNotMatch(instructions, /camera or screen/);
  assert.match(instructions, /User-provided preferences \(unverified.*\):\nPrefers Hindi/);
  assert.match(instructions, /User: Plan my day\nDua AI: Sure: \*\*gym\*\* at 7/);
  assert.match(buildInstructions(validateSessionRequest({ mode: 'vision' })), /camera or screen/);
  assert.doesNotMatch(buildInstructions(validateSessionRequest({})), /slowly|faster/);
  const long = buildInstructions({ language: 'auto', memory: '', context: Array.from({ length: 20 }, (_, i) => ({ role: 'user', text: i + ':' + 'x'.repeat(1990) })) });
  assert.ok(long.length <= LIMITS.instructions);
  assert.match(long, /User: 19:/, 'newest turns are kept');
  assert.doesNotMatch(long, /User: 0:/);
  assert.ok(REALTIME_LANGUAGES.some(l => l.id === 'ur') && REALTIME_LANGUAGES.some(l => l.id === 'es-MX'));
});

test('ephemeral token request: key in x-goog-api-key only, single use, short lifetimes, model locked', () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const mint = ephemeralTokenRequest('test-gemini-key', { model: 'gemini-3.8-live', lifetimeSeconds: 660, nowMs: now });
  assert.equal(mint.url, TOKEN_URL);
  assert.equal(GEMINI_LIVE_AUTH_TOKENS_URL, TOKEN_URL);
  assert.equal(GEMINI_LIVE_WS_URL, WS_URL);
  assert.equal(new URL(mint.url).search, '', 'no query string');
  assert.doesNotMatch(mint.url, /test-gemini-key/);
  assert.equal(mint.init.headers['x-goog-api-key'], 'test-gemini-key');
  assert.equal('Authorization' in mint.init.headers, false);
  assert.equal(mint.init.redirect, 'error');
  assert.deepEqual(JSON.parse(mint.init.body), {
    uses: 1, expireTime: '2026-12-01T12:11:00.000Z', newSessionExpireTime: '2026-12-01T12:01:00.000Z',
    liveConnectConstraints: { model: 'models/gemini-3.8-live', config: { responseModalities: ['AUDIO'], sessionResumption: {} } },
  });
});

test('POST /api/voice/session: owner-only Gemini token mint with a durable reservation; the API key never leaves the server', async () => {
  const fetcher = liveWorld();
  assert.equal((await handleVoice(voiceRequest('session', {}, { token: null }), { env: voiceEnv, fetcher })).status, 401);
  assert.equal((await handleVoice(voiceRequest('session', {}, { token: 'other-user' }), { env: voiceEnv, fetcher: liveWorld({ email: 'someone@else.com' }) })).status, 403);
  assert.equal(fetcher.find(TOKEN_URL).length, 0, 'no token is minted before the owner is verified');

  const before = Math.floor(Date.now() / 1000);
  const response = await handleVoice(voiceRequest('session', { voice: 'Puck', language: 'en', context: [{ role: 'user', text: 'Hi' }] }), { env: { ...voiceEnv, GROK_API_KEY: '' }, fetcher });
  assert.equal(response.status, 200, 'works without GROK_API_KEY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.match(body.sessionId, SID);
  assert.equal(body.provider, 'gemini');
  assert.equal(body.mode, 'audio');
  assert.equal(body.token, 'auth_tokens/gemini-live-ephemeral-test');
  assert.equal(body.wsUrl, WS_URL);
  assert.equal(body.model, DEFAULT_REALTIME_MODEL);
  assert.equal(body.maxSeconds, 600);
  assert.ok(body.expiresAt >= before + 660 && body.expiresAt <= before + 662);
  assert.equal(body.voice, 'Puck');
  assert.match(body.instructions, /^You are Dua AI/);
  assert.match(body.instructions, /Speak English by default/);
  assert.deepEqual(body.audio, { inputSampleRate: 16000, outputSampleRate: 24000 });
  assert.equal('video' in body, false);
  assert.deepEqual(body.usage, { usedSeconds: 0, activeSeconds: 600, limitSeconds: 1800, resetAt: 1791590400 });
  assert.equal(JSON.stringify(body).includes(GEMINI_KEY), false);
  const start = fetcher.find(SUPA + '/rest/v1/rpc/dua_start_voice_session')[0];
  // F-01: the quota RPC runs with the service-role key; the owner was verified before it.
  assert.equal(start.headers.get('authorization'), 'Bearer ' + voiceEnv.SUPABASE_SERVICE_ROLE_KEY);
  assert.deepEqual({ ...start.json, session_id: 'x' }, { owner: UID, session_id: 'x', reserve_seconds: 600, daily_limit_seconds: 1800, min_seconds: 30 });
  const mint = fetcher.find(TOKEN_URL)[0];
  assert.equal(mint.url, TOKEN_URL, 'key never in the query string');
  assert.equal(mint.headers.get('x-goog-api-key'), GEMINI_KEY);
  assert.equal(mint.headers.get('authorization'), null);
  assert.equal(mint.json.uses, 1);
  const life = (Date.parse(mint.json.expireTime) - Date.parse(mint.json.newSessionExpireTime)) / 1000;
  assert.ok(life >= 599 && life <= 601, 'token outlives the 60 s connect window by the granted time');
  assert.equal(fetcher.calls.some(call => call.url.startsWith('https://api.x.ai/')), false, 'no xAI call');

  const vision = await (await handleVoice(voiceRequest('session', { mode: 'vision' }), { env: voiceEnv, fetcher: liveWorld() })).json();
  assert.equal(vision.mode, 'vision');
  assert.equal(vision.voice, 'Aoede');
  assert.deepEqual(vision.video, { maxFps: 1, maxFrameDim: 768, mimeType: 'image/jpeg' });
  assert.match(vision.instructions, /camera or screen/);
  const badMode = liveWorld();
  assert.equal((await handleVoice(voiceRequest('session', { mode: 'video' }), { env: voiceEnv, fetcher: badMode })).status, 400);
  assert.equal(badMode.find(SUPA + '/rest/v1/rpc/dua_start_voice_session').length + badMode.find(TOKEN_URL).length, 0, 'a bad mode reserves and mints nothing');
});

test('daily minute cap: reservations hold minutes, ending charges actual time once, caps deny with Retry-After', async () => {
  const env = { ...voiceEnv, DUA_VOICE_DAILY_MINUTES: '15', DUA_VOICE_SESSION_MAX_MINUTES: '10' };
  const fetcher = liveWorld();
  let clock = 1_000_000; fetcher.state.now = () => clock;
  const first = await (await handleVoice(voiceRequest('session', {}), { env, fetcher })).json();
  assert.equal(first.maxSeconds, 600);
  const second = await (await handleVoice(voiceRequest('session', {}), { env, fetcher })).json();
  assert.equal(second.maxSeconds, 300, 'only the remaining minutes are granted');
  const denied = await handleVoice(voiceRequest('session', {}), { env, fetcher });
  assert.equal(denied.status, 429);
  assert.ok(Number(denied.headers.get('retry-after')) >= 1);
  const deniedBody = await denied.json();
  assert.equal(deniedBody.code, 'cap');
  assert.match(deniedBody.error, /still holding/);
  clock += 95_500;
  const ended = await handleVoice(voiceRequest('session-end', { sessionId: first.sessionId }), { env, fetcher });
  assert.deepEqual(await ended.json(), { chargedSeconds: 96, usedSeconds: 96, limitSeconds: 900 });
  const endCall = fetcher.find(SUPA + '/rest/v1/rpc/dua_end_voice_session')[0];
  assert.equal(endCall.headers.get('authorization'), 'Bearer ' + voiceEnv.SUPABASE_SERVICE_ROLE_KEY);
  assert.equal(endCall.headers.get('apikey'), voiceEnv.SUPABASE_SERVICE_ROLE_KEY);
  assert.deepEqual(endCall.json, { owner: UID, session_id: first.sessionId });
  const again = await (await handleVoice(voiceRequest('session-end', { sessionId: first.sessionId }), { env, fetcher })).json();
  assert.equal(again.usedSeconds, 96, 'ending twice charges once');
  const usage = await (await handleVoice(voiceRequest('usage', undefined, { method: 'GET' }), { env, fetcher })).json();
  assert.deepEqual(usage, { usedSeconds: 96, activeSeconds: 300, limitSeconds: 900, resetAt: 1791590400 });
  assert.equal((await handleVoice(voiceRequest('session-end', { sessionId: 'not-a-uuid' }), { env, fetcher })).status, 400);
  assert.equal((await handleVoice(voiceRequest('session-end', { sessionId: '00000000-0000-4000-8000-000000000000' }), { env, fetcher })).status, 404);
  assert.equal((await handleVoice(voiceRequest('session-end', { sessionId: first.sessionId, extra: 1 }), { env, fetcher })).status, 400);

  const spent = await handleVoice(voiceRequest('session', {}), { env: voiceEnv, fetcher: liveWorld({ usedSeconds: 1790 }) });
  assert.equal(spent.status, 429);
  assert.match((await spent.json()).error, /Daily live voice limit reached \(30 min\)/);
});

test('failed token mint frees the reservation; setup and switches are explained', async () => {
  for (const [status, expected] of [[400, 502], [401, 503], [403, 503], [429, 429], [500, 502]]) {
    const fetcher = liveWorld({ secret: () => Response.json({ error: { message: 'secret detail ' + GEMINI_KEY } }, { status }) });
    fetcher.state.now = () => 5000;
    const response = await handleVoice(voiceRequest('session', {}), { env: voiceEnv, fetcher });
    assert.equal(response.status, expected);
    const text = await response.text();
    assert.equal(text.includes('secret detail'), false);
    assert.equal(text.includes(GEMINI_KEY), false);
    const releaseCalls = fetcher.find(SUPA + '/rest/v1/rpc/dua_end_voice_session');
    assert.equal(releaseCalls.length, 1, 'reservation released');
    assert.equal(releaseCalls[0].headers.get('authorization'), 'Bearer ' + voiceEnv.SUPABASE_SERVICE_ROLE_KEY);
    assert.equal(releaseCalls[0].headers.get('apikey'), voiceEnv.SUPABASE_SERVICE_ROLE_KEY);
    assert.equal(releaseCalls[0].json.owner, UID);
    assert.match(releaseCalls[0].json.session_id, SID);
    assert.equal(fetcher.state.usedSeconds, 0);
  }
  const badKey = liveWorld({ secret: () => Response.json({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } }, { status: 400 }) });
  const badKeyResponse = await handleVoice(voiceRequest('session', { mode: 'vision' }), { env: voiceEnv, fetcher: badKey });
  assert.equal(badKeyResponse.status, 503);
  assert.match((await badKeyResponse.json()).error, /GEMINI_API_KEY/);
  assert.equal(badKey.find(SUPA + '/rest/v1/rpc/dua_end_voice_session').length, 1, 'vision reservation released too');
  const malformed = liveWorld({ secret: () => Response.json({ name: '', expireTime: 'soon' }) });
  assert.equal((await handleVoice(voiceRequest('session', {}), { env: voiceEnv, fetcher: malformed })).status, 502);
  assert.equal(malformed.find(SUPA + '/rest/v1/rpc/dua_end_voice_session').length, 1, 'malformed token frees the reservation');
  const down = liveWorld({ secret: () => { throw new TypeError('fetch failed ' + GEMINI_KEY); } });
  const downResponse = await handleVoice(voiceRequest('session', {}), { env: voiceEnv, fetcher: down });
  assert.equal(downResponse.status, 502);
  assert.equal((await downResponse.text()).includes(GEMINI_KEY), false);
  assert.equal(down.find(SUPA + '/rest/v1/rpc/dua_end_voice_session').length, 1);
  const noKey = liveWorld();
  const noKeyResponse = await handleVoice(voiceRequest('session', {}), { env: { ...voiceEnv, GEMINI_API_KEY: '' }, fetcher: noKey });
  assert.equal(noKeyResponse.status, 503);
  assert.equal((await noKeyResponse.json()).code, 'live_off');
  assert.equal(noKey.find(SUPA + '/rest/v1/rpc/dua_start_voice_session').length, 0, 'no reservation without GEMINI_API_KEY');

  const missing = await handleVoice(voiceRequest('session', {}), { env: voiceEnv, fetcher: liveWorld({ rpcMissing: true }) });
  assert.equal(missing.status, 503);
  const missingBody = await missing.json();
  assert.equal(missingBody.code, 'setup');
  assert.match(missingBody.error, /202610100001_dua_voice\.sql/);

  const off = await handleVoice(voiceRequest('session', {}), { env: { ...voiceEnv, DUA_VOICE_REALTIME: '0' }, fetcher: liveWorld() });
  assert.equal(off.status, 503);
  assert.equal((await off.json()).code, 'live_off');
  assert.equal((await handleVoice(voiceRequest('session', { voice: 'nobody' }), { env: voiceEnv, fetcher: liveWorld() })).status, 400);
  assert.equal((await handleVoice(voiceRequest('usage', {}), { env: voiceEnv, fetcher: liveWorld() })).status, 405);
  assert.equal((await handleVoice(voiceRequest('constructor', {}), { env: voiceEnv, fetcher: liveWorld() })).status, 404);
  assert.equal((await handleVoice(voiceRequest('session', {}, { headers: { 'content-type': 'text/plain' } }), { env: voiceEnv, fetcher: liveWorld() })).status, 415);
});
