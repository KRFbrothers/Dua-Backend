// Focused HTTP sub-handler for /api/artifacts/:id/{file,versions,edit,restore,revise}.
import { readJsonLimited } from './limited-json.mjs';
import { StorageError, storageConfig, signDownload } from './storage.mjs';
import { guardChatAccess } from './access-policy.mjs';
import { artifactPreview } from './artifact-autosave.mjs';
import {
  isInlineSvg,
  prepareSlidesHtml,
  prepareSvgContent,
  sanitizeSlidesHtml,
  sanitizeSvg,
  sanitizeWebsiteHtml,
  validateSlidesHtml,
} from './slides-html.mjs';
import { validateWebsiteHtml } from './website-html.mjs';
import { geminiModel, geminiUpstreamError } from './gemini.mjs';
import {
  LIVE,
  MAX_BODY,
  UUID_REGEX,
  noStore,
  ok,
  upstreamFailure,
} from './memory-safety.mjs';
import {
  artifactKind,
  generateWebsitePage,
  prepareWebsiteHtmlResult,
  WEBSITE_HTML_TOO_LARGE_ERROR,
  withAccessHeaders,
} from './artifact-website.mjs';

const ARTIFACT_EDIT_MAX_REQUEST = 256 * 1024;
const ARTIFACT_EDIT_MAX_CHARS = 200_000;
const ARTIFACT_VERSIONS_MAX = 50;
const FILE_URL_SECONDS = 600;
const HTML_REVISION_WCAG_RULES =
  'Preserve existing accessibility markup and apply WCAG 2.2 Level A and AA defaults to all new or edited HTML: ' +
  'keep a valid lang attribute on <html>; ' +
  'keep a concise, descriptive <title> in <head>; ' +
  'use semantic landmarks (<header>, <main>, <nav>, <section>, <footer>) and a logical heading hierarchy starting with one <h1> without skipped heading levels; ' +
  'maintain at least 4.5:1 color contrast for normal text and 3:1 for large text; ' +
  'define clear :focus-visible outlines on interactive controls without removing default focus indicators; ' +
  'and provide meaningful alt text for informative inline images or alt="" and aria-hidden="true" for decorative images and inline SVGs.';
const SLIDES_REVISION_MOTION_RULE =
  'Include a @media (prefers-reduced-motion: reduce) CSS rule that sets scroll-snap-type: none and disables smooth scrolling and transitions.';

export async function handleArtifactSubAction(request, { id, action, base, headers, db, owner, env, fetcher, presentArtifact }) {
  const artRes = await db(`?artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}${LIVE}&limit=1`, { method: 'GET' });
  if (!artRes.ok) return upstreamFailure(artRes.status);
  const artRows = await artRes.json().catch(() => []);
  if (!Array.isArray(artRows) || artRows.length === 0) return noStore('That item was not found.', 404);
  const currentArtifact = artRows[0];

  if (action === 'file') {
    if (!currentArtifact.file_path) return noStore('This artifact has no stored file.', 404);
    const storage = storageConfig(env);
    if (!storage.enabled) return noStore('File storage is not configured.', 503);
    try {
      const signed = await signDownload(storage, owner.token, currentArtifact.file_path, FILE_URL_SECONDS, { fetcher, signal: request.signal });
      return ok({ url: signed, mimeType: currentArtifact.mime_type, expiresIn: FILE_URL_SECONDS });
    } catch (error) {
      return noStore(error instanceof StorageError ? error.message : 'File storage is temporarily unavailable. Retry.', error.status || 502);
    }
  }

  if (action === 'versions' && request.method === 'GET') {
    const vRes = await fetcher(`${base}/rest/v1/dua_artifact_versions?select=id,artifact_id,version_num,content,prompt_note,created_at&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}&order=version_num.desc&limit=${ARTIFACT_VERSIONS_MAX}`, {
      method: 'GET', headers, redirect: 'error', signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    });
    if (!vRes.ok) return upstreamFailure(vRes.status);
    const vRows = await vRes.json().catch(() => []);
    if (!Array.isArray(vRows)) return noStore('Artifact versions returned an invalid list.', 502);
    const kind = artifactKind(currentArtifact);
    const sanitizeRead = content => {
      const text = String(content || '');
      if (kind === 'website') return sanitizeWebsiteHtml(text);
      if (kind === 'slides') return sanitizeSlidesHtml(text);
      if (kind === 'image' && isInlineSvg(text)) return sanitizeSvg(text);
      return text;
    };
    return ok({
      versions: vRows.map(r => ({
        id: r.id, artifactId: r.artifact_id, versionNum: r.version_num,
        content: sanitizeRead(r.content), promptNote: r.prompt_note, createdAt: r.created_at,
      })),
    });
  }

  const saveArtifactVersion = async (contentText, promptNoteText) => {
    const kind = artifactKind(currentArtifact);
    if (kind === 'website') {
      const prepared = prepareWebsiteHtmlResult(contentText, { title: currentArtifact.title });
      if (prepared.oversized) return { errorResponse: noStore(WEBSITE_HTML_TOO_LARGE_ERROR, 413) };
      contentText = prepared.html;
      if (!contentText) return { errorResponse: noStore('This page could not be saved.', 400) };
    } else if (kind === 'slides') {
      contentText = prepareSlidesHtml(contentText, { title: currentArtifact.title });
      if (!contentText) return { errorResponse: noStore('This slides deck could not be saved.', 400) };
    } else if (kind === 'image' && isInlineSvg(contentText)) {
      contentText = prepareSvgContent(contentText);
      if (!contentText) return { errorResponse: noStore('This image could not be saved.', 400) };
    }
    const versionUrl = `${base}/rest/v1/dua_artifact_versions?select=version_num&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}&order=version_num.desc&limit=1`;
    const insertNextVersion = async () => {
      const freshRes = await fetcher(versionUrl, {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
      });
      const freshRows = freshRes.ok ? await freshRes.json().catch(() => []) : [];
      const freshVersion = Array.isArray(freshRows) && freshRows.length > 0 ? Number(freshRows[0].version_num) || 0 : 0;
      return fetcher(`${base}/rest/v1/dua_artifact_versions`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({
          artifact_id: id, owner_id: owner.user.id, version_num: freshVersion + 1,
          content: contentText, prompt_note: promptNoteText,
        }),
        redirect: 'error',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
      });
    };
    let saveVRes = await insertNextVersion();
    if (saveVRes.status === 409) saveVRes = await insertNextVersion();
    if (saveVRes.status === 409) return { errorResponse: noStore('Failed to save artifact version.', 409) };
    if (!saveVRes.ok) return { errorResponse: upstreamFailure(saveVRes.status) };
    const savedV = (await saveVRes.json().catch(() => []))?.[0] || null;
    if (!savedV) return { errorResponse: noStore('Failed to save artifact version.', 502) };

    const patchArtRes = await db(`?artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({
        updated_at_ms: Date.now(),
        size_bytes: Buffer.byteLength(contentText, 'utf8'),
        preview: artifactPreview(contentText) || null,
      }),
    });
    const updatedArt = (await patchArtRes.json().catch(() => []))?.[0] || currentArtifact;
    return {
      body: {
        artifact: presentArtifact(updatedArt),
        version: {
          id: savedV.id, artifactId: savedV.artifact_id, versionNum: savedV.version_num,
          content: savedV.content, promptNote: savedV.prompt_note, createdAt: savedV.created_at,
        },
      },
    };
  };

  if (action === 'edit' && request.method === 'POST') {
    let data;
    try { data = await readJsonLimited(request, ARTIFACT_EDIT_MAX_REQUEST); }
    catch (error) { return noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return noStore('Invalid request.', 400);
    const contentText = typeof data.content === 'string' ? data.content : '';
    if (!contentText.trim() || contentText.length > ARTIFACT_EDIT_MAX_CHARS) return noStore('Invalid content.', 400);
    const rawNote = typeof data.promptNote === 'string' ? data.promptNote.trim().slice(0, 200) : '';
    const saved = await saveArtifactVersion(contentText, rawNote || 'Manual edit');
    if (saved.errorResponse) return saved.errorResponse;
    return ok(saved.body, 201);
  }

  if (action === 'restore' && request.method === 'POST') {
    let data;
    try { data = await readJsonLimited(request, MAX_BODY); }
    catch (error) { return noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return noStore('Invalid request.', 400);
    const rawVid = data.versionId;
    const trimmedVid = typeof rawVid === 'string' ? rawVid.trim() : '';
    const vidFilter = UUID_REGEX.test(trimmedVid)
      ? encodeURIComponent(trimmedVid.toLowerCase())
      : (typeof rawVid === 'number' && Number.isSafeInteger(rawVid) && rawVid >= 1)
        ? String(rawVid)
        : (/^[1-9]\d{0,15}$/.test(trimmedVid) ? trimmedVid : '');
    if (!vidFilter) return noStore('Invalid versionId.', 400);
    const vRes = await fetcher(`${base}/rest/v1/dua_artifact_versions?select=id,artifact_id,version_num,content&id=eq.${vidFilter}&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}&limit=1`, {
      method: 'GET', headers, redirect: 'error', signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    });
    if (!vRes.ok) return upstreamFailure(vRes.status);
    const vRows = await vRes.json().catch(() => []);
    if (!Array.isArray(vRows) || vRows.length === 0) return noStore('That version was not found.', 404);
    const targetVersion = vRows[0];
    const saved = await saveArtifactVersion(String(targetVersion.content || ''), `Restored v${targetVersion.version_num}`);
    if (saved.errorResponse) return saved.errorResponse;
    return ok(saved.body, 201);
  }

  if (action === 'revise' && request.method === 'POST') {
    let data;
    try { data = await readJsonLimited(request, MAX_BODY); }
    catch (error) { return noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return noStore('Invalid request.', 400);
    const instruction = typeof data.instruction === 'string' ? data.instruction.trim() : '';
    if (!instruction || instruction.length > 5000) return noStore('Invalid instruction.', 400);

    const latestRes = await fetcher(`${base}/rest/v1/dua_artifact_versions?select=version_num,content&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}&order=version_num.desc&limit=1`, {
      method: 'GET', headers, redirect: 'error', signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    });
    const latestRows = latestRes.ok ? await latestRes.json().catch(() => []) : [];
    const latestRow = Array.isArray(latestRows) && latestRows.length > 0 ? latestRows[0] : null;
    const currentContent = latestRow ? latestRow.content : `${currentArtifact.title}\n${currentArtifact.url || ''}`;
    const kind = artifactKind(currentArtifact);

    if ((kind === 'website' || kind === 'slides') && !latestRow) {
      const access = await guardChatAccess(request, { env, fetcher, auth: owner });
      if (!access.allowed) return access.response;
      const page = await generateWebsitePage(instruction, owner.token, {
        env, fetcher, signal: request.signal, incoming: request.headers, kind, title: currentArtifact.title,
      });
      if (page.error) return page.error;
      const saved = await saveArtifactVersion(page.html, instruction);
      if (saved.errorResponse) return saved.errorResponse;
      return withAccessHeaders(ok(saved.body, 201), access);
    }

    if (!env.GEMINI_API_KEY) return noStore('AI revision is not configured on this server.', 503);
    const access = await guardChatAccess(request, { env, fetcher, auth: owner });
    if (!access.allowed) return access.response;

    let revisedContent = '';
    const model = geminiModel(env);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const sizeBudget = kind === 'website' || kind === 'slides'
      ? ' Keep the complete HTML document under 100 KB (UTF-8 bytes) so it is not rejected.'
      : '';
    const htmlGuidance = (kind === 'website' || kind === 'slides')
      ? `\n\n${HTML_REVISION_WCAG_RULES}${kind === 'slides' ? ` ${SLIDES_REVISION_MOTION_RULE}` : ''}`
      : '';
    const prompt = `You are an AI artifact editor in a collaborative studio.\n\nCurrent Content:\n${currentContent}\n\nRevision Instruction: ${instruction}\n\nGenerate the complete revised content for this artifact.${sizeBudget} Return ONLY the revised content without any introductory or conversational remarks.${htmlGuidance}`;
    const reviseSignal = AbortSignal.any([request.signal, AbortSignal.timeout(30000)]);
    const isAbortError = error => error?.name === 'TimeoutError' || error?.name === 'AbortError' || reviseSignal.aborted;
    let geminiRes;
    try {
      geminiRes = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 8192, temperature: 0.3 },
        }),
        signal: reviseSignal,
      });
    } catch (error) {
      if (isAbortError(error)) return withAccessHeaders(noStore('Artifact revision timed out. Retry.', 504), access);
      return withAccessHeaders(noStore('Artifact revision failed. Retry.', 502), access);
    }
    if (!geminiRes.ok) {
      try {
        return withAccessHeaders(await geminiUpstreamError(geminiRes, reviseSignal), access);
      } catch (error) {
        if (isAbortError(error)) return withAccessHeaders(noStore('Artifact revision timed out. Retry.', 504), access);
        return withAccessHeaders(noStore('Artifact revision failed. Retry.', 502), access);
      }
    }
    let gJson;
    try {
      gJson = await geminiRes.json();
    } catch (error) {
      if (isAbortError(error)) return withAccessHeaders(noStore('Artifact revision timed out. Retry.', 504), access);
      return withAccessHeaders(noStore('Artifact revision failed. Retry.', 502), access);
    }
    revisedContent = gJson?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!revisedContent.trim()) return withAccessHeaders(noStore('Artifact revision failed. Retry.', 502), access);
    if (kind === 'website') {
      const validated = validateWebsiteHtml(revisedContent, { title: currentArtifact.title });
      if (validated.oversized) return withAccessHeaders(noStore(validated.error, 502), access);
      if (!validated.html) return withAccessHeaders(noStore(validated.error, 422), access);
      revisedContent = validated.html;
    }
    if (kind === 'slides') {
      const validated = validateSlidesHtml(revisedContent, { title: currentArtifact.title });
      if (!validated.html) return withAccessHeaders(noStore(validated.error, 422), access);
      revisedContent = validated.html;
    }
    if (kind === 'image' && isInlineSvg(revisedContent)) {
      revisedContent = prepareSvgContent(revisedContent);
      if (!revisedContent) return withAccessHeaders(noStore('Artifact revision failed. Retry.', 502), access);
    }

    const saved = await saveArtifactVersion(revisedContent, instruction);
    if (saved.errorResponse) return saved.errorResponse;
    return withAccessHeaders(ok(saved.body, 201), access);
  }

  return noStore('Not found.', 404);
}
