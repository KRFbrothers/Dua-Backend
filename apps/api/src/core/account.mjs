import { createHash } from 'node:crypto';
import { ownsPath } from './file-types.mjs';
import { validateCloudSnapshot } from './cloud-snapshot.mjs';
import { requestOriginAllowed, allowedWebOrigins, configuredPublicOrigin } from './cors.mjs';
import { authRateLimiter } from './request-rate-limit.mjs';
import { getRequestAuth, setRequestAuth } from './request-logging.mjs';
const cookieNames={access:'dua_access',refresh:'dua_refresh'};
export const DEFAULT_TOKEN_CACHE_TTL_SECONDS=60;
export const MAX_TOKEN_CACHE_TTL_SECONDS=300;
export const TOKEN_CACHE_TTL_MS=DEFAULT_TOKEN_CACHE_TTL_SECONDS*1000;
export const TOKEN_CACHE_EXP_SAFETY_MARGIN_MS=5_000;
export const TOKEN_CACHE_MAX_ENTRIES=64;
export function authCacheTtlMs(env=process.env){
 const raw=env?.DUA_AUTH_CACHE_TTL_SECONDS;
 if(raw===undefined||raw===null||String(raw).trim()===''){
  return DEFAULT_TOKEN_CACHE_TTL_SECONDS*1000;
 }
 const parsed=Number(raw);
 if(!Number.isFinite(parsed))return DEFAULT_TOKEN_CACHE_TTL_SECONDS*1000;
 const clamped=Math.min(Math.max(0,Math.trunc(parsed)),MAX_TOKEN_CACHE_TTL_SECONDS);
 return clamped*1000;
}
// Isolated per fetcher function so custom test mock fetchers never leak state across tests or into global fetch.
const tokenCaches=new WeakMap();
const tokenInFlight=new WeakMap();
function tokenCacheKey(url,token){
 return createHash('sha256').update(String(url).trim().replace(/\/$/,'')).update('\0').update(token).digest('hex');
}
// Unverified JWT exp decode used ONLY to clamp a 200 OK /auth/v1/user cache entry downward; never used for auth decisions.
function jwtExpMs(token){
 const parts=String(token||'').split('.');
 if(parts.length!==3)return null;
 try{
  const payload=JSON.parse(Buffer.from(parts[1],'base64url').toString('utf8'));
  if(typeof payload?.exp==='number'&&Number.isFinite(payload.exp)&&payload.exp>0)return payload.exp*1000;
 }catch{}
 return null;
}
function cloneCachedUser(user){
 return {...user,tags:[...(user.tags||[])]};
}
function awaitWithSignal(promise,signal){
 if(!signal)return promise;
 if(signal.aborted)return Promise.reject(signal.reason||new DOMException('The operation was aborted.','AbortError'));
 return new Promise((resolve,reject)=>{
  const onAbort=()=>{reject(signal.reason||new DOMException('The operation was aborted.','AbortError'));};
  signal.addEventListener('abort',onAbort,{once:true});
  promise.then(
   value=>{signal.removeEventListener('abort',onAbort);resolve(value);},
   err=>{signal.removeEventListener('abort',onAbort);reject(err);}
  );
 });
}
function readCachedUser(fetcher,url,token,now=Date.now()){
 if(!url||!token)return null;
 const store=tokenCaches.get(fetcher);
 if(!store)return null;
 const key=tokenCacheKey(url,token);
 const entry=store.get(key);
 if(!entry)return null;
 if(entry.expiresAt<=now){store.delete(key);return null;}
 store.delete(key);
 store.set(key,entry);
 return cloneCachedUser(entry.user);
}
function writeCachedUser(fetcher,url,token,user,ttlMs=TOKEN_CACHE_TTL_MS,now=Date.now()){
 if(!url||!token||!user||ttlMs<=0)return;
 const maxExpiry=now+ttlMs;
 const expMs=jwtExpMs(token);
 const expiresAt=expMs!==null?Math.min(maxExpiry,expMs-TOKEN_CACHE_EXP_SAFETY_MARGIN_MS):maxExpiry;
 if(expiresAt<=now)return;
 let store=tokenCaches.get(fetcher);
 if(!store){store=new Map();tokenCaches.set(fetcher,store);}
 const key=tokenCacheKey(url,token);
 if(store.has(key))store.delete(key);
 else if(store.size>=TOKEN_CACHE_MAX_ENTRIES){
  const oldest=store.keys().next().value;
  if(oldest!==undefined)store.delete(oldest);
 }
 store.set(key,{user:cloneCachedUser(user),expiresAt});
}
export function evictCachedToken(fetcher,url,token){
 if(!url||!token)return;
 const key=tokenCacheKey(url,token);
 const store=tokenCaches.get(fetcher||fetch);
 if(store)store.delete(key);
 const inFlight=tokenInFlight.get(fetcher||fetch);
 const pending=inFlight?.get(key);
 if(pending){pending.evicted=true;inFlight.delete(key);}
}
export function resetTokenCache(fetcher=fetch){
 tokenCaches.delete(fetcher);
 const inFlight=tokenInFlight.get(fetcher);
 if(inFlight){
  for(const pending of inFlight.values())pending.evicted=true;
  tokenInFlight.delete(fetcher);
 }
}
export function extractRequestToken(req){
 const bearer=req?.headers?.get('authorization')?.match(/^Bearer ([A-Za-z0-9._-]+)$/)?.[1];
 if(bearer)return bearer;
 return readCookies(req?.headers?.get('cookie'))[cookieNames.access]||null;
}
export function matchVerifiedAuth(auth,req,supabaseUrl){
 if(!auth?.user?.id||!auth?.token)return null;
 const normalizedUrl=String(supabaseUrl||'').trim().replace(/\/$/,'');
 if(!normalizedUrl)return null;
 if(auth.url&&auth.url!==normalizedUrl)return null;
 const reqToken=extractRequestToken(req);
 if(!reqToken&&!auth.refreshed)return null;
 if(reqToken&&reqToken!==auth.token&&!auth.refreshed)return null;
 return auth;
}
function configuration(env){
 const url=String(env.url||'').replace(/\/$/,'');const key=env.key;
 if(!url&&!key)return null;
 let parsed;try{parsed=new URL(url);}catch{return null;}
 if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.search||parsed.hash||parsed.pathname!=='/'||!key||key.startsWith('sb_secret_'))return null;
 // Do not permit a privileged legacy JWT key to bypass row-level security.
 try{if(JSON.parse(Buffer.from(key.split('.')[1]||'','base64url').toString()).role==='service_role')return null;}catch{}
 return {url,key};
}
// Unverified decode on purpose: this only classifies an operator-configured env key, never a client token. Do not use it for auth decisions.
function privilegedKey(value){
 if(typeof value!=='string'||value.length>10000)return null;
 if(/^sb_secret_[A-Za-z0-9_-]+$/.test(value))return value;
 try{if(/^[A-Za-z0-9._-]+$/.test(value)&&JSON.parse(Buffer.from(value.split('.')[1]||'','base64url').toString()).role==='service_role')return value;}catch{}
 return null;
}
export function accountCapabilities(env={}){
 const configured=!!configuration(env);
 return {configured,deletionConfigured:configured&&!!privilegedKey(env.serviceRoleKey)};
}
/** DUA_ALLOWED_EMAIL owner lock: '' (no lock), the normalized owner email, or null when the setting is malformed. */
export function ownerEmail(value){const owner=String(value||'').trim().toLowerCase();if(!owner)return '';return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner)?owner:null;}
/** A Supabase auth.users.id (UUID). */
const USER_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Dua AI owner identity: DUA_ALLOWED_EMAIL ('' unset, null malformed) and DUA_AI_OWNER_USER_ID ('' unset, null malformed). */
function aiOwnerSettings(env={}){
 const rawId=String(env.aiOwnerUserId||env.DUA_AI_OWNER_USER_ID||'').trim().toLowerCase();
 return {email:ownerEmail(env.allowedEmail||env.DUA_ALLOWED_EMAIL),id:!rawId?'':USER_ID.test(rawId)?rawId:null};
}
/** A message (never the value) when DUA_AI_OWNER_USER_ID is set but is not one UUID, else null. */
export function aiOwnerProblem(env={}){return aiOwnerSettings(env).id===null?'DUA_AI_OWNER_USER_ID must be one Supabase user id (UUID).':null;}
/** True only when the Supabase account has a confirmed email and is not anonymous (matches owner_auth.py). */
export function isConfirmedNonAnonymousUser(user){
 if(!user||typeof user!=='object')return false;
 if(user.is_anonymous===true)return false;
 return typeof user.email_confirmed_at==='string'&&user.email_confirmed_at.trim().length>0;
}
/**
 * True only when `user` is the configured Dua AI owner: every configured identifier must match
 * (DUA_ALLOWED_EMAIL case-insensitively, DUA_AI_OWNER_USER_ID exactly) and the account must be
 * email-confirmed and non-anonymous. False when neither is set or either is malformed (fail closed).
 * Dua AI is owner-only.
 */
export function isAiOwner(user,env={}){
 const {email,id}=aiOwnerSettings(env);
 if(email===null||id===null||(!email&&!id))return false;
 if(!user||typeof user.id!=='string'||typeof user.email!=='string')return false;
 if(!isConfirmedNonAnonymousUser(user))return false;
 if(email&&user.email.trim().toLowerCase()!==email)return false;
 return !id||user.id.trim().toLowerCase()===id;
}
/** Cookie values are everything after the first `=`, so padding in a token is kept. */
export function readCookies(header){
 const out={};
 for(const part of String(header||'').split(';')){
  const segment=part.trim();
  const eq=segment.indexOf('=');
  if(eq<=0)continue;
  out[segment.slice(0,eq)]=segment.slice(eq+1);
 }
 return out;
}
function cookies(req){return readCookies(req.headers.get('cookie'));}
// Greeting/profile name: the Google account name (full_name, then name) wins; an older saved display_name is the fallback.
export function metadataName(metadata){for(const key of ['full_name','name','display_name']){const value=metadata?.[key];if(typeof value==='string'&&value.trim())return value.trim().slice(0,80);}return '';}
// Google profile photo (Supabase stores it as avatar_url / picture); https only.
export function metadataAvatar(metadata){for(const key of ['avatar_url','picture']){const value=metadata?.[key];if(typeof value==='string'&&/^https:\/\/\S+$/.test(value.trim())&&value.length<=2048)return value.trim();}return '';}
const PROFILE_CTRL=/[\u0000-\u0008\u000b-\u001f\u007f]/;
const PROFILE_SINGLE_CTRL=/[\u0000-\u001f\u007f]/;
const cleanMetaText=(raw,max,multiline=false)=>typeof raw!=='string'?'':(multiline?PROFILE_CTRL:PROFILE_SINGLE_CTRL).test(raw)?'':raw.trim().slice(0,max);
const cleanUsername=raw=>typeof raw==='string'&&/^[a-zA-Z0-9_.-]{2,32}$/.test(raw.trim())?raw.trim().toLowerCase():'';
const cleanTags=raw=>Array.isArray(raw)?[...new Set(raw.filter(v=>typeof v==='string'&&!PROFILE_SINGLE_CTRL.test(v)).map(v=>v.trim().slice(0,24)).filter(Boolean))].slice(0,8):[];
export function metadataProfileExtras(metadata){
 const m=metadata&&typeof metadata==='object'?metadata:{};
 return {
  about:cleanMetaText(m.dua_about,280,true),
  username:cleanUsername(m.dua_username),
  links:cleanMetaText(m.dua_links,240),
  location:cleanMetaText(m.dua_location,80),
  gender:cleanMetaText(m.dua_gender,32),
  tags:cleanTags(m.dua_tags),
 };
}
function publicUser(user){if(!user||typeof user.id!=='string'||!USER_ID.test(user.id))throw Error('Invalid account response');return {id:user.id,email:typeof user.email==='string'?user.email:'',displayName:metadataName(user.user_metadata),avatarUrl:metadataAvatar(user.user_metadata),phoneNumber:typeof user.user_metadata?.dua_phone_number==='string'&&/^\+[1-9][0-9]{6,14}$/.test(user.user_metadata.dua_phone_number)?user.user_metadata.dua_phone_number:'',...metadataProfileExtras(user.user_metadata)};}
function verifiedUser(user){const pub=publicUser(user);const email_confirmed_at=typeof user?.email_confirmed_at==='string'&&user.email_confirmed_at.trim()?user.email_confirmed_at.trim():null;const is_anonymous=user?.is_anonymous===true;return {...pub,email_confirmed_at,is_anonymous};}
function stripInternalUser(user){if(!user)return null;const {email_confirmed_at:_confirmed,is_anonymous:_anon,...pub}=user;return pub;}
function sessionCookies(session,clear=false){return [cookieNames.access,cookieNames.refresh].map((name,index)=>`${name}=${clear?'':index===0?session.access_token:session.refresh_token}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${clear?0:index===0?Math.min(86400,Math.max(60,session.expires_in||3600)):2592000}`);}
// A listed web origin never receives the refresh token in a response body. It gets it in this
// HttpOnly cookie instead, so page scripts (and an XSS on that origin) cannot read it. SameSite=None
// is required because the UI is on a different site than the API; Secure is mandatory with it.
function webRefreshCookie(session,clear=false){return `${cookieNames.refresh}=${clear?'':session.refresh_token}; Path=/api; HttpOnly; Secure; SameSite=None; Max-Age=${clear?0:2592000}`;}
function validSession(data){if(!data||typeof data.access_token!=='string'||typeof data.refresh_token!=='string'||! /^[A-Za-z0-9._-]+$/.test(data.access_token)||! /^[A-Za-z0-9._-]+$/.test(data.refresh_token)||data.access_token.length>10000||data.refresh_token.length>10000)throw Error('Invalid session response');publicUser(data.user);return data;}
export async function handleAccount(req,env={}){
 const fetcher=env.fetcher||fetch;const config=configuration(env),url=new URL(req.url);const origin=req.headers.get('origin')||'';
 // A browser whose Origin is listed in WEB_ORIGINS is a first-party UI, but it is NOT native:
 // it gets an HttpOnly refresh cookie and only a short-lived access token in the body. Native mode
 // (raw refresh token in JSON) is reserved for clients that send no Origin at all, i.e. the app.
 const firstParty=Boolean(origin)&&origin!==url.origin&&requestOriginAllowed(req,url,env);
 const web=firstParty;
 const native=req.headers.get('x-dua-native')==='1'&&!origin;let extraCookies=[];
 const json=(value,status=200,extra)=>{const headers=new Headers({'Cache-Control':'no-store','Content-Type':'application/json',...(extra||{})});extraCookies.forEach(value=>headers.append('Set-Cookie',value));return new Response(JSON.stringify(value),{status,headers});};
 const limitAuth=(_parsed)=>{
  const configured=env.DUA_AUTH_MINUTE_LIMIT!==undefined&&env.DUA_AUTH_MINUTE_LIMIT!==null&&String(env.DUA_AUTH_MINUTE_LIMIT)!=='';
  const enabled=configured||String(env.NODE_ENV||'').trim().toLowerCase()==='production'||Boolean(env.K_SERVICE);
  if(!enabled)return null;
  const text=String(env.DUA_AUTH_MINUTE_LIMIT??'10').trim();
  if(!/^[1-9][0-9]*$/.test(text))return json({error:'Auth rate limit setup is invalid.'},503);
  const limit=Number(text);
  if(!Number.isSafeInteger(limit)||limit>100000)return json({error:'Auth rate limit setup is invalid.'},503);
  // Keyed by client address only: an email in the key let random emails fill the limiter and lock everyone out.
  const hop=String(req.headers.get('x-forwarded-for')||'').split(',').map(part=>part.trim()).filter(Boolean).at(-1)||'';
  const client=/^[0-9A-Za-z.:]{1,64}$/.test(hop)?hop:'unknown';
  const burst=(env.authRateLimiter||authRateLimiter).consume(JSON.stringify(['auth',client]),limit);
  if(!burst.allowed)return json({error:'Too many attempts. Wait before trying again.',retryAfter:burst.retryAfterSeconds},429,{'Retry-After':String(burst.retryAfterSeconds)});
  return null;
 };
 if(!requestOriginAllowed(req,url,env))return json({error:'Request origin is not allowed.'},403);
 if(!config)return url.pathname==='/api/account/session'?json({configured:false,user:null,ai_access:false}):json({error:'Supabase account setup is not configured.'},503);
 const headers=token=>({'apikey':config.key,'Authorization':'Bearer '+(token||config.key),'Content-Type':'application/json'});
 async function request(path,method,body,token,signal=AbortSignal.any([req.signal,AbortSignal.timeout(15000)])){const response=await fetcher(config.url+path,{method,headers:headers(token),...(body===undefined?{}:{body:JSON.stringify(body)}),signal,redirect:'error'});let data=null;if(response.status!==204){const text=await response.text();if(Buffer.byteLength(text)>5*1024*1024)throw Error('Response too large');try{data=JSON.parse(text);}catch{}}return {response,data};}
 function deliver(session){validSession(session);const user=publicUser(session.user);const expiresAt=Math.floor(Date.now()/1000)+(session.expires_in||3600);
  // Only a client with no Origin (the Android app) receives the refresh token in JSON.
  if(native)return {configured:true,user,session:{accessToken:session.access_token,refreshToken:session.refresh_token,expiresAt}};
  // A listed web origin: refresh token stays in an HttpOnly cookie, body carries the access token only.
  if(web){extraCookies=[webRefreshCookie(session)];return {configured:true,user,session:{accessToken:session.access_token,expiresAt}};}
  extraCookies=sessionCookies(session);return {configured:true,user};}
 // DUA_ALLOWED_EMAIL / DUA_AI_OWNER_USER_ID: only the verified owner may sign in, refresh, use cloud snapshots or delete. Session, features and logout stay open.
 const {email:owner,id:ownerId}=aiOwnerSettings(env);const ownerAllowed=user=>isAiOwner(user,env);
 // Owner only: friend sign-in (DUA_FRIEND_EMAILS) and invite codes were removed by owner decision on 2026-12-15.
 let body;
 const accountAllowed=async user=>ownerAllowed(user);
 // Returns null when the verified user is the owner, else the 403 response.
 const ownerOrDeny=async user=>await accountAllowed(user)?null:ownerDenied();
 const ownerDenied=()=>{console.warn('[dua-access] Account request from non-allowed account rejected (403).');return json({error:'Only the configured personal account can use this Dua server.'},403);};
 const stored=cookies(req);let token=req.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9._-]+)$/)?.[1]||stored[cookieNames.access];
 const evictCurrentTokens=()=>{
  if(token)evictCachedToken(fetcher,config.url,token);
  if(stored[cookieNames.access]&&stored[cookieNames.access]!==token)evictCachedToken(fetcher,config.url,stored[cookieNames.access]);
  setRequestAuth(null);
 };
 const ttlMs=authCacheTtlMs(env);
 async function authenticated(useCache=false){
  if(token){
   const cacheEnabled=useCache&&!env.bypassTokenCache&&ttlMs>0;
   if(cacheEnabled){
    const cached=readCachedUser(fetcher,config.url,token);
    if(cached)return cached;
    let inFlight=tokenInFlight.get(fetcher);
    if(!inFlight){inFlight=new Map();tokenInFlight.set(fetcher,inFlight);}
    const key=tokenCacheKey(config.url,token);
    let pending=inFlight.get(key);
    if(!pending){
     const entry={evicted:false,promise:null};
     entry.promise=(async()=>{
      const result=await request('/auth/v1/user','GET',undefined,token,AbortSignal.timeout(15000));
      if(result.response.ok){
       const verified=verifiedUser(result.data);
       if(!entry.evicted)writeCachedUser(fetcher,config.url,token,verified,ttlMs);
       return {ok:true,user:verified};
      }
      if(result.response.status===401||result.response.status===403){
       evictCachedToken(fetcher,config.url,token);
       return {ok:false};
      }
      throw Error('Account unavailable');
     })().finally(()=>{
      if(inFlight.get(key)===entry)inFlight.delete(key);
     });
     entry.promise.catch(()=>{});
     inFlight.set(key,entry);
     pending=entry;
    }
    const outcome=await awaitWithSignal(pending.promise,req.signal);
    if(outcome.ok)return cloneCachedUser(outcome.user);
   }else{
    const result=await request('/auth/v1/user','GET',undefined,token);
    if(result.response.ok){
     const verified=verifiedUser(result.data);
     if(!env.bypassTokenCache&&ttlMs>0)writeCachedUser(fetcher,config.url,token,verified,ttlMs);
     return verified;
    }
    if(result.response.status===401||result.response.status===403)evictCachedToken(fetcher,config.url,token);
    else throw Error('Account unavailable');
   }
  }
  if(!native&&stored[cookieNames.refresh]){const result=await request('/auth/v1/token?grant_type=refresh_token','POST',{refresh_token:stored[cookieNames.refresh]});if(result.response.ok){const session=validSession(result.data);token=session.access_token;extraCookies=web?[webRefreshCookie(session)]:sessionCookies(session);const verified=verifiedUser(session.user);if(!env.bypassTokenCache&&ttlMs>0)writeCachedUser(fetcher,config.url,token,verified,ttlMs);return verified;}}
  return null;
 }
 try{
  // ai_access: true only for the Dua AI owner (isAiOwner); any other account and signed-out callers get false.
  // Direct client calls to GET /api/account/session bypass the cross-request cache (allowTokenCache is internal-only).
  if(url.pathname==='/api/account/session'&&req.method==='GET'){
   const user=await authenticated(env.allowTokenCache===true&&!env.bypassTokenCache);
   const allowed=Boolean(user)&&await accountAllowed(user);
   return json({
    configured:true,
    user:env.includeVerificationFields===true?user:stripInternalUser(user),
    ai_access:Boolean(user)&&isAiOwner(user,env),
    ...(allowed?{realtime:{enabled:true,url:config.url,anonKey:config.key,tables:['dua_conversations','dua_messages','dua_agents','dua_artifacts','dua_artifact_versions']}}:{}),
   });
  }
  if(url.pathname==='/api/account/features'&&req.method==='GET')return json({passwordReset:true,emailAuth:!!owner,accountDeletion:!!privilegedKey(env.serviceRoleKey)});
  if(!['POST','PUT','DELETE'].includes(req.method))return json({error:'Method not allowed.'},405);
  if(url.pathname!=='/api/account/logout'){
   if(owner===null)return json({error:'Allowed account email setup is invalid.'},503);
   const idProblem=aiOwnerProblem(env);
   if(idProblem)return json({error:idProblem},503);
   if(!owner&&!ownerId)return json({error:'Owner account setup is required.'},503);
  }
  if(!(req.headers.get('content-type')||'').startsWith('application/json'))return json({error:'Use JSON.'},415);
  const raw=await req.text();if(Buffer.byteLength(raw)> (url.pathname==='/api/cloud'?4*1024*1024+1024:16384))return json({error:'Request too large.'},413);
  try{body=JSON.parse(raw||'{}');}catch{return json({error:'Invalid request.'},400);}if(!body||typeof body!=='object'||Array.isArray(body))return json({error:'Invalid request.'},400);
  if(['/api/account/reset-password','/api/auth/reset-password'].includes(url.pathname)){
   if(req.method!=='POST')return json({error:'Method not allowed.'},405);
   const limited=limitAuth(body);if(limited)return limited;
   if(!owner)return json({error:'Configure the owner email before using password reset.'},503);
   const email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
   if(!email||email.length>254||ownerEmail(email)!==email)return json({error:'Enter a valid email address.'},400);
   if(email!==owner)return ownerDenied();
   const redirectTarget=body.redirectTo||body.redirect_to;
   if(redirectTarget!==undefined){
    if(typeof redirectTarget!=='string'||!redirectTarget.trim()||redirectTarget.length>2048)return json({error:'Invalid redirect URL.'},400);
    let parsedUrl;try{parsedUrl=new URL(redirectTarget);}catch{return json({error:'Invalid redirect URL.'},400);}
    if(!['https:','http:'].includes(parsedUrl.protocol))return json({error:'Redirect URL must use http or https.'},400);
    const allowed=allowedWebOrigins(env);
    const canonicalOrigin=configuredPublicOrigin(env);
    if(canonicalOrigin)allowed.add(canonicalOrigin);
    if(!allowed.has(parsedUrl.origin))return json({error:'Redirect URL is not allowed.'},400);
   }
   const recoverBody={email};
   if(redirectTarget)recoverBody.redirect_to=redirectTarget;
   const query=redirectTarget?'?redirect_to='+encodeURIComponent(redirectTarget):'';
   const result=await request('/auth/v1/recover'+query,'POST',recoverBody);
   if(!result.response.ok){
    const msg=result.data?.msg||result.data?.message||result.data?.error_description||'Password reset request failed. Try again later.';
    return json({error:msg,retryAfter:result.response.status===429?60:undefined},result.response.status===429?429:400);
   }
   return json({ok:true,message:'Password reset email sent.'});
  }
  const emailAction=['/api/account/email-login','/api/account/password'].includes(url.pathname);
  if(emailAction){
   // The Dua AI website (served by dua-api itself) may sign in with email + password: only a
   // same-origin browser request (Origin equals this server's https origin; other origins were
   // rejected above). Password changes stay Android-only.
   const sameOriginWeb=!native&&req.headers.get('origin')===url.origin&&['','same-origin'].includes(req.headers.get('sec-fetch-site')||'');
   if(!native&&!web&&!(sameOriginWeb&&url.pathname==='/api/account/email-login'))return json({error:'Email authentication is only available from the Android app.'},400);
   if(!owner)return json({error:'Configure the owner email before using email authentication.'},503);
   if(req.method!==(url.pathname==='/api/account/password'?'PUT':'POST'))return json({error:'Method not allowed.'},405);
  }
  if(url.pathname==='/api/account/email-login'&&req.method==='POST'){
   const limited=limitAuth(body);if(limited)return limited;
   const email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
   if(!email||email.length>254||ownerEmail(email)!==email)return json({error:'Enter a valid email address.'},400);
   if(email!==owner)return ownerDenied();
   if(typeof body.password!=='string'||!body.password.trim()||body.password.length<1||body.password.length>128)
    return json({error:'Enter your password (up to 128 characters).'},400);
   const setting=await request('/auth/v1/settings','GET');
   if(!setting.response.ok||setting.data?.external?.email!==true||setting.data?.mailer_autoconfirm!==false)
    return json({error:'Enable Email auth and Confirm email in Supabase before using email authentication.'},503);
   const result=await request('/auth/v1/token?grant_type=password','POST',{email,password:body.password});
   if(!result.response.ok)return json({error:'Email sign-in failed. Check your credentials and confirm your email. Existing Google accounts can set an email password from Account.',retryAfter:result.response.status===429?60:undefined},result.response.status===429?429:400);
   const signedIn=validSession(result.data);
   const refused=signedIn.user.email_confirmed_at?await ownerOrDeny(verifiedUser(signedIn.user)):json({error:'Only the confirmed owner account can sign in.'},403);
   if(refused){
    try{await request('/auth/v1/logout?scope=local','POST',{},signedIn.access_token);}catch{}
    return refused;
   }
   return json(deliver(signedIn));
  }
  if(url.pathname==='/api/account/google-token'&&req.method==='POST'){
   const limited=limitAuth(body);if(limited)return limited;
   if(!native&&!web)return json({error:'Native Google sign-in is only available from the Android app.'},400);
   if(typeof body.idToken!=='string'||! /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(body.idToken)||body.idToken.length>8192||body.nonce!==undefined&&(typeof body.nonce!=='string'||! /^[A-Za-z0-9_-]{16,128}$/.test(body.nonce)))return json({error:'Google sign-in could not be verified. Try again.'},400);
   const result=await request('/auth/v1/token?grant_type=id_token','POST',{provider:'google',id_token:body.idToken,...(body.nonce?{nonce:body.nonce}:{})});
   if(!result.response.ok){const reason=String(result.data?.error_description||result.data?.msg||result.data?.message||result.data?.error||'').replace(/[^\x20-\x7e]/g,' ').slice(0,200);console.warn('[dua-auth] Google ID token rejected ('+result.response.status+')'+(reason?': '+reason:'.'));return json({error:'Google sign-in failed. Check that this Google account is allowed and try again.'},result.response.status===429?429:401);}
   const signedIn=validSession(result.data);
   const refused=await ownerOrDeny(verifiedUser(signedIn.user));if(refused){try{await request('/auth/v1/logout?scope=local','POST',{},signedIn.access_token);}catch{}return refused;}
   console.info('[dua-auth] Google native sign-in succeeded.');return json(deliver(signedIn));
  }
  if(url.pathname==='/api/account/refresh'&&req.method==='POST'){
   // Native (Android) sends the refresh token in the body. A listed web origin is refreshed from its
   // HttpOnly cookie only: a refreshToken in the body is ignored, never trusted.
   const limited=limitAuth(body);if(limited)return limited;
   const refresh=native?body.refreshToken:stored[cookieNames.refresh];if(typeof refresh!=='string'||refresh.length>10000||! /^[A-Za-z0-9._=-]+$/.test(refresh))return json({error:'Sign in again.'},401);
   const result=await request('/auth/v1/token?grant_type=refresh_token','POST',{refresh_token:refresh});if(!result.response.ok)return json({error:'Session expired. Sign in again.'},401);if(!await accountAllowed(verifiedUser(validSession(result.data).user)))return ownerDenied();return json(deliver(result.data));
  }
  if(url.pathname==='/api/account/logout'&&req.method==='POST'){
   evictCurrentTokens();
   let revoked=false;try{if(token){const result=await request('/auth/v1/logout?scope=local','POST',{},token);revoked=result.response.ok;}}catch{}
   if(!native)extraCookies=web?[webRefreshCookie(null,true)]:sessionCookies(null,true);return json({user:null,revoked,message:revoked?'Signed out on this device.':'Signed out locally; server revocation could not be confirmed.'});
  }
  const user=await authenticated(url.pathname!=='/api/account/delete'&&url.pathname!=='/api/account/password');if(!user)return json({error:'Sign in from Profile to continue.'},401);if(!await accountAllowed(user))return ownerDenied();
  if(url.pathname==='/api/account/phone'){
   if(req.method!=='PUT')return json({error:'Method not allowed.'},405);
   if(!owner)return json({error:'Configure the owner email before editing the phone number.'},503);
   if(body.expectedAccountId!==user.id)return json({error:'Account changed. Review the current account before editing the phone number.'},409);
   if(Object.keys(body).some(key=>!['phoneNumber','expectedAccountId'].includes(key)))return json({error:'Only the phone number can be updated here.'},400);
   if(typeof body.phoneNumber!=='string'||body.phoneNumber.length>64||!/^[+0-9(). -]*$/.test(body.phoneNumber))return json({error:'Use an international phone number with a country code, or leave it blank to remove it.'},400);
   const phoneNumber=body.phoneNumber.replace(/[(). -]/g,'');
   if(phoneNumber&&!/^\+[1-9][0-9]{6,14}$/.test(phoneNumber))return json({error:'Use an international phone number with a country code, or leave it blank to remove it.'},400);
   // Profile contact data only. Do not modify Supabase's verified phone, identities, email or password.
   evictCurrentTokens();
   const result=await request('/auth/v1/user','PUT',{data:{dua_phone_number:phoneNumber}},token);
   if(!result.response.ok)return json({error:'Phone number could not be saved. Retry or sign in again.',retryAfter:result.response.status===429?60:undefined},result.response.status===429?429:502);
   const updated=publicUser(result.data);
   if(updated.id!==user.id||!await accountAllowed(verifiedUser(result.data))||updated.phoneNumber!==phoneNumber)throw Error('Invalid phone update response');
   return json({phoneUpdated:true,ownerId:user.id,user:updated});
  }
  if(url.pathname==='/api/account/profile'){
   // Full profile stored in Supabase user_metadata (owner only).
   if(req.method!=='PUT')return json({error:'Method not allowed.'},405);
   if(body.expectedAccountId!==user.id)return json({error:'Account changed. Review the current account before editing your name.'},409);
   const allowedKeys=['displayName','expectedAccountId','about','username','links','location','gender','tags','avatarUrl'];
   if(Object.keys(body).some(key=>!allowedKeys.includes(key)))return json({error:'Only profile fields can be updated here.'},400);
   const meta={};
   if(body.displayName!==undefined){
    if(typeof body.displayName!=='string'||body.displayName.length>200||PROFILE_SINGLE_CTRL.test(body.displayName))return json({error:'Use a name of 1\u201360 characters.'},400);
    const displayName=body.displayName.normalize('NFC').replace(/\s+/g,' ').trim();
    if(!displayName||displayName.length>60)return json({error:'Use a name of 1\u201360 characters.'},400);
    meta.full_name=displayName;
   }
   if(body.about!==undefined){
    if(typeof body.about!=='string'||body.about.length>280||PROFILE_CTRL.test(body.about))return json({error:'About must be up to 280 characters.'},400);
    meta.dua_about=body.about.trim();
   }
   if(body.username!==undefined){
    if(typeof body.username!=='string'||(body.username.trim()&&!/^[a-zA-Z0-9_.-]{2,32}$/.test(body.username.trim())))return json({error:'Use 2\u201332 letters, numbers, dots, hyphens, or underscores for username.'},400);
    meta.dua_username=body.username.trim().toLowerCase();
   }
   if(body.links!==undefined){
    if(typeof body.links!=='string'||body.links.length>240||PROFILE_SINGLE_CTRL.test(body.links))return json({error:'Links must be up to 240 characters.'},400);
    meta.dua_links=body.links.trim();
   }
   if(body.location!==undefined){
    if(typeof body.location!=='string'||body.location.length>80||PROFILE_SINGLE_CTRL.test(body.location))return json({error:'Location must be up to 80 characters.'},400);
    meta.dua_location=body.location.trim();
   }
   if(body.gender!==undefined){
    if(typeof body.gender!=='string'||body.gender.length>32||PROFILE_SINGLE_CTRL.test(body.gender))return json({error:'Gender must be up to 32 characters.'},400);
    meta.dua_gender=body.gender.trim();
   }
   if(body.tags!==undefined){
    if(!Array.isArray(body.tags)||body.tags.length>8||body.tags.some(t=>typeof t!=='string'||t.trim().length>24||PROFILE_SINGLE_CTRL.test(t)))return json({error:'Use up to 8 tags of at most 24 characters.'},400);
    meta.dua_tags=cleanTags(body.tags);
   }
   if(body.avatarUrl!==undefined){
    if(typeof body.avatarUrl!=='string'||(body.avatarUrl.trim()&&(!/^https:\/\/\S+$/.test(body.avatarUrl.trim())||body.avatarUrl.trim().length>2048)))return json({error:'Avatar URL must be an https URL or blank.'},400);
    meta.avatar_url=body.avatarUrl.trim();
   }
   if(!Object.keys(meta).length)return json({error:'No profile field to update.'},400);
   evictCurrentTokens();
   const result=await request('/auth/v1/user','PUT',{data:meta},token);
   if(!result.response.ok)return json({error:'Profile could not be saved. Retry or sign in again.',retryAfter:result.response.status===429?60:undefined},result.response.status===429?429:502);
   const updated=publicUser(result.data);
   if(updated.id!==user.id||!await accountAllowed(verifiedUser(result.data))||(meta.full_name!==undefined&&updated.displayName!==meta.full_name))throw Error('Invalid profile update response');
   return json({profileUpdated:true,user:updated});
  }
  if(url.pathname==='/api/account/password'&&req.method==='PUT'){
   const limited=limitAuth(body);if(limited)return limited;
   if(body.expectedAccountId!==user.id)return json({error:'Account changed. Review the current account before setting a password.'},409);
   if(typeof body.password!=='string'||!body.password.trim()||body.password.length<8||body.password.length>128)return json({error:'Use a password with 8\u2013128 characters.'},400);
   const setting=await request('/auth/v1/settings','GET');
   if(!setting.response.ok||setting.data?.external?.email!==true||setting.data?.mailer_autoconfirm!==false)
    return json({error:'Enable Email auth and Confirm email in Supabase before using email authentication.'},503);
   evictCurrentTokens();
   const result=await request('/auth/v1/user','PUT',{password:body.password},token);
   if(!result.response.ok)return json({error:'Password could not be set. Check the password policy or sign in again with Google and retry.',retryAfter:result.response.status===429?60:undefined},result.response.status===429?429:400);
   const updated=publicUser(result.data);
   if(updated.id!==user.id||!await accountAllowed(verifiedUser(result.data))||!result.data.email_confirmed_at)throw Error('Invalid password update response');
   return json({passwordUpdated:true,ownerId:user.id,message:'Email password set for this account. Google sign-in remains available.'});
  }
  if(url.pathname==='/api/account/delete'&&req.method==='DELETE'){
   if(body.expectedAccountId!==user.id)return json({error:'Account changed. Review the account shown in Profile before deleting.'},409);
   if(body.confirmation!=='DELETE MY ACCOUNT')return json({error:'Type DELETE MY ACCOUNT to confirm permanent account and cloud data deletion.'},400);const serviceKey=privilegedKey(env.serviceRoleKey);if(!serviceKey)return json({error:'Account deletion is not configured. The server needs its Supabase admin key.'},503);
   // Best effort: remove this user's stored files first (Storage objects are not removed with the auth user).
   try{const storage=await import('./storage.mjs');const files=storage.storageConfig({SUPABASE_URL:config.url,SUPABASE_ANON_KEY:config.key,DUA_FILES_BUCKET:env.filesBucket});if(files.enabled&&token){const list=await storage.listOwnerFiles(files,token,user.id.toLowerCase(),{fetcher,signal:req.signal});if(list.length)await storage.removeFiles(files,token,list.map(file=>file.path),{fetcher,signal:req.signal});}}catch{}
   // Only this verified user's id is used. Never accept an owner id from request JSON.
   evictCurrentTokens();
   const result=await fetcher(config.url+'/auth/v1/admin/users/'+encodeURIComponent(user.id),{method:'DELETE',headers:{apikey:serviceKey,Authorization:'Bearer '+serviceKey,'Content-Type':'application/json'},body:JSON.stringify({should_soft_delete:false}),signal:AbortSignal.any([req.signal,AbortSignal.timeout(15000)]),redirect:'error'});if(!result.ok)return json({error:'Account deletion failed. The account and local data may still be available. Check Profile before retrying.'},502);if(!native)extraCookies=web?[webRefreshCookie(null,true)]:sessionCookies(null,true);return json({user:null,deleted:true,message:'Account deleted. Its server snapshot and request usage were deleted. The phone cache remains until cleared.'});
  }
  if((url.pathname==='/api/cloud'&&(req.method==='PUT'||req.method==='DELETE'))||(url.pathname==='/api/cloud/chat'&&req.method==='DELETE')){
   // Cloud snapshots stay owner-only.
   if(!ownerAllowed(user))return ownerDenied();
   const deleteChat=url.pathname==='/api/cloud/chat';
   if(deleteChat&&!owner)return json({error:'Owner account setup is required for chat deletion.'},503);
   if(deleteChat&&(body.expectedAccountId!==user.id||body.confirmation!=='DELETE CHAT'))return json({error:'Confirm chat deletion from the current signed-in account.'},409);
   if(deleteChat&&(typeof body.chatId!=='string'||!body.chatId.trim()||body.chatId.length>200))return json({error:'Choose a valid chat to delete.'},400);
   if(body.expectedAccountId!==undefined&&body.expectedAccountId!==user.id)return json({error:'Account changed. Review the cloud snapshot again.'},409);
   if(!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0||body.expectedRevision>2147483647)return json({error:'Review the cloud version before changing it.'},400);
   let snapshot;try{if(!deleteChat)snapshot=validateCloudSnapshot(req.method==='DELETE'?{format:'dua-cloud-snapshot',version:1,chats:[],memory:[]}:body.snapshot);}catch(error){return json({error:error.message},400);}
   // Read through this verified account's RLS before the revision-checked RPC. The RPC still
   // rejects a concurrent change between this read and write; no other chats are overwritten.
   const stored=await request('/rest/v1/dua_cloud_snapshots?select=revision,payload,updated_at&owner_id=eq.'+encodeURIComponent(user.id),'GET',undefined,token);
   if(!stored.response.ok)return json({error:'Cloud history could not be checked. Retry without changing the phone cache.'},503);
   let remote;try{
    if(!Array.isArray(stored.data)||stored.data.length>1)throw Error();
    const row=stored.data[0];if(row&&(!Number.isSafeInteger(row.revision)||row.revision<1||row.revision>2147483647))throw Error();
    remote={revision:row?.revision||0,snapshot:row?validateCloudSnapshot(row.payload):{format:'dua-cloud-snapshot',version:1,chats:[],memory:[]}};
   }catch{return json({error:'Cloud history needs review. No server data was changed.'},503);}
   if(remote.revision!==body.expectedRevision)return json({error:'Cloud changed on another device. Refresh and review before retrying.',revision:remote.revision},409);
   const deleted=new Set(remote.snapshot.deletedChatIds||[]);
   if(deleteChat){
    if(deleted.has(body.chatId))return json({ownerId:user.id,chatId:body.chatId,revision:remote.revision,deletedChatIds:[...deleted].sort(),deleted:true});
    if(deleted.size>=10_000)return json({error:'Deletion history limit reached. No chat was changed.'},409);
    deleted.add(body.chatId);
    snapshot={...remote.snapshot,chats:remote.snapshot.chats.filter(chat=>chat.id!==body.chatId)};
   }else if(snapshot.chats.some(chat=>deleted.has(chat.id))){
    return json({error:'This upload contains a deleted chat. Download current cloud history before uploading.',revision:remote.revision},409);
   }
   // Legacy clients cannot express unpin: preserve the server flag when they omit it.
   if(!deleteChat&&req.method==='PUT'){
    const serverPins=new Map(remote.snapshot.chats.map(chat=>[chat.id,chat.pinned]));
    snapshot.chats=snapshot.chats.map(chat=>chat.pinned===undefined&&serverPins.get(chat.id)!==undefined?{...chat,pinned:serverPins.get(chat.id)}:chat);
   }
   // Project deletion is a retained definition/tombstone: stale APKs may not resurrect it or its source links.
   if (!deleteChat && req.method === 'PUT') {
    const removed = (remote.snapshot.projects || []).filter(p => p.details?.deleted);
    if (removed.length) snapshot.projects = [...(snapshot.projects || []).filter(p => !removed.some(r => r.id === p.id)), ...removed];
    if ((snapshot.projects || []).some(p => (p.sources || []).some(f => !ownsPath(f.path, user.id)))) return json({error:'A project source belongs to another account.'},403);
   }
   // Only the server creates deletion IDs. Older clients may omit them, but cannot remove them.
   delete snapshot.deletedChatIds;
   if(deleted.size)snapshot.deletedChatIds=[...deleted].sort();
   try{snapshot=validateCloudSnapshot(snapshot);}catch(error){return json({error:error.message},400);}
   const result=await request('/rest/v1/rpc/dua_write_cloud_snapshot','POST',{expected_revision:body.expectedRevision,next_payload:snapshot},token);if(!result.response.ok)return json({error:'Cloud database setup or saving failed. Local data was kept.'},503);
   if(result.data?.conflict)return json({error:'Cloud changed on another device. Download and review before uploading.',revision:result.data.revision},409);
   if(!Number.isSafeInteger(result.data?.revision)||result.data.revision<=remote.revision||result.data.revision>2147483647)throw Error('Invalid revision');
   return deleteChat?json({ownerId:user.id,chatId:body.chatId,revision:result.data.revision,deletedChatIds:[...deleted].sort(),deleted:true}):json({revision:result.data.revision});
  }
  return json({error:'Not found.'},404);
 }catch(error){return json({error:error?.name==='AbortError'||error?.name==='TimeoutError'?'Account request timed out. Retry.':'Account service unavailable. Retry without changing local data.'},502);}
}
export async function handleCloudRead(req,env={}){
 const url=new URL(req.url);
 if(!requestOriginAllowed(req,url,env))return Response.json({error:'Request origin is not allowed.'},{status:403,headers:{'Cache-Control':'no-store'}});
 const config=configuration(env);
 if(!config)return Response.json({error:'Supabase account setup is not configured.'},{status:503,headers:{'Cache-Control':'no-store'}});
 const {email:owner,id:ownerId}=aiOwnerSettings(env);
 if(owner===null)return Response.json({error:'Allowed account email setup is invalid.'},{status:503,headers:{'Cache-Control':'no-store'}});
 const idProblem=aiOwnerProblem(env);
 if(idProblem)return Response.json({error:idProblem},{status:503,headers:{'Cache-Control':'no-store'}});
 if(!owner&&!ownerId)return Response.json({error:'Owner account setup is required.'},{status:503,headers:{'Cache-Control':'no-store'}});
 // bypassCache: skip request-scoped reuse and the token cache so the session is verified fresh against Supabase.
 const bypass=env.bypassCache===true;
 const reused=bypass?null:matchVerifiedAuth(env.auth||getRequestAuth(),req,config.url);
 let user,token,fresh=[];
 if(reused){
  user=reused.user;
  token=reused.token;
  if(!isAiOwner(user,env)){console.warn('[dua-access] Cloud read from non-allowed account rejected (403).');return Response.json({error:'Only the configured personal account can use this Dua server.'},{status:403,headers:{'Cache-Control':'no-store'}});}
 }else{
  // Reuse authenticated account validation; then forward the same access token through RLS.
  const session=await handleAccount(new Request(new URL('/api/account/session',req.url),{headers:req.headers,signal:req.signal}),{...env,allowTokenCache:!bypass,bypassTokenCache:bypass||env.bypassTokenCache===true,includeVerificationFields:true});const details=await session.json();
  if(!session.ok)return Response.json(details,{status:session.status,headers:{'Cache-Control':'no-store'}});
  if(!details.configured)return Response.json({error:'Supabase account setup is not configured.'},{status:503,headers:{'Cache-Control':'no-store'}});
  if(!details.user)return Response.json({error:'Sign in from Profile to continue.'},{status:401,headers:{'Cache-Control':'no-store'}});
  if(!isAiOwner(details.user,env)){console.warn('[dua-access] Cloud read from non-allowed account rejected (403).');return Response.json({error:'Only the configured personal account can use this Dua server.'},{status:403,headers:{'Cache-Control':'no-store'}});}
  user=details.user;
  token=req.headers.get('authorization')?.replace(/^Bearer /,'')||cookies(req)[cookieNames.access];
  fresh=session.headers.getSetCookie?.()||[];
  let refreshed=false;
  for(const value of fresh)if(value.startsWith(cookieNames.access+'=')){token=value.split(';')[0].slice(cookieNames.access.length+1);refreshed=true;}
  if(!bypass)setRequestAuth({user,token,role:'owner',url:config.url,refreshed});
 }
 const headers=new Headers({'Cache-Control':'no-store','Content-Type':'application/json'});fresh.forEach(value=>headers.append('Set-Cookie',value));
 try{const response=await (env.fetcher||fetch)(config.url+'/rest/v1/dua_cloud_snapshots?select=revision,payload,updated_at&owner_id=eq.'+encodeURIComponent(user.id),{headers:{apikey:config.key,Authorization:'Bearer '+token},signal:AbortSignal.any([req.signal,AbortSignal.timeout(15000)]),redirect:'error'});if(!response.ok)return new Response(JSON.stringify({error:'Cloud database setup is not finished.'}),{status:503,headers});const rows=await response.json();if(!Array.isArray(rows)||rows.length>1)throw Error('Invalid snapshot');const row=rows[0];if(row&&(!Number.isSafeInteger(row.revision)||row.revision<1||row.revision>2147483647))throw Error('Invalid revision');const snapshot=row?validateCloudSnapshot(row.payload):{format:'dua-cloud-snapshot',version:1,chats:[],memory:[]};return new Response(JSON.stringify({ownerId:user.id,revision:row?.revision||0,snapshot}),{headers});}catch{return new Response(JSON.stringify({error:'Cloud could not be loaded. Local data was kept.'}),{status:502,headers});}
}
