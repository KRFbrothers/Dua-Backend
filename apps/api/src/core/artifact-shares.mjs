// Step 6: share an artifact into a group and comment on it (migration 202612100001_dua_artifact_shares).
//
//   POST   /api/artifacts/:id/shares                 { conversationId }  -> 201 { share }
//   GET    /api/artifacts/:id/shares                 -> { shares: [{ conversationId, sharedAt }] }   (the owner's own)
//   DELETE /api/artifacts/:id/shares/:conversationId -> 204
//   GET    /api/conversations/:id/artifacts          -> { artifacts: [...] }   shared into that group
//   GET    /api/artifacts/:id/view?owner=<uuid>      -> { artifact, content }  a shared artifact and its latest text
//   GET    /api/artifacts/:id/comments?owner=<uuid>  -> { comments: [...] }
//   POST   /api/artifacts/:id/comments               { body, owner? }    -> 201 { comment }
//   DELETE /api/artifacts/:id/comments/:commentId?owner=<uuid> -> 204
// `owner` is the artifact owner's user id and defaults to the caller.
//
// AUTH and PRIVACY: every read and write uses the CALLER's token, so RLS decides who sees what:
// the owner, and people who own or are members of a conversation the artifact is shared into while
// the sharer is still in it. A member can read and comment, never rename, revise, reshare or delete
// someone else's artifact. The service role is used for one thing only: writing a notification row
// for the OTHER people (the group on a share, the artifact's owner on a comment), after the caller's
// own write has succeeded. Without SUPABASE_SERVICE_ROLE_KEY the share or comment still works and no
// notification is written.
import { readJsonLimited } from './limited-json.mjs';
import { resolveOwner, StorageError } from './storage.mjs';
import { memberStore, storeCall } from './members.mjs';
import { presentArtifact, UUID_REGEX } from './artifacts-memories.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const COMMENT_MAX = 2000;
const COMMENT_LIST_MAX = 200;
const noStore = (error, status) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
const ok = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

function failure(status) {
  if (status === 401) return noStore('Session expired. Sign in again.', 401);
  if (status === 403) return noStore('You are not in that group, or cannot share or comment on this artifact.', 403);
  if (status === 404) return noStore('Artifact sharing is not set up. Apply the 202612100001_dua_artifact_shares migration (see SUPABASE.md).', 503);
  if (status === 409) return noStore('That artifact or group was not found.', 404);
  if (status === 429) return noStore('Too many requests. Retry shortly.', 429);
  return noStore('Artifact sharing is temporarily unavailable. Retry.', 502);
}

/** A comment body: trimmed, 1 to COMMENT_MAX characters. null when unusable. */
export function commentBody(value) {
  if (typeof value !== 'string') return null;
  const body = value.trim();
  return body && body.length <= COMMENT_MAX ? body : null;
}

/** Which route a path is, or null: { kind, artifactId?, conversationId?, commentId? }. */
export function shareRoute(pathname) {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api') return null;
  if (parts[1] === 'conversations' && parts.length === 4 && parts[3] === 'artifacts') {
    return UUID_REGEX.test(parts[2]) ? { kind: 'group', conversationId: parts[2] } : { kind: 'bad' };
  }
  if (parts[1] !== 'artifacts' || parts.length < 4 || parts.length > 5 || !['shares', 'comments', 'view'].includes(parts[3])) return null;
  if (!ID.test(parts[2])) return { kind: 'bad' };
  const route = { kind: parts[3], artifactId: parts[2] };
  if (parts.length === 5) {
    if (parts[3] === 'view' || !UUID_REGEX.test(parts[4])) return { kind: 'bad' };
    if (parts[3] === 'shares') route.conversationId = parts[4];
    else route.commentId = parts[4];
  }
  return route;
}

const presentComment = (row, me) => ({
  id: row.id,
  authorId: row.author_id,
  body: row.body,
  createdAt: row.created_at,
  mine: row.author_id === me,
});

/** Notification rows for `recipients` (never the caller), written with the service role. Best effort. */
async function notify({ env, fetcher, recipients, me, title, body, data, conversationId = null }) {
  const store = memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher });
  const rows = [...new Set(recipients)].filter(id => id && id !== me && UUID_REGEX.test(id)).map(ownerId => ({
    owner_id: ownerId, conversation_id: conversationId, title: title.slice(0, 200), body: body.slice(0, 4000), data, status: 'pending',
  }));
  if (!store || rows.length === 0) return 0;
  try {
    const { response } = await storeCall(store, '/rest/v1/dua_notifications', { method: 'POST', body: rows, prefer: 'return=minimal' });
    return response.ok ? rows.length : 0;
  } catch {
    return 0;
  }
}

export async function handleArtifactShares(request, { env = process.env, fetcher = fetch } = {}) {
  const url = new URL(request.url);
  const route = shareRoute(url.pathname);
  if (!route || route.kind === 'bad') return noStore('Not found.', 404);
  const method = request.method;
  const allowed = {
    group: ['GET'],
    view: ['GET'],
    shares: route.conversationId ? ['DELETE'] : ['GET', 'POST'],
    comments: route.commentId ? ['DELETE'] : ['GET', 'POST'],
  }[route.kind];
  if (!allowed.includes(method)) return noStore('Method not allowed.', 405);

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: 'Artifacts', allowFriends: true });
  } catch (error) {
    return noStore(error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.', error.status || 503);
  }
  const me = owner.user.id;
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) return noStore('Artifacts storage is not configured.', 503);
  const rest = (path, init = {}) => fetcher(`${base}/rest/v1/${path}`, {
    redirect: 'error',
    ...init,
    headers: { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json', 'Content-Type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
  });
  const rows = async response => {
    const data = await response.json().catch(() => null);
    return Array.isArray(data) ? data : null;
  };
  const artifactOwner = url.searchParams.get('owner') || me;
  if (!UUID_REGEX.test(artifactOwner)) return noStore('Invalid owner.', 400);
  const artifactFilter = `owner_id=eq.${encodeURIComponent(artifactOwner)}&artifact_id=eq.${encodeURIComponent(route.artifactId || '')}`;

  try {
    if (route.kind === 'group') {
      const res = await rest(`dua_artifact_shares?select=owner_id,artifact_id,shared_at,dua_artifacts(*)&conversation_id=eq.${route.conversationId}&order=shared_at.desc&limit=200`);
      if (!res.ok) return failure(res.status);
      const list = await rows(res);
      if (!list) return noStore('Artifact sharing returned an invalid list.', 502);
      // An artifact the caller may no longer read (the sharer left) comes back without its row: skip it.
      return ok({
        artifacts: list.filter(row => row?.dua_artifacts).map(row => ({
          ...presentArtifact(row.dua_artifacts),
          ownerId: row.owner_id,
          mine: row.owner_id === me,
          sharedAt: row.shared_at,
        })),
      });
    }

    if (route.kind === 'view') {
      const res = await rest(`dua_artifacts?select=*&${artifactFilter}&limit=1`);
      if (!res.ok) return failure(res.status);
      const found = await rows(res);
      if (!found?.length) return noStore('That artifact was not found.', 404);
      const versions = await rest(`dua_artifact_versions?select=version_num,content&${artifactFilter}&order=version_num.desc&limit=1`);
      if (!versions.ok) return failure(versions.status);
      const latest = (await rows(versions))?.[0];
      return ok({
        artifact: { ...presentArtifact(found[0]), ownerId: artifactOwner, mine: artifactOwner === me },
        content: typeof latest?.content === 'string' ? latest.content : null,
        versionNum: Number(latest?.version_num) || null,
      });
    }

    if (route.kind === 'shares') {
      if (artifactOwner !== me) return noStore('Only the artifact owner manages its shares.', 403);
      if (method === 'GET') {
        const res = await rest(`dua_artifact_shares?select=conversation_id,shared_at&${artifactFilter}&order=shared_at.desc`);
        if (!res.ok) return failure(res.status);
        const list = await rows(res);
        if (!list) return noStore('Artifact sharing returned an invalid list.', 502);
        return ok({ shares: list.map(row => ({ conversationId: row.conversation_id, sharedAt: row.shared_at })) });
      }
      if (method === 'DELETE') {
        const res = await rest(`dua_artifact_shares?${artifactFilter}&conversation_id=eq.${route.conversationId}`, { method: 'DELETE', headers: { Prefer: 'return=representation' } });
        if (!res.ok) return failure(res.status);
        const gone = await rows(res);
        return gone?.length ? new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } }) : noStore('That share was not found.', 404);
      }
      let data;
      try { data = await readJsonLimited(request, 4096); } catch { return noStore('Invalid JSON body.', 400); }
      const conversationId = data?.conversationId;
      if (typeof conversationId !== 'string' || !UUID_REGEX.test(conversationId)) return noStore('Invalid conversationId.', 400);
      const art = await rest(`dua_artifacts?select=artifact_id,title,owner_id&${artifactFilter}&limit=1`);
      if (!art.ok) return failure(art.status);
      const artifact = (await rows(art))?.[0];
      if (!artifact || artifact.owner_id !== me) return noStore('That artifact was not found.', 404);
      const res = await rest('dua_artifact_shares?on_conflict=owner_id,artifact_id,conversation_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify({ owner_id: me, artifact_id: route.artifactId, conversation_id: conversationId }),
      });
      if (!res.ok) return failure(res.status);
      // Everyone else in the group: its owner and members, read with the caller's token (RLS lets a member read both).
      const [conv, members] = await Promise.all([
        rest(`dua_conversations?select=owner_id&id=eq.${conversationId}&limit=1`),
        rest(`dua_conversation_members?select=user_id&conversation_id=eq.${conversationId}&limit=100`),
      ]);
      const recipients = [
        ...((conv.ok ? await rows(conv) : null) || []).map(row => row.owner_id),
        ...((members.ok ? await rows(members) : null) || []).map(row => row.user_id),
      ];
      const notified = await notify({
        env, fetcher, recipients, me, conversationId,
        title: 'New artifact in your group',
        body: artifact.title,
        data: { type: 'artifact_share', artifactId: route.artifactId, ownerId: me, conversationId },
      });
      return ok({ share: { artifactId: route.artifactId, conversationId }, notified }, 201);
    }

    // comments
    if (method === 'GET') {
      const res = await rest(`dua_artifact_comments?select=id,author_id,body,created_at&${artifactFilter}&order=created_at.asc&limit=${COMMENT_LIST_MAX}`);
      if (!res.ok) return failure(res.status);
      const list = await rows(res);
      if (!list) return noStore('Comments returned an invalid list.', 502);
      return ok({ comments: list.map(row => presentComment(row, me)) });
    }
    if (method === 'DELETE') {
      const res = await rest(`dua_artifact_comments?id=eq.${route.commentId}&${artifactFilter}`, { method: 'DELETE', headers: { Prefer: 'return=representation' } });
      if (!res.ok) return failure(res.status);
      const gone = await rows(res);
      return gone?.length ? new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } }) : noStore('That comment was not found.', 404);
    }
    let data;
    try { data = await readJsonLimited(request, 16 * 1024); } catch { return noStore('Invalid JSON body.', 400); }
    const body = commentBody(data?.body);
    if (!body) return noStore('Invalid body.', 400);
    const postOwner = typeof data?.owner === 'string' ? data.owner : artifactOwner;
    if (!UUID_REGEX.test(postOwner)) return noStore('Invalid owner.', 400);
    const res = await rest('dua_artifact_comments', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ owner_id: postOwner, artifact_id: route.artifactId, author_id: me, body }),
    });
    if (!res.ok) return failure(res.status);
    const saved = (await rows(res))?.[0];
    if (!saved) return noStore('Comment returned an invalid row.', 502);
    await notify({
      env, fetcher, recipients: [postOwner], me,
      title: 'New comment on your artifact',
      body,
      data: { type: 'artifact_comment', artifactId: route.artifactId, ownerId: postOwner, commentId: saved.id },
    });
    return ok({ comment: presentComment(saved, me) }, 201);
  } catch {
    return noStore('Artifact sharing is temporarily unavailable. Retry.', 502);
  }
}
