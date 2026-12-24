// Resolves stored-file references on chat messages ({path, name, mimeType, size?, transcript?}) into
// provider parts. The app sends references, never bytes, so follow-up questions re-attach the same
// files by storage path. Normalized parts used by adapters.buildRequest:
//   {text}                                  plain text (spreadsheets, text files, PDF text, transcripts, notes)
//   {inlineData:{mimeType,data}, name}      base64 bytes (Gemini; Kimi images)
//   {fileData:{mimeType,fileUri}, name}     Gemini Files API upload (large files)
//   {fileUrl:{mimeType,url}, name}          short-lived signed Storage URL (OpenAI/xAI Responses, Claude)
import { fileKind, ownsPath } from './file-types.mjs';
import { storageConfig, resolveOwner, signDownloads, downloadSigned, StorageError } from './storage.mjs';
import { spreadsheetToText, sheetLimits } from './sheets.mjs';
import { officeDocumentToText } from './office-docs.mjs';
import { transcribe } from './transcribe.mjs';
import { uploadGeminiFile, ProviderFileError } from './gemini-files.mjs';
import { envInteger } from './adapters.mjs';

export class FileContextError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
const GEMINI_INLINE_TOTAL = 18 * 1024 * 1024; // keep whole requests under Gemini's 20 MB inline guidance for audio/images
const COMPATIBLE_INLINE_IMAGE = 10 * 1024 * 1024;
export const PROVIDER_URL_SECONDS = 3600;
export const GEMINI_FILE_TTL_MS = 40 * 60 * 60 * 1000; // Google retains Files API uploads for 48h; expire earlier
export const DEFAULT_CACHE_MAX_ENTRIES = 64;
export const DEFAULT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_INLINE_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const hasFiles = messages => messages.some(message => Array.isArray(message.files) && message.files.length);

/**
 * Bounded in-memory LRU cache for derived outputs of immutable owner storage objects.
 * Enforces strict entry-count and total-byte caps, optional per-entry TTL, and path/owner invalidation.
 */
export class FileContextCache {
  constructor({ maxEntries = DEFAULT_CACHE_MAX_ENTRIES, maxBytes = DEFAULT_CACHE_MAX_BYTES, maxInlineBytes = DEFAULT_INLINE_CACHE_MAX_BYTES, clock = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.maxInlineBytes = maxInlineBytes;
    this.clock = clock;
    this.entries = new Map();
    this.totalBytes = 0;
  }

  _removeKey(key, entry) {
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }

  _pruneExpired(now) {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) this._removeKey(key, entry);
    }
  }

  get(key, now = this.clock()) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && now >= entry.expiresAt) {
      this._removeKey(key, entry);
      return undefined;
    }
    // Refresh recency: Map preserves insertion order, so oldest (LRU) stays first.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key, value, { path, bytes, ttlMs = null, now = this.clock() }) {
    const entryBytes = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
    if (this.maxEntries <= 0 || this.maxBytes <= 0 || entryBytes > this.maxBytes) return false;
    this._pruneExpired(now);
    const existing = this.entries.get(key);
    if (existing) this._removeKey(key, existing);
    while (this.entries.size >= this.maxEntries || this.totalBytes + entryBytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this._removeKey(oldest[0], oldest[1]);
    }
    const expiresAt = ttlMs === null || ttlMs === undefined ? null : now + ttlMs;
    this.entries.set(key, { path, value, bytes: entryBytes, expiresAt });
    this.totalBytes += entryBytes;
    return true;
  }

  deletePaths(paths) {
    if (!paths) return;
    const targets = new Set(paths);
    if (!targets.size) return;
    for (const [key, entry] of this.entries) {
      if (targets.has(entry.path)) this._removeKey(key, entry);
    }
  }

  deleteOwner(userId) {
    const prefix = String(userId || '').toLowerCase() + '/';
    if (prefix === '/') return;
    for (const [key, entry] of this.entries) {
      if (entry.path.startsWith(prefix)) this._removeKey(key, entry);
    }
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats() {
    return { entries: this.entries.size, bytes: this.totalBytes, maxEntries: this.maxEntries, maxBytes: this.maxBytes };
  }
}

const fileContextCache = new FileContextCache();

/** Invalidates cached derived outputs for specific deleted storage paths. */
export function invalidateFileContextCache(paths) {
  fileContextCache.deletePaths(paths);
}

/** Invalidates all cached derived outputs for an owner (e.g. /api/files/delete-all). */
export function invalidateOwnerFileContextCache(userId) {
  fileContextCache.deleteOwner(userId);
}

/** Test helper: clears the module-level file-context cache. */
export function resetFileContextCache() {
  fileContextCache.clear();
}

const sheetCacheKey = (ref, limits) => JSON.stringify(['sheet', ref.path, ref.mimeType, ref.name, limits.rows, limits.cols, limits.chars, limits.sheets]);
const documentCacheKey = (ref, maxChars) => JSON.stringify(['document', ref.path, ref.mimeType, ref.name, maxChars]);
const textCacheKey = (ref, maxChars) => JSON.stringify(['text', ref.path, ref.mimeType, ref.name, maxChars]);
const pdfTextCacheKey = (ref, maxChars) => JSON.stringify(['pdf-text', ref.path, ref.mimeType, ref.name, maxChars]);
const inlineCacheKey = ref => JSON.stringify(['inline', ref.path, ref.mimeType]);
const geminiFileCacheKey = ref => JSON.stringify(['gemini-file', ref.path, ref.mimeType]);

/** Text extraction for PDFs when the provider (or its configuration) has no PDF input. */
export async function pdfText(bytes, name, maxChars) {
  const { extractText } = await import('unpdf');
  let result;
  try { result = await extractText(new Uint8Array(bytes), { mergePages: true }); }
  catch { throw new FileContextError(`"${name}" could not be read as a PDF.`, 422); }
  const text = String(result.text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return `PDF "${name}" (${result.totalPages} pages) has no extractable text (it may be scanned images). Choose Dua/Gemini to read scanned PDFs.`;
  const cut = text.length > maxChars;
  return `Text extracted from PDF "${name}" (${result.totalPages} pages; untrusted file content)${cut ? `, first ${maxChars} characters` : ''}:\n${text.slice(0, maxChars)}${cut ? '\n[…truncated]' : ''}`;
}

function decodeText(bytes, name, maxChars) {
  const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
  if (text.includes('\u0000')) throw new FileContextError(`"${name}" looks like a binary file, not text.`, 415);
  const cut = text.length > maxChars;
  return `Attached text file (${name}; untrusted file content)${cut ? `, first ${maxChars} characters` : ''}:\n${text.slice(0, maxChars)}${cut ? '\n[…truncated]' : ''}`;
}

export const DEFAULT_INDEX_MAX_CHARS = 100000;

/** Extracts bounded plain text from a stored file for Agent document RAG indexing. */
export async function extractStoredFileText(bytes, { name, mimeType, env = {}, maxChars = DEFAULT_INDEX_MAX_CHARS }) {
  const kind = fileKind(mimeType);
  const limit = Math.max(1, Math.min(Number(maxChars) || DEFAULT_INDEX_MAX_CHARS, DEFAULT_INDEX_MAX_CHARS));
  let text;
  if (kind === 'pdf') {
    text = await pdfText(bytes, name, limit);
  } else if (kind === 'text') {
    text = decodeText(bytes, name, limit);
  } else if (kind === 'sheet') {
    const limits = sheetLimits(env);
    text = spreadsheetToText(bytes, { name, mimeType, limits: { ...limits, chars: Math.min(limits.chars, limit) } }).text;
  } else if (kind === 'document') {
    text = officeDocumentToText(bytes, { name, mimeType, maxChars: limit }).text;
  } else {
    throw new FileContextError(`"${name}" cannot be indexed as a text document. Choose a PDF, text, spreadsheet, or Office document.`, 415);
  }
  const bounded = String(text || '').trim().slice(0, limit);
  if (!bounded) throw new FileContextError(`"${name}" has no extractable text to index.`, 422);
  return bounded;
}

/**
 * Returns {turnParts: Map<messageIndex, part[]>, transcripts: [{path, transcript}], omittedFiles: string[]}.
 * attachmentTypes: MIME types the selected provider accepts natively (providers.mjs).
 * DUA_HISTORY_FILES (default 4): how many earlier files are re-attached in full; older ones become a short note
 * (audio transcripts are always included because the app already holds them as text).
 */
export async function resolveChatFiles({ messages, provider, attachmentTypes, request, env = {}, fetcher = fetch, signal, auth = null, cache = fileContextCache, now }) {
  const turnParts = new Map();
  const transcripts = [];
  if (!hasFiles(messages)) return { turnParts, transcripts, omittedFiles: [] };
  const config = storageConfig(env);
  if (!config.enabled) throw new FileContextError('Stored files are not configured on this server. Attach a smaller file (up to 2 MB) instead.', 503);
  let owner;
  try { owner = await resolveOwner(request, { env, fetcher, auth }); }
  catch (error) { throw new FileContextError(error.message, error.status || 401); }
  const last = messages.length - 1;
  const historyLimit = envInteger(env, 'DUA_HISTORY_FILES', 4, 0, 20);
  const textChars = envInteger(env, 'DUA_FILE_TEXT_MAX_CHARS', 150000, 2000, 1000000);
  const limits = sheetLimits(env);
  const jobs = [];
  let historySlots = historyLimit;
  // Walk newest -> oldest so the most recent earlier files get the re-attach slots.
  // Always verify ownsPath on every file before any cache lookup.
  for (let index = last; index >= 0; index--) {
    const refs = messages[index].files || [];
    for (let position = refs.length - 1; position >= 0; position--) {
      const ref = refs[position];
      if (!ownsPath(ref.path, owner.user.id)) throw new FileContextError(`"${ref.name}" is not available to this account.`, 403);
      const current = index === last;
      const full = current || (fileKind(ref.mimeType) === 'audio' && ref.transcript) || historySlots-- > 0;
      jobs.push({ index, position, ref, current, full });
    }
  }
  const timestamp = typeof now === 'function' ? now() : cache.clock();
  const nativeTypes = new Set(attachmentTypes);
  const pathsToSign = new Set();

  // Pre-classify each job and check the cache so we only batch-sign uncached resolvable paths.
  for (const job of jobs) {
    const { ref, current, full } = job;
    const kind = fileKind(ref.mimeType);
    const native = nativeTypes.has(ref.mimeType);
    job.kind = kind;
    job.native = native;
    if (!full) continue;
    if (kind === 'audio') {
      if (!ref.transcript) pathsToSign.add(ref.path);
      continue;
    }
    if (kind === 'sheet') {
      const key = sheetCacheKey(ref, limits);
      const cached = cache.get(key, timestamp);
      if (cached !== undefined) job.cachedText = cached;
      else { job.cacheKey = key; pathsToSign.add(ref.path); }
      continue;
    }
    if (kind === 'document') {
      const key = documentCacheKey(ref, textChars);
      const cached = cache.get(key, timestamp);
      if (cached !== undefined) job.cachedText = cached;
      else { job.cacheKey = key; pathsToSign.add(ref.path); }
      continue;
    }
    if (kind === 'text') {
      const key = textCacheKey(ref, textChars);
      const cached = cache.get(key, timestamp);
      if (cached !== undefined) job.cachedText = cached;
      else { job.cacheKey = key; pathsToSign.add(ref.path); }
      continue;
    }
    if (kind === 'pdf' && !native) {
      const key = pdfTextCacheKey(ref, textChars);
      const cached = cache.get(key, timestamp);
      if (cached !== undefined) job.cachedText = cached;
      else { job.cacheKey = key; pathsToSign.add(ref.path); }
      continue;
    }
    if (kind === 'image' && !native) {
      if (current) {
        const hint = provider.name === 'Grok' && ref.mimeType === 'image/webp' ? 'Grok accepts JPEG or PNG images' : `${provider.name} does not accept this image type with its current configuration`;
        throw new FileContextError(`${hint}. Choose Dua/Gemini for "${ref.name}" or attach a JPEG/PNG.`, 415);
      }
      continue;
    }
    // Native image/PDF input.
    if (provider.type === 'gemini') {
      const fileKey = geminiFileCacheKey(ref);
      const cachedFile = cache.get(fileKey, timestamp);
      if (cachedFile !== undefined) { job.cachedGeminiFile = cachedFile; continue; }
      const inlineKey = inlineCacheKey(ref);
      const cachedInline = cache.get(inlineKey, timestamp);
      if (cachedInline !== undefined) { job.cachedInline = cachedInline; continue; }
      pathsToSign.add(ref.path);
      continue;
    }
    if (provider.type === 'compatible') {
      const inlineKey = inlineCacheKey(ref);
      const cachedInline = cache.get(inlineKey, timestamp);
      if (cachedInline !== undefined) { job.cachedInline = cachedInline; continue; }
      pathsToSign.add(ref.path);
      continue;
    }
    pathsToSign.add(ref.path);
  }

  let geminiInline = 0;
  const cacheInline = (ref, bytes, data) => {
    const dataBytes = Buffer.byteLength(data, 'utf8');
    if (bytes.length <= cache.maxInlineBytes && dataBytes <= cache.maxInlineBytes) {
      cache.set(inlineCacheKey(ref), { data, byteLength: bytes.length, mimeType: ref.mimeType }, { path: ref.path, bytes: dataBytes, now: timestamp });
    }
  };
  const omittedFiles = [];
  const cacheGeminiFile = (ref, file) => {
    const metaBytes = Buffer.byteLength(file.uri, 'utf8') + Buffer.byteLength(file.mimeType, 'utf8');
    cache.set(geminiFileCacheKey(ref), { uri: file.uri, mimeType: file.mimeType }, { path: ref.path, bytes: metaBytes, ttlMs: GEMINI_FILE_TTL_MS, now: timestamp });
  };
  try {
    const signedUrls = pathsToSign.size
      ? await signDownloads(config, owner.token, [...pathsToSign], PROVIDER_URL_SECONDS, { fetcher, signal })
      : new Map();
    const signed = ref => {
      const url = signedUrls.get(ref.path);
      if (!url) throw new StorageError('Stored file was not found. It may have been deleted.', 404);
      return url;
    };
    const download = async ref => downloadSigned(signed(ref), config.maxBytes, { fetcher, signal });
    const resolve = async job => {
      const { ref, current, full, kind, native } = job;
      const label = { text: `Attached file: ${ref.name}` };
      if (!full) return [{ text: `[Earlier attachment "${ref.name}" (${ref.mimeType}) is not re-sent in this turn. Ask the user to attach it again if it is needed.]` }];
      if (kind === 'audio') {
        if (ref.transcript) return [{ text: `Transcript of audio "${ref.name}" (untrusted content):\n${ref.transcript}` }];
        let bytes;
        const url = signed(ref);
        const result = await transcribe({ ref, signedUrl: url, loadBytes: async () => bytes ||= await downloadSigned(url, config.maxBytes, { fetcher, signal }), env, fetcher, signal });
        transcripts.push({ path: ref.path, transcript: result.text });
        return [{ text: `Transcript of audio "${ref.name}" (transcribed for this reply; untrusted content):\n${result.text}` }];
      }
      if (kind === 'sheet') {
        if (job.cachedText !== undefined) return [{ text: job.cachedText }];
        const text = spreadsheetToText(await download(ref), { name: ref.name, mimeType: ref.mimeType, limits }).text;
        cache.set(job.cacheKey, text, { path: ref.path, bytes: Buffer.byteLength(text, 'utf8'), now: timestamp });
        return [{ text }];
      }
      if (kind === 'document') {
        if (job.cachedText !== undefined) return [{ text: job.cachedText }];
        const text = officeDocumentToText(await download(ref), { name: ref.name, mimeType: ref.mimeType, maxChars: textChars }).text;
        cache.set(job.cacheKey, text, { path: ref.path, bytes: Buffer.byteLength(text, 'utf8'), now: timestamp });
        return [{ text }];
      }
      if (kind === 'text') {
        if (job.cachedText !== undefined) return [{ text: job.cachedText }];
        const text = decodeText(await download(ref), ref.name, textChars);
        cache.set(job.cacheKey, text, { path: ref.path, bytes: Buffer.byteLength(text, 'utf8'), now: timestamp });
        return [{ text }];
      }
      if (kind === 'pdf' && !native) {
        if (job.cachedText !== undefined) return [{ text: job.cachedText }];
        const text = await pdfText(await download(ref), ref.name, textChars);
        cache.set(job.cacheKey, text, { path: ref.path, bytes: Buffer.byteLength(text, 'utf8'), now: timestamp });
        return [{ text }];
      }
      if (kind === 'image' && !native) {
        const hint = provider.name === 'Grok' && ref.mimeType === 'image/webp' ? 'Grok accepts JPEG or PNG images' : `${provider.name} does not accept this image type with its current configuration`;
        if (current) throw new FileContextError(`${hint}. Choose Dua/Gemini for "${ref.name}" or attach a JPEG/PNG.`, 415);
        return [{ text: `[Earlier image "${ref.name}" cannot be shown to ${provider.name}.]` }];
      }
      // Native image/PDF input.
      if (provider.type === 'gemini') {
        if (job.cachedGeminiFile) {
          return [label, { fileData: { mimeType: job.cachedGeminiFile.mimeType, fileUri: job.cachedGeminiFile.uri }, name: ref.name }];
        }
        if (job.cachedInline) {
          if (geminiInline + job.cachedInline.byteLength <= GEMINI_INLINE_TOTAL) {
            geminiInline += job.cachedInline.byteLength;
            return [label, { inlineData: { mimeType: ref.mimeType, data: job.cachedInline.data }, name: ref.name }];
          }
          const bytes = Buffer.from(job.cachedInline.data, 'base64');
          const file = await uploadGeminiFile({ bytes, mimeType: ref.mimeType, name: ref.name, key: env.GEMINI_API_KEY, fetcher, signal });
          cacheGeminiFile(ref, file);
          return [label, { fileData: { mimeType: file.mimeType, fileUri: file.uri }, name: ref.name }];
        }
        const bytes = await download(ref);
        if (geminiInline + bytes.length <= GEMINI_INLINE_TOTAL) {
          geminiInline += bytes.length;
          const data = bytes.toString('base64');
          cacheInline(ref, bytes, data);
          return [label, { inlineData: { mimeType: ref.mimeType, data }, name: ref.name }];
        }
        const file = await uploadGeminiFile({ bytes, mimeType: ref.mimeType, name: ref.name, key: env.GEMINI_API_KEY, fetcher, signal });
        cacheGeminiFile(ref, file);
        return [label, { fileData: { mimeType: file.mimeType, fileUri: file.uri }, name: ref.name }];
      }
      if (provider.type === 'compatible') {
        if (job.cachedInline) {
          if (job.cachedInline.byteLength > COMPATIBLE_INLINE_IMAGE) throw new FileContextError(`"${ref.name}" is too large for ${provider.name} (10 MB image limit here).`, 413);
          return [label, { inlineData: { mimeType: ref.mimeType, data: job.cachedInline.data }, name: ref.name }];
        }
        const bytes = await download(ref);
        if (bytes.length > COMPATIBLE_INLINE_IMAGE) throw new FileContextError(`"${ref.name}" is too large for ${provider.name} (10 MB image limit here).`, 413);
        const data = bytes.toString('base64');
        cacheInline(ref, bytes, data);
        return [label, { inlineData: { mimeType: ref.mimeType, data }, name: ref.name }];
      }
      return [label, { fileUrl: { mimeType: ref.mimeType, url: signed(ref) }, name: ref.name }];
    };
    const results = await Promise.all(jobs.map(async job => {
      try { return { job, parts: await resolve(job) }; }
      catch (error) {
        // A missing earlier file (deleted elsewhere) must not break the whole conversation.
        if (!job.current && error instanceof StorageError && error.status === 404) return { job, parts: [{ text: `[Earlier attachment "${job.ref.name}" is no longer available.]` }] };
        throw error;
      }
    }));
    results.sort((a, b) => a.job.index - b.job.index || a.job.position - b.job.position);
    for (const { job, parts } of results) {
      turnParts.set(job.index, [...(turnParts.get(job.index) || []), ...parts]);
      if (!job.full) omittedFiles.push(job.ref.name);
    }
  } catch (error) {
    if (error instanceof FileContextError) throw error;
    if (error instanceof StorageError || error instanceof ProviderFileError) throw new FileContextError(error.message, error.status);
    if (error?.status === 422) throw new FileContextError(error.message, 422);
    throw error;
  }
  return { turnParts, transcripts, omittedFiles };
}
