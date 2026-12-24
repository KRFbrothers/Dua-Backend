// Focused HTTP sub-handler for /api/skills and /api/skills/:id CRUD.
import {
  OFFICIAL_AGENT_ID,
  SKILL_COLUMNS,
  SKILL_SUMMARY_COLUMNS,
  SLUG_REGEX,
  isObject,
  noStore,
  ok,
  parseListLimit,
  parseSummaryFields,
  presentSkill,
  readBody,
  upstreamFailure,
} from './agent-shared.mjs';

export async function handleSkillRoutes(request, { url = new URL(request.url), parts, sub, db, rowsOf, ownerFilter, owner, starters, starterMap }) {
  // GET /api/skills
  if (parts.length === 2 && request.method === 'GET') {
    const parsedLimit = parseListLimit(url.searchParams.get('limit'));
    if (parsedLimit.error) return noStore(parsedLimit.error, 400);
    const parsedFields = parseSummaryFields(url.searchParams.get('fields'));
    if (parsedFields.error) return noStore(parsedFields.error, 400);

    const selectColumns = parsedFields.summary ? SKILL_SUMMARY_COLUMNS : SKILL_COLUMNS;
    const response = await db('dua_agent_skills', `?select=${selectColumns}&${ownerFilter}&order=updated_at.desc,id.asc&limit=${parsedLimit.value}`, { method: 'GET' });
    if (!response.ok) return upstreamFailure(response.status, 'Skills');
    const rows = await rowsOf(response);
    if (!rows) return noStore('Skills returned an invalid list.', 502);

    const overrideMap = new Map(rows.map(r => [r.id, r]));
    const mergedStarters = starters.map(starter => {
      const override = overrideMap.get(starter.id);
      const item = !override
        ? { ...starter, agentId: OFFICIAL_AGENT_ID, enabled: true, isStarter: true, createdAt: null, updatedAt: null }
        : {
            id: starter.id,
            agentId: override.agent_id || OFFICIAL_AGENT_ID,
            title: override.title || starter.title,
            summary: override.summary !== undefined ? override.summary : starter.summary,
            body: override.body !== undefined ? override.body : starter.body,
            enabled: override.enabled !== false,
            isStarter: true,
            createdAt: override.created_at,
            updatedAt: override.updated_at,
          };
      if (parsedFields.summary) {
        const { body: _body, ...rest } = item;
        return rest;
      }
      return item;
    });

    const customSkills = rows
      .filter(r => !starterMap.has(r.id))
      .map(r => presentSkill(r, false, { summary: parsedFields.summary }));
    return ok({ skills: [...mergedStarters, ...customSkills] });
  }

  // POST /api/skills
  if (parts.length === 2 && request.method === 'POST') {
    const { data, response: invalid } = await readBody(request);
    if (invalid) return invalid;
    if (!isObject(data)) return noStore('Invalid request.', 400);

    const title = typeof data.title === 'string' ? data.title.trim() : '';
    if (!title || title.length > 100) return noStore('Invalid title.', 400);

    let id = typeof data.id === 'string' ? data.id.trim().toLowerCase() : '';
    if (!id) id = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || crypto.randomUUID();
    if (!SLUG_REGEX.test(id)) return noStore('Invalid id.', 400);
    if (starterMap.has(id)) return noStore('That skill id is a starter skill. Use PUT to customize it.', 409);

    const summary = typeof data.summary === 'string' ? data.summary.trim() : '';
    if (summary.length > 500) return noStore('Invalid summary.', 400);

    const body = typeof data.body === 'string' ? data.body : '';
    if (body.length > 50000) return noStore('Invalid body.', 400);

    const agentId = typeof data.agentId === 'string' && SLUG_REGEX.test(data.agentId.trim()) ? data.agentId.trim() : OFFICIAL_AGENT_ID;
    const enabled = data.enabled !== false;
    const now = new Date().toISOString();
    const row = {
      id,
      owner_id: owner.user.id,
      agent_id: agentId,
      title,
      summary,
      body,
      enabled,
      created_at: now,
      updated_at: now,
    };

    const response = await db('dua_agent_skills', '?select=*', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(row),
    });
    if (!response.ok) return upstreamFailure(response.status, 'Skills');
    const stored = (await rowsOf(response))?.[0];
    if (!stored) return noStore('Skills did not confirm the save.', 502);
    return ok({ skill: presentSkill(stored, false) }, 201);
  }

  const id = sub.toLowerCase();
  if (!SLUG_REGEX.test(id)) return noStore('Not found.', 404);
  const isStarter = starterMap.has(id);

  // GET /api/skills/:id
  if (request.method === 'GET') {
    const response = await db('dua_agent_skills', `?select=*&id=eq.${encodeURIComponent(id)}&${ownerFilter}&limit=1`, { method: 'GET' });
    if (!response.ok) return upstreamFailure(response.status, 'Skills');
    const stored = (await rowsOf(response))?.[0];
    if (!stored) {
      if (isStarter) {
        const starter = starterMap.get(id);
        return ok({ skill: { ...starter, agentId: OFFICIAL_AGENT_ID, enabled: true, isStarter: true, createdAt: null, updatedAt: null } });
      }
      return noStore('That skill was not found.', 404);
    }
    return ok({ skill: presentSkill(stored, isStarter) });
  }

  // PUT /api/skills/:id
  if (request.method === 'PUT') {
    const { data, response: invalid } = await readBody(request);
    if (invalid) return invalid;
    if (!isObject(data)) return noStore('Invalid request.', 400);

    const now = new Date().toISOString();
    const patch = { updated_at: now };

    if (data.title !== undefined) {
      const title = typeof data.title === 'string' ? data.title.trim() : '';
      if (!title || title.length > 100) return noStore('Invalid title.', 400);
      patch.title = title;
    }
    if (data.summary !== undefined) {
      const summary = typeof data.summary === 'string' ? data.summary.trim() : '';
      if (summary.length > 500) return noStore('Invalid summary.', 400);
      patch.summary = summary;
    }
    if (data.body !== undefined) {
      const body = typeof data.body === 'string' ? data.body : '';
      if (body.length > 50000) return noStore('Invalid body.', 400);
      patch.body = body;
    }
    if (data.enabled !== undefined) {
      if (typeof data.enabled !== 'boolean') return noStore('Invalid enabled.', 400);
      patch.enabled = data.enabled;
    }
    if (data.agentId !== undefined) {
      const agentId = typeof data.agentId === 'string' ? data.agentId.trim() : '';
      if (!SLUG_REGEX.test(agentId)) return noStore('Invalid agentId.', 400);
      patch.agent_id = agentId;
    }

    if (isStarter) {
      const starter = starterMap.get(id);
      const upsertRow = {
        id,
        owner_id: owner.user.id,
        agent_id: patch.agent_id || OFFICIAL_AGENT_ID,
        title: patch.title || starter.title,
        summary: patch.summary !== undefined ? patch.summary : starter.summary,
        body: patch.body !== undefined ? patch.body : starter.body,
        enabled: patch.enabled !== undefined ? patch.enabled : true,
        updated_at: now,
      };
      const response = await db('dua_agent_skills', '?select=*&on_conflict=id,owner_id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify(upsertRow),
      });
      if (!response.ok) return upstreamFailure(response.status, 'Skills');
      const stored = (await rowsOf(response))?.[0];
      return ok({ skill: presentSkill(stored || upsertRow, true) });
    }

    const response = await db('dua_agent_skills', `?select=*&id=eq.${encodeURIComponent(id)}&${ownerFilter}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(patch),
    });
    if (!response.ok) return upstreamFailure(response.status, 'Skills');
    const rows = await rowsOf(response);
    if (!rows || !rows.length) return noStore('That skill was not found.', 404);
    return ok({ skill: presentSkill(rows[0], false) });
  }

  // DELETE /api/skills/:id
  if (isStarter) return noStore('Starter skills cannot be deleted. You can disable them instead.', 400);
  const response = await db('dua_agent_skills', `?id=eq.${encodeURIComponent(id)}&${ownerFilter}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=representation' },
  });
  if (!response.ok) return upstreamFailure(response.status, 'Skills');
  const removed = await rowsOf(response);
  if (!removed || !removed.length) return noStore('That skill was not found.', 404);
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
