// Focused HTTP sub-handler for /api/agents and /api/agents/:id CRUD.
// Enforces isDuaAiOwner at entry for official Dua AI customization and team agent creation/sharing.
import {
  AGENT_COLUMNS,
  AGENT_KINDS,
  AGENT_SUMMARY_COLUMNS,
  MODES,
  OFFICIAL_AGENTS,
  SLUG_REGEX,
  TEAM_AGENT_EDIT_ERROR,
  isDuaAiOwner,
  isObject,
  isTeamAgentId,
  noStore,
  ok,
  parseAgentAvatar,
  parseListLimit,
  parseSummaryFields,
  presentAgent,
  readBody,
  upstreamFailure,
} from './agent-shared.mjs';

export async function handleAgentRoutes(request, { url = new URL(request.url), parts, sub, db, rowsOf, ownerFilter, owner, env, fetcher }) {
  // Entry-point owner gate: determines Dua AI official editability and team-agent creation/sharing rights.
  const duaOwner = isDuaAiOwner(owner.user.id, env);

  // GET /api/agents
  if (parts.length === 2 && request.method === 'GET') {
    const parsedLimit = parseListLimit(url.searchParams.get('limit'));
    if (parsedLimit.error) return noStore(parsedLimit.error, 400);
    const parsedFields = parseSummaryFields(url.searchParams.get('fields'));
    if (parsedFields.error) return noStore(parsedFields.error, 400);

    const selectColumns = parsedFields.summary ? AGENT_SUMMARY_COLUMNS : AGENT_COLUMNS;
    const response = await db('dua_agents', `?select=${selectColumns}&${ownerFilter}&order=pinned.desc,updated_at.desc,id.asc&limit=${parsedLimit.value}`, { method: 'GET' });
    if (!response.ok) return upstreamFailure(response.status, 'Agents');
    const rows = await rowsOf(response);
    if (!rows) return noStore('Agents returned an invalid list.', 502);

    const customMap = new Map(rows.map(r => [r.id, r]));
    const mergedOfficial = OFFICIAL_AGENTS.map(official => {
      // Only the Dua AI owner's own row customizes Dua AI; anyone else sees the default.
      const custom = duaOwner ? customMap.get(official.id) : null;
      const item = !custom
        ? { ...official, editable: duaOwner, createdAt: null, updatedAt: null }
        : {
            ...official,
            editable: duaOwner,
            name: custom.name || official.name,
            description: custom.description || official.description,
            systemPrompt: custom.system_prompt || '',
            model: custom.model ?? null,
            avatar: custom.avatar || null,
            createdAt: custom.created_at,
            updatedAt: custom.updated_at,
          };
      if (parsedFields.summary) {
        const { systemPrompt: _systemPrompt, ...rest } = item;
        return rest;
      }
      return item;
    });

    const customAgents = rows
      .filter(r => !OFFICIAL_AGENTS.some(o => o.id === r.id))
      .map(r => presentAgent(r, { summary: parsedFields.summary }));
    return ok({ agents: [...mergedOfficial, ...customAgents] });
  }

  // POST /api/agents
  if (parts.length === 2 && request.method === 'POST') {
    const { data, response: invalid } = await readBody(request);
    if (invalid) return invalid;
    if (!isObject(data)) return noStore('Invalid request.', 400);

    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name || name.length > 100) return noStore('Invalid name.', 400);

    let id = typeof data.id === 'string' ? data.id.trim().toLowerCase() : '';
    if (!id) id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || crypto.randomUUID();
    if (!SLUG_REGEX.test(id)) return noStore('Invalid id.', 400);
    if (OFFICIAL_AGENTS.some(o => o.id === id)) return noStore('Cannot create an official agent id.', 400);

    const mode = typeof data.mode === 'string' ? data.mode.trim().toLowerCase() : 'auto';
    if (!MODES.has(mode)) return noStore('Invalid mode.', 400);

    const description = typeof data.description === 'string' ? data.description.trim() : '';
    if (description.length > 500) return noStore('Invalid description.', 400);

    const systemPrompt = typeof data.systemPrompt === 'string' ? data.systemPrompt : '';
    if (systemPrompt.length > 20000) return noStore('Invalid systemPrompt.', 400);

    const model = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : null;
    if (model && model.length > 120) return noStore('Invalid model.', 400);

    let kind = 'personal';
    if (data.kind !== undefined) {
      kind = typeof data.kind === 'string' ? data.kind.trim().toLowerCase() : '';
      if (!AGENT_KINDS.has(kind)) return noStore('Invalid kind.', 400);
    }
    if (kind === 'team' && !duaOwner) return noStore('Only the owner can create team agents.', 403);

    const avatar = data.avatar === undefined ? { value: null } : parseAgentAvatar(data.avatar);
    if (avatar.error) return noStore(avatar.error, 400);

    const pinned = data.pinned === true;
    const now = new Date().toISOString();
    const row = {
      id,
      owner_id: owner.user.id,
      name,
      description,
      mode,
      system_prompt: systemPrompt,
      model,
      pinned,
      is_official: false,
      ...(kind === 'team' ? { kind } : {}),
      ...(avatar.value ? { avatar: avatar.value } : {}),
      created_at: now,
      updated_at: now,
    };

    const response = await db('dua_agents', '?select=*', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(row),
    });
    if (!response.ok) return upstreamFailure(response.status, 'Agents');
    const stored = (await rowsOf(response))?.[0];
    if (!stored) return noStore('Agents did not confirm the save.', 502);
    return ok({ agent: presentAgent(stored) }, 201);
  }

  const id = sub.toLowerCase();
  if (!SLUG_REGEX.test(id)) return noStore('Not found.', 404);
  const isOfficial = OFFICIAL_AGENTS.some(o => o.id === id);

  // Entry gate for official agent /:id routes before any database read or body parse.
  if (isOfficial && !duaOwner) {
    if (request.method === 'GET') {
      const official = OFFICIAL_AGENTS.find(o => o.id === id);
      return ok({ agent: { ...official, editable: false, createdAt: null, updatedAt: null } });
    }
    if (request.method === 'PUT') return noStore('Only the Dua AI owner can edit Dua AI.', 403);
  }

  // GET /api/agents/:id
  if (request.method === 'GET') {
    const response = await db('dua_agents', `?select=*&id=eq.${encodeURIComponent(id)}&${ownerFilter}&limit=1`, { method: 'GET' });
    if (!response.ok) return upstreamFailure(response.status, 'Agents');
    const stored = (await rowsOf(response))?.[0];
    if (!stored) {
      if (isOfficial) {
        const official = OFFICIAL_AGENTS.find(o => o.id === id);
        return ok({ agent: { ...official, editable: true, createdAt: null, updatedAt: null } });
      }
      return noStore('That agent was not found.', 404);
    }
    return ok({ agent: isOfficial ? { ...presentAgent(stored), editable: true } : presentAgent(stored) });
  }

  // PUT /api/agents/:id
  if (request.method === 'PUT') {
    const { data, response: invalid } = await readBody(request);
    if (invalid) return invalid;
    if (!isObject(data)) return noStore('Invalid request.', 400);

    const now = new Date().toISOString();
    const patch = { updated_at: now };

    if (data.name !== undefined) {
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      if (!name || name.length > 100) return noStore('Invalid name.', 400);
      patch.name = name;
    }
    if (data.description !== undefined) {
      const desc = typeof data.description === 'string' ? data.description.trim() : '';
      if (desc.length > 500) return noStore('Invalid description.', 400);
      patch.description = desc;
    }
    if (data.systemPrompt !== undefined) {
      const prompt = typeof data.systemPrompt === 'string' ? data.systemPrompt : '';
      if (prompt.length > 20000) return noStore('Invalid systemPrompt.', 400);
      patch.system_prompt = prompt;
    }
    if (data.model !== undefined) {
      const model = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : null;
      if (model && model.length > 120) return noStore('Invalid model.', 400);
      patch.model = model;
    }
    if (data.avatar !== undefined) {
      const avatar = parseAgentAvatar(data.avatar);
      if (avatar.error) return noStore(avatar.error, 400);
      patch.avatar = avatar.value;
    }

    if (isOfficial) {
      const official = OFFICIAL_AGENTS.find(o => o.id === id);
      const upsertRow = {
        id,
        owner_id: owner.user.id,
        name: patch.name || official.name,
        description: patch.description !== undefined ? patch.description : official.description,
        mode: official.mode,
        system_prompt: patch.system_prompt !== undefined ? patch.system_prompt : '',
        model: patch.model !== undefined ? patch.model : null,
        pinned: true,
        is_official: true,
        ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
        updated_at: now,
      };
      const response = await db('dua_agents', '?select=*&on_conflict=id,owner_id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify(upsertRow),
      });
      if (!response.ok) return upstreamFailure(response.status, 'Agents');
      const stored = (await rowsOf(response))?.[0];
      return ok({ agent: { ...presentAgent(stored || upsertRow), editable: true } });
    }

    if (data.mode !== undefined) {
      const mode = typeof data.mode === 'string' ? data.mode.trim().toLowerCase() : '';
      if (!MODES.has(mode)) return noStore('Invalid mode.', 400);
      patch.mode = mode;
    }
    if (data.pinned !== undefined) {
      if (typeof data.pinned !== 'boolean') return noStore('Invalid pinned.', 400);
      patch.pinned = data.pinned;
    }
    if (data.kind !== undefined) {
      const kind = typeof data.kind === 'string' ? data.kind.trim().toLowerCase() : '';
      if (!AGENT_KINDS.has(kind)) return noStore('Invalid kind.', 400);
      if (duaOwner) patch.kind = kind;
      else if (kind === 'team') return noStore('Only the owner can create team agents.', 403);
    }

    const response = await db('dua_agents', `?select=*&id=eq.${encodeURIComponent(id)}&${ownerFilter}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(patch),
    });
    if (!response.ok) return upstreamFailure(response.status, 'Agents');
    const rows = await rowsOf(response);
    if (!rows || !rows.length) {
      if (await isTeamAgentId(id, { env, fetcher, signal: request.signal })) return noStore(TEAM_AGENT_EDIT_ERROR, 403);
      return noStore('That agent was not found.', 404);
    }
    return ok({ agent: presentAgent(rows[0]) });
  }

  // DELETE /api/agents/:id
  if (isOfficial) return noStore('Official agents cannot be deleted.', 400);
  const response = await db('dua_agents', `?id=eq.${encodeURIComponent(id)}&${ownerFilter}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=representation' },
  });
  if (!response.ok) return upstreamFailure(response.status, 'Agents');
  const removed = await rowsOf(response);
  if (!removed || !removed.length) {
    if (await isTeamAgentId(id, { env, fetcher, signal: request.signal })) return noStore(TEAM_AGENT_EDIT_ERROR, 403);
    return noStore('That agent was not found.', 404);
  }
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
