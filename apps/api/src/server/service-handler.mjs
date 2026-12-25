import { handleWebAgentAction, handleWebAgentActions } from '../core/web-agent-action.mjs';
import { handleChat } from '../core/providers.mjs';
import { handleSearch } from '../core/search.mjs';
import { handleAccount, handleCloudRead, readCookies } from '../core/account.mjs';
import { handleSetup } from '../core/setup.mjs';
import { handleAdvanced } from '../core/advanced-integrations.mjs';
import { guardChatAccess } from '../core/access-policy.mjs';
import { envInteger } from '../core/adapters.mjs';
import { handleFiles } from '../core/files.mjs';
import { handleImagine } from '../core/imagine.mjs';
import { handleVoice } from '../core/voice.mjs';
import { handleWorkflowRuns } from '../core/workflow-runs.mjs';
import { handleTasks } from '../core/tasks.mjs';
import { handleWorkflowExecution } from '../core/workflow-execution.mjs';
import { handleWorkflowAutomation } from '../core/workflow-automation.mjs';
import { handleMailInbound } from '../core/mail-inbound.mjs';
import { handleTelegramWebhook } from '../core/telegram-channel.mjs';
import { handleBuildPr } from '../core/build-pr.mjs';
import { handleArtifactsMemories } from '../core/artifacts-memories.mjs';
import { handleMemoryEnhancePrompt, handleMemoryReorganize } from '../core/memory-reorganize.mjs';
import { handleGraph } from '../core/graph.mjs';
import { feedbackRoute, handleFeedback } from '../core/feedback.mjs';
import { handleConversations, loadSuggestionAgents } from '../core/conversations.mjs';
import { handleChatChannels } from '../core/chat-channels.mjs';
import { handleAgentsSkills } from '../core/agents-skills.mjs';
import { handleTeams } from '../core/teams.mjs';
import { handleNotifications } from '../core/notifications.mjs';
import { handleComputers } from '../core/computers.mjs';
import { handleBrief } from '../core/morning-brief.mjs';
import { resolveOwner, StorageError } from '../core/storage.mjs';
import { withRequestLog, withRequestId } from '../core/request-logging.mjs';
import { noteChatMetrics, withChatMetrics } from '../core/chat-metrics.mjs';
import { handleHealth } from '../core/health.mjs';
import { switchResponse, killSwitches, PAUSED } from '../core/kill-switches.mjs';
import { applyCors, corsPreflight, requestOriginAllowed } from '../core/cors.mjs';
import { DEFAULT_ENGINE_URL, EngineAuthError, engineEndpoint, resolveEngineHeaders } from '../core/engine-client.mjs';
import { resolveProjectContext, validProjectId } from '../core/projects.mjs';

/** DUA_CHAT_DEADLINE_SECONDS: whole-request chat deadline (default 280 s, allowed 10\u2013790 s). */
export const chatDeadlineMs = env => envInteger(env, 'DUA_CHAT_DEADLINE_SECONDS', 280, 10, 790) * 1000;
// Agent runs are longer than plain chat (engine AGENT_MAX_SECONDS is 600). Stays below the Cloud Run timeout (780 s).
export const agentDeadlineMs = env => envInteger(env, 'DUA_AGENT_DEADLINE_SECONDS', 700, 10, 790) * 1000;

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

export function applySecurityHeaders(response) {
  if (!response?.headers) return response;
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
}

export async function handleService(request, options = {}) {
 const env = options.env || process.env;
 const url = new URL(request.url);
 // Health and readiness are answered before CORS, origin and kill-switch checks: a load
 // balancer probe has no Origin header and must not be refused by the browser policy.
 const health = await handleHealth(request, { env, fetcher: options.fetcher || fetch, service: 'dua-api', version: env.DUA_BUILD_VERSION || '' });
 if (health) return applySecurityHeaders(health);
 const preflight = corsPreflight(request, url, env);
 if (preflight) return withRequestLog(request, async () => applySecurityHeaders(preflight), { logWriter: options.logWriter });
 if (!requestOriginAllowed(request, url, env)) {
  return withRequestLog(request, async () => applySecurityHeaders(Response.json({ error: 'Request origin is not allowed.' }, { status: 403, headers: { 'Cache-Control': 'no-store' } })), { logWriter: options.logWriter });
 }
 // Every other route gets a request id (item 8.4). The GitHub stage log keeps its own
 // withRequestLog wrapper inside routeService, unchanged.
 // Phase 0 (Dual Provider Path): one timing + token line per chat on /api/chat and /api/agent/chat.
 // Pass-through for every other route; the reply itself is never changed (chat-metrics.mjs).
 const response = await withRequestId(request, () => withChatMetrics(request, () => withRequestLog(request, () => routeService(request, options), { logWriter: options.logWriter }), { env: options.env || process.env, ...(options.metricsWriter ? { writer: options.metricsWriter } : {}) }));
 return applySecurityHeaders(applyCors(response, request));
}

async function routeService(request,{env=process.env,fetcher=fetch}={}) {
 const url=new URL(request.url),path=url.pathname;
 const deadlineAt=path==='/api/chat'?Date.now()+chatDeadlineMs(env):undefined;
 // Include authentication/quota work in the chat deadline. Keep it below the Cloud Run request
 // timeout (900 s; deploy-cloudrun.sh sets 780 s) so the reply can end cleanly.
 if(path==='/api/chat')request=new Request(request,{signal:AbortSignal.any([request.signal,AbortSignal.timeout(chatDeadlineMs(env))])});
 // Remote kill switches (DUA_MAINTENANCE, DUA_DISABLE_IMAGINE, DUA_DISABLE_VOICE): refused before any provider work.
 const paused=switchResponse(path,env);
 if(paused)return paused;
 if(path==='/api/web/chat')return handleWebChat(request,{env,fetcher});
 // Native Dua AI chat gateway (one gate for every AI request): owner only (Dua AI is locked to the owner),
 // minute and daily quota here, then the engine. Checked after the kill switches above, so maintenance is refused first.
 if(path==='/api/agent/chat')return handleNativeAgentChat(request,{env,fetcher});
 if(path==='/api/agent/connectors')return handleAgentConnectors(request,{env,fetcher});
 if(path==='/api/web/agent/action')return handleWebAgentAction(request,{env,fetcher});
 if(path==='/api/web/agent/actions')return handleWebAgentActions(request,{env,fetcher});
 if(path==='/api/workflow-runs')return handleWorkflowRuns(request,{env,fetcher});
 if(path==='/api/tasks'||path.startsWith('/api/tasks/'))return handleTasks(request,{env,fetcher});
 if(path==='/api/workflow-executions'||path.startsWith('/api/workflow-executions/'))return handleWorkflowExecution(request,{env,fetcher});
 if(path==='/api/workflow-automation'||path.startsWith('/api/workflow-automation/'))return handleWorkflowAutomation(request,{env,fetcher});
 if(path==='/api/channels/mail/inbound'||path.startsWith('/api/channels/mail/inbound/'))return handleMailInbound(request,{env,fetcher});
 if(path==='/api/channels/telegram/webhook')return handleTelegramWebhook(request,{env,fetcher});
 if(path==='/api/setup')return handleSetup(request,{env,fetcher});
 if(path==='/api/config')return handleChat(request,{env,fetcher});
 // Account and cloud routes: owner-locked by DUA_ALLOWED_EMAIL inside handleAccount (session, features and logout stay open).
 if(path==='/api/auth/reset-password'||path==='/api/cloud'||path==='/api/cloud/chat'||/^\/api\/account\/(session|refresh|logout|features|google-token|email-login|password|reset-password|phone|profile|delete)$/.test(path)) {
  const handler=path==='/api/cloud'&&request.method==='GET'?handleCloudRead:handleAccount;
  return handler(request,{url:env.SUPABASE_URL,key:env.SUPABASE_ANON_KEY,serviceRoleKey:env.SUPABASE_SERVICE_ROLE_KEY,filesBucket:env.DUA_FILES_BUCKET,allowedEmail:env.DUA_ALLOWED_EMAIL,aiOwnerUserId:env.DUA_AI_OWNER_USER_ID,webOrigins:env.WEB_ORIGINS,publicOrigin:env.DUA_PUBLIC_ORIGIN,NODE_ENV:env.NODE_ENV,K_SERVICE:env.K_SERVICE,DUA_AUTH_MINUTE_LIMIT:env.DUA_AUTH_MINUTE_LIMIT,authRateLimiter:env.authRateLimiter,DUA_AUTH_CACHE_TTL_SECONDS:env.DUA_AUTH_CACHE_TTL_SECONDS,fetcher});
 }
 // Stored files: owner-only (Supabase sign-in + DUA_ALLOWED_EMAIL), checked inside handleFiles.
 if(path.startsWith('/api/files/'))return handleFiles(request,{env,fetcher});
 // Imagine (image + video generation): owner-only, daily caps, checked inside handleImagine.
 if(path.startsWith('/api/imagine/'))return handleImagine(request,{env,fetcher});
 // Voice (reply voices, live voice sessions): owner-only, checked inside handleVoice. Not counted as chat requests.
 if(path.startsWith('/api/voice/'))return handleVoice(request,{env,fetcher});
 if(path==='/api/build/pr')return handleBuildPr(request,{env,fetcher});
 // Artifacts and Memory lists: owner-only (Supabase sign-in + DUA_ALLOWED_EMAIL), checked inside
 // handleArtifactsMemories. Both resources share one handler, so one dispatch covers both.
 if(path==='/api/memories/reorganize'&&request.method==='POST')return handleMemoryReorganize(request,{env,fetcher});
 if(path==='/api/memories/enhance-prompt'&&request.method==='POST')return handleMemoryEnhancePrompt(request,{env,fetcher});
 if(path==='/api/artifacts'||path.startsWith('/api/artifacts/')||path==='/api/memories'||path.startsWith('/api/memories/'))return handleArtifactsMemories(request,{env,fetcher});
 // Space Graph View (202612250001): owner-only, user token + anon key, one RPC; checked inside handleGraph.
 if(path==='/api/graph')return handleGraph(request,{env,fetcher});
 // Feedback on assistant replies (/api/messages/:id/feedback): AI owner only, user token + anon key, checked inside handleFeedback.
 if(feedbackRoute(path)!==null)return handleFeedback(request,{env,fetcher});
 // Conversations and messages: owner-only (Supabase sign-in + DUA_ALLOWED_EMAIL), user token + anon key, checked inside handleConversations.
 if(path==='/api/conversations'||path.startsWith('/api/conversations/'))return handleConversations(request,{env,fetcher});
 if(path==='/api/chat-channels'||path.startsWith('/api/chat-channels/'))return handleChatChannels(request,{env,fetcher});
 // Agents and skills: owner-only (Supabase sign-in + DUA_ALLOWED_EMAIL), user token + anon key, checked inside handleAgentsSkills.
 if(path==='/api/agents'||path.startsWith('/api/agents/')||path==='/api/skills'||path.startsWith('/api/skills/'))return handleAgentsSkills(request,{env,fetcher});
 // Agent teams (templates + create a group chat with agents in one call): owner-only, checked inside handleTeams.
 if(path==='/api/teams'||path.startsWith('/api/teams/'))return handleTeams(request,{env,fetcher});
 // Device tokens and notifications: owner-only (Supabase sign-in + DUA_ALLOWED_EMAIL), user token + anon key, checked inside handleNotifications.
 // Computers Phase 1 (202612270001): owner routes check resolveOwner + isAiOwner; the helper's pair and heartbeat
 // routes need a live pair code or a stored token hash. Service key only, checked inside handleComputers.
 if(path==='/api/computers'||path.startsWith('/api/computers/'))return handleComputers(request,{env,fetcher});
 if(path==='/api/brief'||path.startsWith('/api/brief/'))return handleBrief(request,{env,fetcher});
 if(path.startsWith('/api/devices')||path==='/api/notifications'||path.startsWith('/api/notifications/'))return handleNotifications(request,{env,fetcher});
 if(['/api/chat','/api/search','/api/connectors/github'].includes(path)) {
  if(request.method!=='POST')return Response.json({error:'Method not allowed.'},{status:405,headers:{'Cache-Control':'no-store'}});
  const advanced=path==='/api/connectors/github';
  if(advanced&&!env.DUA_ALLOWED_EMAIL)return Response.json({error:'Set the allowed personal account email before enabling shared integrations.'},{status:503,headers:{'Cache-Control':'no-store'}});
  // Chat, search and the GitHub connector: owner only (Dua AI is owner-only; friends get 403).
  const access=await guardChatAccess(request,{env:advanced?{...env,DUA_REQUIRE_LOGIN:'1'}:env,fetcher});
  if(!access.allowed)return access.response;
  const auth=access.user&&access.token?{user:access.user,token:access.token,role:access.role,url:String(env.SUPABASE_URL||'').trim().replace(/\/$/,''),refreshed:Boolean(access.refreshed)}:null;
  const response=path==='/api/chat'?await handleChat(request,{env,fetcher,deadlineAt,role:access.role,auth}):path==='/api/search'?await handleSearch(request,{env,fetcher}):await handleAdvanced(request,{env,fetcher,authorized:true});
  // Keep renewed HttpOnly sessions returned by the access guard.
  if(access.headers){const headers=new Headers(access.headers);for(const [key,value] of headers)if(!['set-cookie','content-type','cache-control'].includes(key))response.headers.set(key,value);for(const cookie of headers.getSetCookie())response.headers.append('Set-Cookie',cookie);}
  return response;
 }
 return Response.json({error:'Not found.'},{status:404,headers:{'Cache-Control':'no-store'}});
}

// Website chat proxy (docs/WEBSITE.md roadmap item 2). The website's owner session lives in HttpOnly
// cookies the page cannot read, so dua-api forwards a same-origin browser request to dua-ai-engine
// /api/chat with that session as the bearer token and streams the SSE reply back unbuffered.
// DUA_ENGINE_URL overrides the engine origin; DUA_APP_TOKEN (optional) is added server-side only.
export { DEFAULT_ENGINE_URL };
const WEB_CHAT_MAX_BYTES=4*1024*1024;
const WEB_CHAT_MAX_MESSAGES=200;
// The website sends {role,text}; accept the engine's `content` too (string or parts array).
const validTurn=m=>!!m&&typeof m==='object'&&!Array.isArray(m)&&typeof m.role==='string'&&m.role.length<=32&&(typeof m.text==='string'||typeof m.content==='string'||Array.isArray(m.content));
// The engine reads only `text`; turn `content` (string or parts array) into text and drop `content`.
const normalizeTurn=({content,...m})=>typeof m.text==='string'?m:{...m,text:typeof content==='string'?content:content.filter(p=>p&&typeof p.text==='string').map(p=>p.text).join('')};
const noStore=(error,status)=>Response.json({error},{status,headers:{'Cache-Control':'no-store'}});
const ERROR_CODE=/^[a-z0-9_:-]{1,64}$/i;
function proxyErrorResponse(json,status,{fallbackCode}={}){
 const payload={error:typeof json?.error==='string'&&json.error.trim()?json.error.slice(0,300):'Reply failed. Try again.'};
 const headers={'Cache-Control':'no-store'};
 if(json&&typeof json==='object'&&!Array.isArray(json)){
  if(typeof json.code==='string'&&ERROR_CODE.test(json.code))payload.code=json.code;
  if(typeof json.retryable==='boolean')payload.retryable=json.retryable;
  if(Number.isInteger(json.retryAfterSeconds)&&json.retryAfterSeconds>0&&json.retryAfterSeconds<=604800){
   payload.retryAfterSeconds=json.retryAfterSeconds;
   headers['Retry-After']=String(json.retryAfterSeconds);
  }
  if(Array.isArray(json.tools)){
   const tools=json.tools.filter(t=>typeof t==='string'&&t.length>0&&t.length<=64).slice(0,128);
   payload.tools=tools;
  }
  if(typeof json.maintenance==='boolean')payload.maintenance=json.maintenance;
  if(typeof json.paused==='string'&&json.paused.length>0&&json.paused.length<=64)payload.paused=json.paused;
 }else if(fallbackCode){
  payload.code=fallbackCode;
  payload.retryable=true;
 }
 return Response.json(payload,{status,headers});
}
const engineDeadlineMs=(mode,env)=>mode==='agent'?agentDeadlineMs(env):chatDeadlineMs(env);
const fetchAborted=(error,signal)=>Boolean(error?.name==='TimeoutError'||error?.name==='AbortError'||signal?.aborted);
const engineFetchError=(error,signal)=>fetchAborted(error,signal)
 ?noStore('Chat engine response stopped or timed out. Try again.',504)
 :noStore('Chat engine is not reachable. Try again.',502);
const SKILL_ID=/^[a-z0-9][a-z0-9-]{0,63}$/;
function duaAgentSkills(data,mode){
 if(!Object.prototype.hasOwnProperty.call(data,'skills'))return undefined;
 const skills=data.skills;
 if(mode!=='agent'||!Array.isArray(skills)||skills.length>100||new Set(skills).size!==skills.length||skills.some(id=>typeof id!=='string'||!SKILL_ID.test(id)))return null;
 return skills;
}
const engineUrl=env=>engineEndpoint(env,'/api/chat');
export async function handleWebChat(request,{env=process.env,fetcher=fetch}={}){
 if(request.method!=='POST')return noStore('Method not allowed.',405);
 const url=new URL(request.url);
 if(request.headers.get('origin')!==url.origin||!['','same-origin'].includes(request.headers.get('sec-fetch-site')||''))return noStore('Request origin is not allowed.',403);
 const token=readCookies(request.headers.get('cookie')).dua_access;
 if(!token||token.length>10000||!/^[A-Za-z0-9._=-]+$/.test(token))return noStore('Sign in to chat.',401);
 const target=engineUrl(env);
 if(!target)return noStore('Chat engine is not configured.',503);
 const tooLarge=()=>noStore('Conversation too large. Start a new chat.',413);
 const declared=Number(request.headers.get('content-length'));
 if(Number.isFinite(declared)&&declared>WEB_CHAT_MAX_BYTES)return tooLarge();
 const body=await request.text();
 if(Buffer.byteLength(body,'utf8')>WEB_CHAT_MAX_BYTES)return tooLarge();
 let data;try{data=JSON.parse(body);}catch{return noStore('Invalid request.',400);}
 if(!data||typeof data!=='object'||Array.isArray(data)||!Array.isArray(data.messages))return noStore('Invalid request.',400);
 if(data.messages.length>WEB_CHAT_MAX_MESSAGES)return noStore('Conversation too long. Start a new chat.',413);
 if(!data.messages.every(validTurn))return noStore('Invalid request.',400);
 if(Object.hasOwn(data,'projectInstructions')||Object.hasOwn(data,'projectMemory'))return noStore('Invalid project context.',400);
 if(data.projectId!==undefined&&!validProjectId(data.projectId))return noStore('Invalid projectId.',400);
 // Agent kill switch: refuse before the quota so no daily request is used (maintenance is refused in routeService).
 if(data.mode==='agent'&&killSwitches(env).agent)return Response.json({error:PAUSED.agent,paused:'agent'},{status:503,headers:{'Cache-Control':'no-store'}});
 // Same login/owner/daily-quota policy as /api/chat (shared Supabase counter), only after input is valid.
 const access=await guardChatAccess(request,{env,fetcher});
 if(!access.allowed)return access.response;
 // A refreshed session returns a new access cookie; forward that token, not the expired one.
 let bearer=token;
 for(const c of new Headers(access.headers||undefined).getSetCookie()){const m=/^dua_access=([^;]*)/.exec(c);if(m&&m[1].length<=10000&&/^[A-Za-z0-9._=-]+$/.test(m[1]))bearer=m[1];}
 // Plain chat or Agent only from the website; Build/persistence stay Android-only.
 const mode=data.mode==='agent'?'agent':data.mode==='reasoning'?'reasoning':'auto';
 const skills=duaAgentSkills(data,mode);
 if(skills===null)return noStore('Invalid skills.',400);
 const payload={model:typeof data.model==='string'?data.model:'Dua',messages:data.messages.map(normalizeTurn),attachments:[],memory:typeof data.memory==='string'?data.memory:'',stream:true,mode};
 if(skills)payload.skills=skills;
 if(data.projectId!==undefined){
  const projectData={projectId:data.projectId,context:data.context,memory:payload.memory,messages:payload.messages};
  const auth=access.user&&bearer?{user:access.user,token:bearer,role:access.role,url:String(env.SUPABASE_URL||'').trim().replace(/\/$/,''),refreshed:Boolean(access.refreshed)}:null;
  const cloudReq=new Request(request.url,{headers:{authorization:'Bearer '+bearer,'x-dua-native':'1'},signal:request.signal});
  try{await resolveProjectContext(cloudReq,projectData,{env,fetcher,auth,attachSources:false});}
  catch(error){return withAccess(noStore(error.message||'Project could not be loaded. Sync and retry.',error.status||503),access);}
  payload.projectId=data.projectId;
  payload.memory=projectData.memory;
 }
 // DUA_ENGINE_IAM_AUTH on: a missing Cloud Run identity token fails closed (503), never a request without it.
 let headers;
 try{headers=await resolveEngineHeaders(env,bearer,{accept:'text/event-stream, application/json',native:true,fetcher,incoming:request.headers});}
 catch(error){return withAccess(noStore(error instanceof EngineAuthError?error.message:'Chat engine authentication is unavailable. Try again.',503),access);}
 let upstream;
 const signal=AbortSignal.any([request.signal,AbortSignal.timeout(engineDeadlineMs(mode,env))]);
 try{upstream=await fetcher(target,{method:'POST',headers,body:JSON.stringify(payload),redirect:'error',signal});}
 catch(error){return withAccess(engineFetchError(error,signal),access);}
 const type=upstream.headers.get('content-type')||'';
 if(type.includes('text/event-stream')&&upstream.body)
  return withAccess(new Response(upstream.body,{status:upstream.status,headers:{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no','X-Content-Type-Options':'nosniff'}}),access);
 // Non-stream answers (errors): forward only allowlisted structured fields with bounded error text.
 let json=null;
 try{json=await upstream.json();}catch{}
 return withAccess(proxyErrorResponse(json,upstream.ok?502:upstream.status,{fallbackCode:'upstream_error'}),access);
}
// Native agent gateway (one gate for every AI request). The Android app sends its Dua AI request here
// instead of straight to the engine. dua-api checks the Supabase session, the owner account, the per-minute
// limit and the owner daily cap (guardChatAccess, the same policy as /api/chat), then forwards the body
// unchanged to the engine with the caller's own bearer token. Dua AI is 100% owner-only: a friend or invited
// member gets 403 here before the quota, and the engine refuses them too.
const NATIVE_AGENT_MAX_BYTES=5*1024*1024; // the engine's MAX_CONTENT_LENGTH
// Names of the MCP servers the engine operator configured, for the composer's MCP sheet. Owner only (Dua AI is
// locked to the owner, owner decision 2026-12-09); no quota use; the engine returns names only (never URLs, headers or env).
export async function handleAgentConnectors(request,{env=process.env,fetcher=fetch}={}){
 if(request.method!=='GET')return noStore('Method not allowed.',405);
 try{await resolveOwner(request,{env,fetcher,feature:'Dua AI'});}
 catch(error){return noStore(error instanceof StorageError?error.message:'Account verification is unavailable. Retry.',error.status||503);}
 const target=engineEndpoint(env,'/api/agent/connectors');
 if(!target)return noStore('Chat engine is not configured.',503);
 const token=/^Bearer ([A-Za-z0-9._=-]{1,10000})$/i.exec(request.headers.get('authorization')||'')?.[1]||'';
 let headers;
 try{headers=await resolveEngineHeaders(env,token,{native:true,fetcher,incoming:request.headers});}
 catch(error){return noStore(error instanceof EngineAuthError?error.message:'Chat engine authentication is unavailable. Try again.',503);}
 let upstream;
 try{upstream=await fetcher(target,{method:'GET',headers,redirect:'error',signal:AbortSignal.any([request.signal,AbortSignal.timeout(8000)])});}
 catch{return noStore('Chat engine is not reachable. Try again.',502);}
 let json;try{json=await upstream.json();}catch{return noStore('Connectors could not be loaded.',502);}
 if(!upstream.ok||!Array.isArray(json?.connectors))return noStore('Connectors could not be loaded.',upstream.ok?502:upstream.status);
 const connectors=json.connectors.slice(0,50).map(c=>({name:String(c?.name||'').slice(0,16),kind:String(c?.kind||'').slice(0,16),write:c?.write===true})).filter(c=>c.name);
 return Response.json({connectors},{headers:{'Cache-Control':'no-store'}});
}
export async function handleNativeAgentChat(request,{env=process.env,fetcher=fetch}={}){
 if(request.method!=='POST')return noStore('Method not allowed.',405);
 const match=/^Bearer ([A-Za-z0-9._=-]{1,10000})$/i.exec(request.headers.get('authorization')||'');
 if(!match)return noStore('Sign in from Profile before using Dua AI.',401);
 const target=engineUrl(env);
 if(!target)return noStore('Chat engine is not configured.',503);
 const tooLarge=()=>noStore('Conversation too large. Start a new chat.',413);
 const declared=Number(request.headers.get('content-length'));
 if(Number.isFinite(declared)&&declared>NATIVE_AGENT_MAX_BYTES)return tooLarge();
 const body=await request.text();
 if(Buffer.byteLength(body,'utf8')>NATIVE_AGENT_MAX_BYTES)return tooLarge();
 let data;try{data=JSON.parse(body);}catch{return noStore('Invalid request.',400);}
 if(!data||typeof data!=='object'||Array.isArray(data)||!Array.isArray(data.messages)||!data.messages.length)return noStore('Invalid request.',400);
 if(data.messages.length>WEB_CHAT_MAX_MESSAGES)return noStore('Conversation too long. Start a new chat.',413);
 if(Object.hasOwn(data,'projectInstructions')||Object.hasOwn(data,'projectMemory'))return noStore('Invalid project context.',400);
 if(data.projectId!==undefined&&!validProjectId(data.projectId))return noStore('Invalid projectId.',400);
 // Agent kill switch: refuse before the quota so no daily request is used.
 if(data.mode==='agent'&&killSwitches(env).agent)return Response.json({error:PAUSED.agent,paused:'agent'},{status:503,headers:{'Cache-Control':'no-store'}});
 noteChatMetrics({mode:data.mode==='agent'?'agent':'chat'});
 const access=await guardChatAccess(request,{env,fetcher});
 if(!access.allowed)return access.response;
 if(data.projectId!==undefined){
  const auth=access.user&&match[1]?{user:access.user,token:match[1],role:access.role,url:String(env.SUPABASE_URL||'').trim().replace(/\/$/,''),refreshed:Boolean(access.refreshed)}:null;
  try{await resolveProjectContext(request,data,{env,fetcher,auth,attachSources:false});}
  catch(error){return withAccess(noStore(error.message||'Project could not be loaded. Sync and retry.',error.status||503),access);}
 }
 // Agents Dua AI may suggest: read here from the caller's own rows plus team agents, never from the client.
 delete data.agents;
 const agentsPromise=data.mode==='agent'&&access.user?.id
  ?loadSuggestionAgents({env,fetcher,token:match[1],userId:access.user.id,signal:request.signal})
  :Promise.resolve([]);
 const headersPromise=resolveEngineHeaders(env,match[1],{accept:'text/event-stream, application/json',native:true,fetcher,incoming:request.headers});
 const [agentsResult,headersResult]=await Promise.allSettled([agentsPromise,headersPromise]);
 if(headersResult.status==='rejected'){
  const error=headersResult.reason;
  return withAccess(noStore(error instanceof EngineAuthError?error.message:'Chat engine authentication is unavailable. Try again.',503),access);
 }
 const headers=headersResult.value;
 const agents=agentsResult.status==='fulfilled'?agentsResult.value:[];
 if(agents.length)data.agents=agents;
 let outgoing=JSON.stringify(data);
 if(Buffer.byteLength(outgoing,'utf8')>NATIVE_AGENT_MAX_BYTES){delete data.agents;outgoing=JSON.stringify(data);}
 let upstream;
 const signal=AbortSignal.any([request.signal,AbortSignal.timeout(engineDeadlineMs(data.mode,env))]);
 try{upstream=await fetcher(target,{method:'POST',headers,body:outgoing,redirect:'error',signal});}
 catch(error){return withAccess(engineFetchError(error,signal),access);}
 const type=upstream.headers.get('content-type')||'';
 if(type.includes('text/event-stream')&&upstream.body)
  return withAccess(new Response(upstream.body,{status:upstream.status,headers:{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no','X-Content-Type-Options':'nosniff'}}),access);
 // JSON answers (non-stream replies and errors) pass through as JSON; non-OK errors forward allowlisted fields only.
 let json;
 try{json=await upstream.json();}catch{return withAccess(proxyErrorResponse(null,upstream.ok?502:upstream.status,{fallbackCode:'upstream_error'}),access);}
 if(!upstream.ok)return withAccess(proxyErrorResponse(json,upstream.status,{fallbackCode:'upstream_error'}),access);
 return withAccess(Response.json(json,{status:upstream.status,headers:{'Cache-Control':'no-store'}}),access);
}
// Keep renewed HttpOnly session cookies and the remaining-requests header from the access guard.
function withAccess(response,access){
 const headers=new Headers(access.headers||undefined);
 const remaining=headers.get('x-dua-requests-remaining');if(remaining)response.headers.set('X-Dua-Requests-Remaining',remaining);
 for(const cookie of headers.getSetCookie())response.headers.append('Set-Cookie',cookie);
 return response;
}
