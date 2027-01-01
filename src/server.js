import express from "express";
import pino from "pino";
import QRCode from "qrcode";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import * as BaileysModule from "@whiskeysockets/baileys";
const baileysDefault = BaileysModule.default;
const baileysNestedDefault = baileysDefault && typeof baileysDefault === "object" ? baileysDefault.default : undefined;
const baileysExports = {
  ...BaileysModule,
  ...(baileysDefault && typeof baileysDefault === "object" ? baileysDefault : {}),
  ...(baileysNestedDefault && typeof baileysNestedDefault === "object" ? baileysNestedDefault : {})
};
const makeWASocket = [
  baileysDefault,
  baileysNestedDefault,
  BaileysModule.makeWASocket,
  baileysExports.makeWASocket
].find(value => typeof value === "function");
const { Browsers, DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } = baileysExports;
if (typeof makeWASocket !== "function") {
  throw new Error("Baileys export resolution failed: no callable default or makeWASocket export; exports=" + Object.keys(baileysExports).join(","));
}

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR=process.env.DATA_DIR||"/data",AUTH_DIR=path.join(DATA_DIR,"auth");
const PORT=Number(process.env.PORT||3000),INTERNAL_API_KEY=process.env.INTERNAL_API_KEY;
const SUPABASE_URL=process.env.SUPABASE_URL,PUBLISHABLE_KEY=process.env.SUPABASE_PUBLISHABLE_KEY;
const QR_PROCESSOR_URL=process.env.QR_PROCESSOR_URL,QR_PROCESSOR_KEY=process.env.QR_PROCESSOR_KEY;
const logger=pino({level:process.env.LOG_LEVEL||"info"}),app=express();
app.disable("x-powered-by");
app.set("trust proxy",1);
app.use((req,res,next)=>{
  res.setHeader("X-Content-Type-Options","nosniff");
  res.setHeader("X-Frame-Options","DENY");
  res.setHeader("Referrer-Policy","no-referrer");
  res.setHeader("Permissions-Policy","camera=(), microphone=(), geolocation=()");
  if(req.path.startsWith("/api/")||req.path.startsWith("/internal/"))res.setHeader("Cache-Control","no-store");
  next();
});
const rateBuckets=new Map();
function rateLimit({windowMs,max}){
  return (req,res,next)=>{
    const now=Date.now(),key=String(req.ip||req.socket.remoteAddress||"unknown")+":"+req.method+":"+req.baseUrl+req.path;
    let bucket=rateBuckets.get(key);
    if(!bucket||bucket.resetAt<=now){bucket={count:0,resetAt:now+windowMs};rateBuckets.set(key,bucket);}
    bucket.count++;
    if(rateBuckets.size>10000){for(const [k,v] of rateBuckets)if(v.resetAt<=now)rateBuckets.delete(k);}
    if(bucket.count>max){res.setHeader("Retry-After",String(Math.max(1,Math.ceil((bucket.resetAt-now)/1000))));return res.status(429).json({error:"too_many_requests"});}
    next();
  };
}
app.use(express.json({limit:"64kb",strict:true}));
app.use((req,res,next)=>{const origin=req.headers.origin||"";if(origin==="https://mando-ai-merchants.vercel.app"||origin==="https://mando-ai-merchants-c8hzefx4f-wwwmandotreding111-stack.vercel.app"){res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");res.setHeader("Access-Control-Allow-Headers","authorization,content-type");res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");}if(req.method==="OPTIONS")return res.sendStatus(204);next();});
const sessions=new Map();
const validStoreId=v=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(v||""));
const safeEqual=(a,b)=>{const aa=Buffer.from(String(a||"")),bb=Buffer.from(String(b||""));return aa.length===bb.length&&crypto.timingSafeEqual(aa,bb)};
const requireInternal=(req,res,next)=>{if(!INTERNAL_API_KEY||!safeEqual(req.get("x-mando-internal-key"),INTERNAL_API_KEY))return res.status(401).json({error:"unauthorized"});next();};
function clientFor(req){if(!SUPABASE_URL||!PUBLISHABLE_KEY)throw new Error("service_not_configured");const token=String(req.get("authorization")||"").replace(/^Bearer\s+/i,"");if(!token)throw new Error("unauthorized");return {token,db:createClient(SUPABASE_URL,PUBLISHABLE_KEY,{global:{headers:{Authorization:"Bearer "+token}},auth:{persistSession:false,autoRefreshToken:false}})};}
async function merchant(req,storeId){
  if(!validStoreId(storeId))throw new Error("invalid_store_id");
  const {token,db}=clientFor(req);
  const {data:user,error:authError}=await db.auth.getUser(token);
  if(authError||!user?.user)throw new Error("unauthorized");
  const {data:store,error}=await db.from("stores").select("id,owner_id,status").eq("id",storeId).maybeSingle();
  if(error||!store)throw new Error("store_forbidden");
  if(store.owner_id!==user.user.id){
    const {data:admin,error:adminError}=await db.from("platform_admins").select("user_id").eq("user_id",user.user.id).maybeSingle();
    if(adminError||!admin)throw new Error("store_forbidden");
  }
  return {db,store,user:user.user};
}
async function saveQrState(db,storeId,fields){const {data:old}=await db.from("store_whatsapp_qr_settings").select("auto_reply_enabled").eq("store_id",storeId).maybeSingle();const {error}=await db.from("store_whatsapp_qr_settings").upsert({store_id:storeId,auto_reply_enabled:old?.auto_reply_enabled??false,...fields,updated_at:new Date().toISOString()});if(error)throw error;}
async function processInbound(storeId,msg){
  if(!QR_PROCESSOR_URL||!QR_PROCESSOR_KEY){logger.error({storeId,processorUrlConfigured:!!QR_PROCESSOR_URL,processorKeyConfigured:!!QR_PROCESSOR_KEY},"QR processor configuration missing");return;}
  const key=msg?.key||{},remote=String(key.remoteJid||"");
  if(key.fromMe||remote==="status@broadcast")return;
  const isPn=remote.endsWith("@s.whatsapp.net"),isLid=remote.endsWith("@lid");
  if(!isPn&&!isLid)return;
  let phoneJid=isPn?remote:String(key.remoteJidAlt||key.senderPn||"");
  if(isLid&&!phoneJid.endsWith("@s.whatsapp.net")){
    try{phoneJid=String(await sessions.get(storeId)?.socket?.signalRepository?.lidMapping?.getPNForLID?.(remote)||"");}catch(error){logger.warn({storeId,error:String(error)},"Could not resolve WhatsApp LID to phone number");}
  }
  const phone=(phoneJid.endsWith("@s.whatsapp.net")?phoneJid:remote).split("@")[0].split(":")[0].replace(/\D/g,"");
  if(phone.length<8||phone.length>15){logger.warn({storeId,addressing:isLid?"lid":"pn",messageId:String(key.id||""),phoneResolved:phoneJid.endsWith("@s.whatsapp.net")},"Inbound WhatsApp sender could not be mapped to a customer identifier");return;}
  logger.info({storeId,addressing:isLid?"lid":"pn",phoneResolved:phoneJid.endsWith("@s.whatsapp.net"),messageId:String(key.id||"")},"Inbound WhatsApp message received");
  const m=msg.message||{},text=String(m.conversation||m.extendedTextMessage?.text||m.imageMessage?.caption||m.videoMessage?.caption||m.documentMessage?.caption||"").slice(0,4000);
  const messageId=String(msg?.key?.id||"");if(!messageId)return;
  try{
    const response=await fetch(QR_PROCESSOR_URL,{method:"POST",headers:{"Content-Type":"application/json","x-mando-qr-key":QR_PROCESSOR_KEY},body:JSON.stringify({store_id:storeId,phone,message_id:messageId,text})});
    const result=await response.json();logger.info({storeId,processorStatus:response.status,ignored:result?.ignored===true,reason:String(result?.reason||""),messageCount:Array.isArray(result?.messages)?result.messages.length:0,expired:result?.expired===true},"QR processor response");if(!response.ok)throw new Error(result?.error||"processor_failed");
    if(Array.isArray(result.messages)){const record=sessions.get(storeId);if(!record?.socket||record.status!=="connected"){logger.warn({storeId,socketReady:!!record?.socket,status:record?.status||"missing"},"WhatsApp socket unavailable for outbound reply");return;}for(const item of result.messages){if(item.type==="image"&&item.url)await record.socket.sendMessage(remote,{image:{url:item.url},caption:String(item.caption||"")});else if(item.type==="text"&&item.text)await record.socket.sendMessage(remote,{text:String(item.text).slice(0,4000)});}logger.info({storeId,messageCount:result.messages.length},"WhatsApp reply sent");}
  }catch(error){logger.error({storeId,error:String(error)},"Inbound message processing failed");}
}
async function connectStore(storeId){
  if(!validStoreId(storeId))throw new Error("invalid_store_id");
  const existing=sessions.get(storeId);if(existing?.socket&&["connecting","connected","qr"].includes(existing.status))return existing;
  const authPath=path.join(AUTH_DIR,storeId);await fs.mkdir(authPath,{recursive:true});
  const {state,saveCreds}=await useMultiFileAuthState(authPath);let version;
  try{version=(await fetchLatestBaileysVersion()).version;}catch(error){logger.warn({error:String(error)},"Could not fetch WhatsApp Web version");}
  const record={status:"connecting",qr:null,socket:null,connectedPhone:null,lastError:null,updatedAt:new Date().toISOString()};sessions.set(storeId,record);
  const socket=makeWASocket({auth:state,version,logger:pino({level:"silent"}),browser:Browsers.macOS("Desktop"),markOnlineOnConnect:false,syncFullHistory:false,generateHighQualityLinkPreview:false});
  record.socket=socket;socket.ev.on("creds.update",saveCreds);
  socket.ev.on("messages.upsert",async event=>{if(event.type==="notify")for(const message of event.messages||[])await processInbound(storeId,message);});
  socket.ev.on("connection.update",async update=>{
    if(update.qr){try{record.qr=await QRCode.toDataURL(update.qr,{margin:1,width:300});}catch{record.lastError="qr_generation_failed";}record.status="qr";record.updatedAt=new Date().toISOString();}
    if(update.connection==="open"){record.status="connected";record.qr=null;record.connectedPhone=String(socket.user?.id||"").split("@")[0].split(":")[0].replace(/\\D/g,"")||null;record.lastError=null;record.updatedAt=new Date().toISOString();}
    if(update.connection==="close"){const code=update.lastDisconnect?.error?.output?.statusCode;record.status=code===DisconnectReason.loggedOut?"logged_out":"disconnected";record.connectedPhone=null;record.lastError=String(code||"connection_closed");record.qr=null;record.socket=null;record.updatedAt=new Date().toISOString();if(code!==DisconnectReason.loggedOut)setTimeout(()=>connectStore(storeId).catch(e=>logger.error({storeId,error:String(e)},"Reconnect failed")),4000);}
  });
  return record;
}
app.get("/health",(_req,res)=>res.json({ok:true,service:"mando-ai-whatsapp-qr",time:new Date().toISOString()}));
app.use("/internal",requireInternal,rateLimit({windowMs:60_000,max:120}));
app.post("/internal/sessions/:storeId/start",async(req,res)=>{try{const record=await connectStore(req.params.storeId);res.status(202).json({storeId:req.params.storeId,status:record.status});}catch(error){res.status(400).json({error:error.message||"start_failed"});}});
app.get("/internal/sessions/:storeId",(req,res)=>{const r=sessions.get(req.params.storeId);if(!r)return res.json({storeId:req.params.storeId,status:"not_connected"});res.json({storeId:req.params.storeId,status:r.status,qrDataUrl:r.status==="qr"?r.qr:null,connectedPhone:r.connectedPhone||null,lastError:r.lastError,updatedAt:r.updatedAt});});
app.post("/internal/sessions/:storeId/disconnect",async(req,res)=>{const storeId=req.params.storeId;if(!validStoreId(storeId))return res.status(400).json({error:"invalid_store_id"});const r=sessions.get(storeId);if(r?.socket){try{await r.socket.logout();}catch{}try{r.socket.end(undefined);}catch{}}sessions.delete(storeId);await fs.rm(path.join(AUTH_DIR,storeId),{recursive:true,force:true});res.json({storeId,status:"disconnected"});});
app.post("/internal/sessions/:storeId/test-message",async(req,res)=>{const {storeId}=req.params,{phone,message}=req.body||{},r=sessions.get(storeId);if(!r||r.status!=="connected"||!r.socket)return res.status(409).json({error:"whatsapp_not_connected"});const digits=String(phone||"").replace(/\D/g,"");if(digits.length<8||digits.length>15)return res.status(400).json({error:"invalid_phone"});if(typeof message!=="string"||!message.trim()||message.length>1000)return res.status(400).json({error:"invalid_message"});try{await r.socket.sendMessage(digits+"@s.whatsapp.net",{text:message.trim()});res.json({sent:true});}catch{res.status(502).json({error:"send_failed"});}});
app.post("/api/qr/start",rateLimit({windowMs:10*60_000,max:8}),async(req,res)=>{try{const storeId=String(req.body?.store_id||"");const {db,store}=await merchant(req,storeId);if(store.status!=="active")return res.status(403).json({error:"store_not_active"});const record=await connectStore(storeId);await saveQrState(db,storeId,{connection_status:record.status==="connected"?"connected":"connecting",connected_phone:record.connectedPhone||null,last_error:null});res.status(202).json({store_id:storeId,status:record.status});}catch(e){res.status(e.message==="unauthorized"?401:e.message==="store_forbidden"?403:400).json({error:e.message||"start_failed"});}});
app.get("/api/qr/status",rateLimit({windowMs:60_000,max:90}),async(req,res)=>{try{const storeId=String(req.query.store_id||"");const {db}=await merchant(req,storeId);let record=sessions.get(storeId);if(!record){const authPath=path.join(AUTH_DIR,storeId);const hasAuth=await fs.access(authPath).then(()=>true).catch(()=>false);if(hasAuth)record=await connectStore(storeId);}const status=record?.status||"not_connected";await saveQrState(db,storeId,{connection_status:status,connected_phone:record?.connectedPhone||null,last_error:record?.lastError||null});res.json({store_id:storeId,status,qr_data_url:status==="qr"?record.qr:null,connected_phone:record?.connectedPhone||null,last_error:record?.lastError||null,updated_at:record?.updatedAt||null});}catch(e){res.status(e.message==="unauthorized"?401:e.message==="store_forbidden"?403:400).json({error:e.message||"status_failed"});}});
app.post("/api/qr/auto-reply",rateLimit({windowMs:5*60_000,max:20}),async(req,res)=>{try{const storeId=String(req.body?.store_id||""),enabled=req.body?.enabled===true;const {db,store}=await merchant(req,storeId);const record=sessions.get(storeId);if(enabled&&store.status!=="active")return res.status(403).json({error:"store_not_active"});if(enabled&&(!record||record.status!=="connected"))return res.status(409).json({error:"connect_whatsapp_first"});await saveQrState(db,storeId,{auto_reply_enabled:enabled,connection_status:record?.status||"not_connected",last_error:null});res.json({ok:true,auto_reply_enabled:enabled});}catch(e){res.status(e.message==="unauthorized"?401:e.message==="store_forbidden"?403:400).json({error:e.message||"setting_failed"});}});
app.post("/api/qr/disconnect",rateLimit({windowMs:10*60_000,max:6}),async(req,res)=>{try{const storeId=String(req.body?.store_id||"");const {db}=await merchant(req,storeId);const record=sessions.get(storeId);if(record?.socket){try{await record.socket.logout();}catch{}try{record.socket.end(undefined);}catch{}}sessions.delete(storeId);await fs.rm(path.join(AUTH_DIR,storeId),{recursive:true,force:true});await saveQrState(db,storeId,{connection_status:"not_connected",auto_reply_enabled:false,connected_phone:null,last_error:null});res.json({ok:true,status:"not_connected"});}catch(e){res.status(e.message==="unauthorized"?401:e.message==="store_forbidden"?403:400).json({error:e.message||"disconnect_failed"});}});
app.post("/api/qr/test",rateLimit({windowMs:5*60_000,max:10}),async(req,res)=>{try{const storeId=String(req.body?.store_id||""),phone=String(req.body?.phone||"").replace(/\D/g,""),message=String(req.body?.message||"");const {store}=await merchant(req,storeId);if(store.status!=="active")return res.status(403).json({error:"store_not_active"});const record=sessions.get(storeId);if(!record||record.status!=="connected"||!record.socket)return res.status(409).json({error:"whatsapp_not_connected"});if(phone.length<8||phone.length>15||!message.trim()||message.length>1000)return res.status(400).json({error:"invalid_test_message"});await record.socket.sendMessage(phone+"@s.whatsapp.net",{text:message});res.json({sent:true});}catch(e){res.status(e.message==="unauthorized"?401:e.message==="store_forbidden"?403:400).json({error:e.message||"test_failed"});}});
app.use((error,_req,res,_next)=>{logger.error({error:String(error)},"Unhandled request error");res.status(500).json({error:"internal_error"});});
await fs.mkdir(AUTH_DIR,{recursive:true});app.listen(PORT,"0.0.0.0",()=>logger.info({port:PORT},"MANDO AI QR service listening"));
for(const entry of await fs.readdir(AUTH_DIR,{withFileTypes:true}).catch(()=>[])){if(entry.isDirectory()&&validStoreId(entry.name))connectStore(entry.name).catch(error=>logger.error({storeId:entry.name,error:String(error)},"Session restore failed"));}
