// Service-role Supabase helpers shared by Computers (computers.mjs) and team agents (agents-skills.mjs).
// The friend circle that first used them was removed by owner decision on 2026-12-15;
// nothing here reads its tables any more.
// No key or a bad key means memberStore returns null (fail closed).
import { randomInt } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0 or 1: easy to read out loud

function serviceKey(value) {
  if (typeof value !== 'string' || value.length > 10000) return null;
  if (/^sb_secret_[A-Za-z0-9_-]+$/.test(value)) return value;
  try { if (/^[A-Za-z0-9._-]+$/.test(value) && JSON.parse(Buffer.from(value.split('.')[1] || '', 'base64url').toString()).role === 'service_role') return value; } catch {}
  return null;
}

/** { url, key } for service_role calls, or null when the server has no usable key. */
export function memberStore(env = {}) {
  const url = String(env.url || env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = serviceKey(env.serviceRoleKey ?? env.SUPABASE_SERVICE_ROLE_KEY);
  return url.startsWith('https://') && key ? { url, key, fetcher: env.fetcher } : null;
}

/** A new human-friendly code such as DUA-7K3P-QX9M. Only its hash is ever stored. */
export function newInviteCode() {
  let body = '';
  for (let i = 0; i < 8; i++) body += ALPHABET[randomInt(ALPHABET.length)];
  return `DUA-${body.slice(0, 4)}-${body.slice(4)}`;
}

/** The 8 code characters, uppercased, without the DUA- prefix, spaces or dashes; null if malformed. */
export function normalizeInviteCode(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  let code = value.toUpperCase().replace(/[\s-]/g, '');
  if (code.length === 11 && code.startsWith('DUA')) code = code.slice(3);
  return /^[A-HJKMNP-Z2-9]{8}$/.test(code) ? code : null;
}

export async function storeCall(store, path, { method = 'GET', body, prefer, fetcher = store.fetcher || fetch, signal } = {}) {
  const response = await fetcher(store.url + path, {
    method, redirect: 'error', signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
    headers: { apikey: store.key, Authorization: 'Bearer ' + store.key, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  let data = null;
  const text = await response.text();
  if (text.length > 1024 * 1024) throw Error('Response too large');
  try { data = text ? JSON.parse(text) : null; } catch {}
  return { response, data };
}
