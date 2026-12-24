// Focused HTTP sub-handler for /api/agents/:id/instructions* routes.
// Enforces isAiOwner at entry for official Dua AI instructions before any database read.
import { isAiOwner } from './account.mjs';
import {
  DUA_AI_INSTRUCTIONS_OWNER_ONLY_ERROR,
  INSTRUCTION_COLUMNS,
  OFFICIAL_AGENTS,
  SLUG_REGEX,
  UUID_REGEX,
  isObject,
  noStore,
  ok,
  parseListLimit,
  presentInstruction,
  readBody,
  upstreamFailure,
  verifyOwnedAgent,
} from './agent-shared.mjs';

export async function handleAgentInstructionsRoutes(request, { url = new URL(request.url), parts, sub, db, rowsOf, ownerFilter, owner, env, fetcher }) {
  const agentId = sub.toLowerCase();
  if (!SLUG_REGEX.test(agentId)) return noStore('Not found.', 404);
  const isOfficial = OFFICIAL_AGENTS.some(o => o.id === agentId);

  // Entry-point owner guard: Dua AI is 100% owner-only (AGENTS.md rule 4.8). Checked before any DB read.
  if (isOfficial && !isAiOwner(owner.user, env)) {
    return noStore(DUA_AI_INSTRUCTIONS_OWNER_ONLY_ERROR, 403);
  }
  const isList = parts.length === 4 && request.method === 'GET';
  let listLimit = null;
  if (isList) {
    const parsedLimit = parseListLimit(url.searchParams.get('limit'));
    if (parsedLimit.error) return noStore(parsedLimit.error, 400);
    listLimit = parsedLimit.value;
  }
  if (!isOfficial) {
    const denied = await verifyOwnedAgent(agentId, { db, rowsOf, ownerFilter, env, fetcher, signal: request.signal });
    if (denied) return denied;
  }

  // GET /api/agents/:id/instructions
  if (isList) {
    const response = await db('dua_agent_instructions', `?select=${INSTRUCTION_COLUMNS}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&order=created_at.desc&limit=${listLimit}`, { method: 'GET' });
    if (!response.ok) return upstreamFailure(response.status, 'Instructions');
    const rows = await rowsOf(response);
    if (!rows) return noStore('Instructions returned an invalid list.', 502);
    return ok({ instructions: rows.map(presentInstruction) });
  }

  // POST /api/agents/:id/instructions
  if (parts.length === 4 && request.method === 'POST') {
    const { data, response: invalid } = await readBody(request);
    if (invalid) return invalid;
    if (!isObject(data)) return noStore('Invalid request.', 400);

    const instruction = typeof data.instruction === 'string' ? data.instruction.trim() : '';
    if (!instruction || instruction.length > 20000) return noStore('Invalid instruction.', 400);

    const isActive = data.isActive !== false;
    const now = new Date().toISOString();
    const row = {
      owner_id: owner.user.id,
      agent_id: agentId,
      instruction,
      is_active: isActive,
      created_at: now,
    };

    const response = await db('dua_agent_instructions', '?select=*', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(row),
    });
    if (!response.ok) return upstreamFailure(response.status, 'Instructions');
    const stored = (await rowsOf(response))?.[0];
    if (!stored) return noStore('Instructions did not confirm the save.', 502);
    return ok({ instruction: presentInstruction(stored) }, 201);
  }

  if (parts.length === 5) {
    const instructionId = parts[4];
    if (!UUID_REGEX.test(instructionId)) return noStore('Not found.', 404);

    // GET /api/agents/:id/instructions/:instructionId
    if (request.method === 'GET') {
      const response = await db('dua_agent_instructions', `?select=*&id=eq.${encodeURIComponent(instructionId)}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&limit=1`, { method: 'GET' });
      if (!response.ok) return upstreamFailure(response.status, 'Instructions');
      const stored = (await rowsOf(response))?.[0];
      if (!stored) return noStore('That instruction was not found.', 404);
      return ok({ instruction: presentInstruction(stored) });
    }

    // PUT /api/agents/:id/instructions/:instructionId
    if (request.method === 'PUT') {
      const { data, response: invalid } = await readBody(request);
      if (invalid) return invalid;
      if (!isObject(data)) return noStore('Invalid request.', 400);

      const patch = {};
      if (data.instruction !== undefined) {
        const inst = typeof data.instruction === 'string' ? data.instruction.trim() : '';
        if (!inst || inst.length > 20000) return noStore('Invalid instruction.', 400);
        patch.instruction = inst;
      }
      if (data.isActive !== undefined) {
        if (typeof data.isActive !== 'boolean') return noStore('Invalid isActive.', 400);
        patch.is_active = data.isActive;
      }
      if (Object.keys(patch).length === 0) return noStore('No fields to update.', 400);

      const response = await db('dua_agent_instructions', `?select=*&id=eq.${encodeURIComponent(instructionId)}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify(patch),
      });
      if (!response.ok) return upstreamFailure(response.status, 'Instructions');
      const rows = await rowsOf(response);
      if (!rows || !rows.length) return noStore('That instruction was not found.', 404);
      return ok({ instruction: presentInstruction(rows[0]) });
    }

    // DELETE /api/agents/:id/instructions/:instructionId
    if (request.method === 'DELETE') {
      const response = await db('dua_agent_instructions', `?id=eq.${encodeURIComponent(instructionId)}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' },
      });
      if (!response.ok) return upstreamFailure(response.status, 'Instructions');
      const removed = await rowsOf(response);
      if (!removed || !removed.length) return noStore('That instruction was not found.', 404);
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }
  }

  return noStore('Not found.', 404);
}
