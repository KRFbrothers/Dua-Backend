// /api/files/* — owner-only stored files (Supabase Storage, private bucket).
//   POST /api/files/sign        {name, mimeType, size}  -> {path, uploadUrl, headers, expiresIn, maxBytes, kind, mimeType}
//   POST /api/files/restore-sign {path, mimeType, size}  -> insert-only owner-path signed upload
//   POST /api/files/transcribe  {path, name, mimeType, size} -> {transcript, provider}
//   POST /api/files/url         {path}                  -> {url, expiresIn}           (preview / open)
//   POST /api/files/delete      {paths: [...]}          -> {deleted}
//   POST /api/files/delete-all  {}                      -> {deleted}
//   GET  /api/files/usage                               -> {files, bytes, maxBytes, bucket}
//   GET  /api/files/list                                -> {files: [{path,name,mimeType,size}], truncated}
import { randomUUID } from 'node:crypto';
import { handleCloudRead } from './account.mjs';
import { readJsonLimited } from './limited-json.mjs';
import { storedType, fileKind, ownsPath, STORED_TYPES, STORED_MIME_TYPES } from './file-types.mjs';
import { storageConfig, resolveOwner, signUpload, signDownload, downloadSigned, listOwnerFiles, removeFiles, removeOwnerFiles, StorageError } from './storage.mjs';
import { transcribe } from './transcribe.mjs';
import { ProviderFileError } from './gemini-files.mjs';
import { invalidateFileContextCache, invalidateOwnerFileContextCache } from './file-context.mjs';

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
export const PREVIEW_URL_SECONDS = 600;
const METADATA_TIMEOUT_MS = 10000;
const metadataSignal = signal => AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]);

/** Best-effort metadata write on sign; non-fatal if the migration is not applied yet or PostgREST is unavailable. */
async function saveFileMetadata(config, token, { ownerId, path, originalName, mimeType, sizeBytes }, { fetcher = fetch, signal } = {}) {
  try {
    const response = await fetcher(`${config.url}/rest/v1/dua_file_metadata`, {
      method: 'POST',
      redirect: 'error',
      signal: metadataSignal(signal),
      headers: { apikey: config.key, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ owner_id: ownerId, path, original_name: originalName, mime_type: mimeType, size_bytes: sizeBytes }),
    });
    await response.body?.cancel();
  } catch {}
}

/** Loads saved filename metadata for the owner. Returns an empty Map on failure so legacy listing still works. */
async function loadFileMetadata(config, token, ownerId, { fetcher = fetch, signal } = {}) {
  const map = new Map();
  try {
    const response = await fetcher(`${config.url}/rest/v1/dua_file_metadata?select=path,original_name,mime_type&owner_id=eq.${encodeURIComponent(ownerId)}&limit=10000`, {
      method: 'GET',
      redirect: 'error',
      signal: metadataSignal(signal),
      headers: { apikey: config.key, Authorization: 'Bearer ' + token, Accept: 'application/json' },
    });
    if (!response.ok) { await response.body?.cancel(); return map; }
    const rows = await readJsonLimited(response, 8 * 1024 * 1024);
    if (!Array.isArray(rows)) return map;
    for (const row of rows) {
      if (typeof row?.path === 'string' && typeof row?.original_name === 'string' && row.original_name.trim()) {
        map.set(row.path, { originalName: row.original_name.trim(), mimeType: typeof row.mime_type === 'string' ? row.mime_type : null });
      }
    }
  } catch {}
  return map;
}

/** Best-effort metadata cleanup after storage deletion. */
async function deleteFileMetadata(config, token, ownerId, paths, { fetcher = fetch, signal } = {}) {
  try {
    if (paths === null) {
      const response = await fetcher(`${config.url}/rest/v1/dua_file_metadata?owner_id=eq.${encodeURIComponent(ownerId)}`, {
        method: 'DELETE',
        redirect: 'error',
        signal: metadataSignal(signal),
        headers: { apikey: config.key, Authorization: 'Bearer ' + token },
      });
      await response.body?.cancel();
      return;
    }
    for (let index = 0; index < paths.length; index += 100) {
      const chunk = paths.slice(index, index + 100);
      const filter = chunk.map(p => `"${p}"`).join(',');
      const response = await fetcher(`${config.url}/rest/v1/dua_file_metadata?owner_id=eq.${encodeURIComponent(ownerId)}&path=in.(${encodeURIComponent(filter)})`, {
        method: 'DELETE',
        redirect: 'error',
        signal: metadataSignal(signal),
        headers: { apikey: config.key, Authorization: 'Bearer ' + token },
      });
      await response.body?.cancel();
    }
  } catch {}
}

/** Public capability summary for /api/config (no secrets). */
export function filesConfiguration(env = {}) {
  const config = storageConfig(env);
  return { enabled: config.enabled && Boolean(String(env.DUA_ALLOWED_EMAIL || '').trim()), maxBytes: config.maxBytes, types: STORED_MIME_TYPES, requiresSignIn: true, restore: true };
}

/** Validates a sign request; returns {mimeType, kind, ext} or throws StorageError. Pure (tested). */
export function validateUploadRequest(body, maxBytes) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['name', 'mimeType', 'size'].includes(key))) throw new StorageError('Invalid upload request.', 400);
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200 || /[\u0000-\u001f\u007f]/.test(body.name)) throw new StorageError('Invalid file name.', 400);
  if (!Number.isSafeInteger(body.size) || body.size <= 0) throw new StorageError('Invalid file size.', 400);
  if (body.size > maxBytes) throw new StorageError(`File is larger than ${Math.floor(maxBytes / 1048576)} MB. Choose a smaller file.`, 413);
  const mimeType = storedType(body.mimeType, body.name);
  if (!mimeType) throw new StorageError('Choose an image (JPEG, PNG, WebP), PDF, document (DOCX, PPTX), spreadsheet (XLSX, XLS, ODS, CSV), text/code (TXT, MD, JSON, XML, YAML, TOML, HTML, CSS, JS, PY, JAVA, KT, C, CPP, GO, RS, SWIFT, SQL, SH, LOG) or audio (M4A, AAC, MP3, WAV, OGG, OPUS, WEBM, FLAC) file.', 415);
  return { mimeType, kind: fileKind(mimeType), ext: STORED_TYPES[mimeType].ext };
}

export async function handleFiles(request, { env = process.env, fetcher = fetch } = {}) {
  const url = new URL(request.url);
  const action = url.pathname.replace(/^\/api\/files\//, '');
  if (!['sign', 'restore-sign', 'transcribe', 'url', 'delete', 'delete-all', 'usage', 'list'].includes(action)) return json({ error: 'Not found.' }, 404);
  if (['usage', 'list'].includes(action) ? request.method !== 'GET' : request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  const config = storageConfig(env);
  if (!config.enabled) return json({ error: 'Stored files are not configured. Set Supabase settings and apply the dua-files migration.' }, 503);
  try {
    const owner = await resolveOwner(request, { env, fetcher });
    const { user, token } = owner;
    const signal = request.signal;
    let body = {};
    if (request.method === 'POST') {
      try { body = await readJsonLimited(request, 65536); } catch (error) { return json({ error: error.status === 413 ? 'Request too large.' : 'Invalid request.' }, error.status === 413 ? 413 : 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid request.' }, 400);
    }
    if (action === 'restore-sign') {
      // Recovery is insert-only, in the verified owner's UUID folder. Existing objects cannot be overwritten.
      if (!body || Object.keys(body).sort().join(',') !== 'mimeType,path,size' || !ownsPath(body.path, user.id)) return json({ error: 'Invalid restore file path.' }, 400);
      const ext = body.path.split('.').at(-1);
      const mimeType = ext === 'mp4' ? 'video/mp4' : storedType('application/octet-stream', body.path);
      if (!mimeType || mimeType !== body.mimeType) return json({ error: 'Restore file type does not match its path.' }, 415);
      if (!Number.isSafeInteger(body.size) || body.size <= 0) return json({ error: 'Invalid restore file size.' }, 400);
      if (body.size > config.maxBytes) return json({ error: 'File is larger than the storage limit.' }, 413);
      const signed = await signUpload(config, token, body.path, { fetcher, signal });
      return json({ path: body.path, uploadUrl: signed.uploadUrl, headers: { 'Content-Type': mimeType, 'x-upsert': 'false', apikey: config.key }, mimeType, maxBytes: config.maxBytes });
    }
    if (action === 'sign') {
      const { mimeType, kind, ext } = validateUploadRequest(body, config.maxBytes);
      const ownerId = user.id.toLowerCase();
      const path = `${ownerId}/${randomUUID()}.${ext}`;
      const signed = await signUpload(config, token, path, { fetcher, signal });
      await saveFileMetadata(config, token, { ownerId, path, originalName: body.name.trim(), mimeType, sizeBytes: body.size }, { fetcher, signal });
      // The phone uploads with: PUT uploadUrl, body = raw bytes, these headers. The anon key is public by design.
      return json({ path, uploadUrl: signed.uploadUrl, headers: { 'Content-Type': mimeType, 'x-upsert': 'false', apikey: config.key }, expiresIn: 7200, maxBytes: config.maxBytes, kind, mimeType });
    }
    if (action === 'url') {
      if (!ownsPath(body.path, user.id)) return json({ error: 'File not found.' }, 404);
      return json({ url: await signDownload(config, token, body.path, PREVIEW_URL_SECONDS, { fetcher, signal }), expiresIn: PREVIEW_URL_SECONDS });
    }
    if (action === 'transcribe') {
      if (Object.keys(body).sort().join(',') !== 'mimeType,name,path,size' ||
          typeof body.path !== 'string' || !ownsPath(body.path, user.id) ||
          typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200 || /[\u0000-\u001f\u007f]/.test(body.name) ||
          !Number.isSafeInteger(body.size) || body.size <= 0) return json({ error: 'Invalid audio file reference.' }, 400);
      if (body.size > config.maxBytes) return json({ error: 'File is larger than the storage limit.' }, 413);
      const mimeType = storedType(body.mimeType, body.name);
      if (!mimeType || mimeType !== body.mimeType || fileKind(mimeType) !== 'audio' || !body.path.toLowerCase().endsWith('.' + STORED_TYPES[mimeType].ext)) {
        return json({ error: 'Choose a supported audio file.' }, 415);
      }
      const signedUrl = await signDownload(config, token, body.path, PREVIEW_URL_SECONDS, { fetcher, signal });
      let bytes;
      const result = await transcribe({
        ref: { path: body.path, name: body.name, mimeType, size: body.size }, signedUrl,
        loadBytes: async () => bytes ||= await downloadSigned(signedUrl, config.maxBytes, { fetcher, signal }),
        env, fetcher, signal,
      });
      return json({ transcript: result.text, provider: result.provider });
    }
    if (action === 'delete') {
      if (!Array.isArray(body.paths) || !body.paths.length || body.paths.length > 500 || body.paths.some(path => !ownsPath(path, user.id))) return json({ error: 'Invalid file list.' }, 400);
      // Old APKs also queue per-file deletes when clearing cached chats. Keep server references alive.
      const cloud = await handleCloudRead(new Request(new URL('/api/cloud', request.url), {
        headers: { authorization: 'Bearer ' + token, 'x-dua-native': '1' }, signal
      }), { url: config.url, key: config.key, allowedEmail: env.DUA_ALLOWED_EMAIL, fetcher, bypassCache: true });
      if (!cloud.ok) throw new StorageError('Server file references could not be checked. No files were deleted. Retry.', cloud.status);
      const review = await cloud.json();
      if (review.ownerId !== user.id) throw new StorageError('Cloud account changed. No files were deleted. Retry.', 409);
      const referenced = new Set(review.snapshot.chats.flatMap(chat => chat.messages.flatMap(message =>
        [...(message.files || []), ...(message.media || [])].map(file => file.path))));
      for (const project of review.snapshot.projects || []) {
        for (const source of project.sources || []) referenced.add(source.path);
      }
      const requested = [...new Set(body.paths)];
      const removable = requested.filter(path => !referenced.has(path));
      const retained = requested.length - removable.length;
      const deleted = removable.length
        ? await (async () => {
          try { return await removeFiles(config, token, removable, { fetcher, signal }); }
          finally { invalidateFileContextCache(removable); }
        })()
        : 0;
      if (removable.length) await deleteFileMetadata(config, token, user.id.toLowerCase(), removable, { fetcher, signal });
      return json({ deleted, ...(retained ? { retained } : {}) });
    }
    if (action === 'delete-all') {
      const ownerId = user.id.toLowerCase();
      let deleted;
      try { deleted = await removeOwnerFiles(config, token, ownerId, { fetcher, signal }); }
      finally { invalidateOwnerFileContextCache(user.id); }
      await deleteFileMetadata(config, token, ownerId, null, { fetcher, signal });
      return json({ deleted });
    }
    const ownerId = user.id.toLowerCase();
    const files = await listOwnerFiles(config, token, ownerId, { fetcher, signal, requireComplete: action === 'usage' });
    if (action === 'list') {
      const owned = files.filter(file => ownsPath(file.path, user.id));
      const metadata = owned.length ? await loadFileMetadata(config, token, ownerId, { fetcher, signal }) : new Map();
      return json({ files: owned.map(file => {
        const basename = file.path.slice(file.path.lastIndexOf('/') + 1);
        const meta = metadata.get(file.path);
        const name = meta?.originalName || basename;
        const mimeType = (meta?.mimeType && STORED_TYPES[meta.mimeType] ? meta.mimeType : null) || storedType('application/octet-stream', basename) || 'application/octet-stream';
        return { path: file.path, name, mimeType, size: Math.max(0, file.size) };
      }), truncated: files.length >= 10000 });
    }
    return json({ files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0), maxBytes: config.maxBytes, bucket: config.bucket });
  } catch (error) {
    if (error instanceof StorageError || error instanceof ProviderFileError) return json({ error: error.message }, error.status);
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || request.signal.aborted) return json({ error: 'File storage request timed out. Retry.' }, 504);
    return json({ error: 'File storage request failed. Retry.' }, 502);
  }
}
