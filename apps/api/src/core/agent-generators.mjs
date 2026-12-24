// AI generators for agent system prompts and skill specifications.
import { guardChatAccess } from './access-policy.mjs';
import { extractReply } from './adapters.mjs';
import { geminiModel } from './gemini.mjs';
import { isObject, noStore, ok, readBody } from './agent-shared.mjs';

/** AI generator for agent system prompts in Node using configured provider. */
export async function handleGeneratePrompt(request, { env = process.env, fetcher = fetch, auth = null } = {}) {
  const access = await guardChatAccess(request, { env, fetcher, auth });
  if (!access.allowed) return access.response;

  const { data, response: invalid } = await readBody(request);
  if (invalid) return invalid;
  if (!isObject(data) || typeof data.description !== 'string' || !data.description.trim() || data.description.length > 2000) {
    return noStore('Invalid description.', 400);
  }

  const prompt = `You are an expert AI prompt engineer. Given the user's description of an AI agent, generate a clear, highly effective, and structured system prompt (instructions) for this agent. Return ONLY the system prompt without extra preamble or conversational filler.\n\nAgent Name: ${data.name || 'Custom Agent'}\nMode: ${data.mode || 'auto'}\nDescription:\n${data.description.trim()}`;

  const key = env.GEMINI_API_KEY;
  const model = geminiModel(env);
  if (!key) return noStore('AI generation is not configured on this server.', 503);

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const upstream = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 2048, temperature: 0.7 },
      }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
    });
    if (!upstream.ok) return noStore('Prompt generation failed. Retry.', 502);
    const json = await upstream.json().catch(() => ({}));
    const reply = extractReply('gemini', json).text.trim();
    if (!reply) return noStore('Prompt generation returned an empty result.', 502);
    return ok({ systemPrompt: reply });
  } catch {
    return noStore('Prompt generation is temporarily unavailable. Retry.', 502);
  }
}

/** AI generator for skill definitions in Node using configured provider. */
export async function handleGenerateSkill(request, { env = process.env, fetcher = fetch, auth = null } = {}) {
  const access = await guardChatAccess(request, { env, fetcher, auth });
  if (!access.allowed) return access.response;

  const { data, response: invalid } = await readBody(request);
  if (invalid) return invalid;
  if (!isObject(data) || typeof data.description !== 'string' || !data.description.trim() || data.description.length > 2000) {
    return noStore('Invalid description.', 400);
  }

  const prompt = `You are an expert AI skill designer. Given the user's description, create a specialized skill specification for Dua AI.\nReturn a JSON object with exactly these fields:\n- "title": A concise title for the skill (max 50 chars)\n- "summary": A 1-2 sentence summary of what the skill does and when to use it (max 200 chars)\n- "body": Detailed instructions, steps, and guidelines for the skill in Markdown format.\n\nReturn ONLY the raw JSON object without markdown fences or other text.\n\nSkill Title: ${data.title || ''}\nDescription:\n${data.description.trim()}`;

  const key = env.GEMINI_API_KEY;
  const model = geminiModel(env);
  if (!key) return noStore('AI generation is not configured on this server.', 503);

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const upstream = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 3000, temperature: 0.7 },
      }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
    });
    if (!upstream.ok) return noStore('Skill generation failed. Retry.', 502);
    const json = await upstream.json().catch(() => ({}));
    const rawText = extractReply('gemini', json).text.trim();
    const cleanJson = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    let skillData;
    try { skillData = JSON.parse(cleanJson); }
    catch { return noStore('Skill generation produced an invalid response format.', 502); }

    if (!skillData || typeof skillData !== 'object' || typeof skillData.title !== 'string' || typeof skillData.body !== 'string') {
      return noStore('Skill generation produced incomplete skill fields.', 502);
    }
    return ok({
      skill: {
        title: skillData.title.slice(0, 100),
        summary: (skillData.summary || '').slice(0, 500),
        body: skillData.body.slice(0, 50000),
      },
    });
  } catch {
    return noStore('Skill generation is temporarily unavailable. Retry.', 502);
  }
}
