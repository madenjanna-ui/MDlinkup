"use strict";
// Isolated experimental MaDenFlow scheduler. RAM only on Render Free.
const crypto = require("node:crypto");
const ORIGIN="https://madenjanna-ui.github.io";
const MAX_DEVICES=100, MAX_JOBS=1000, MAX_BODY=300000;
function createPlannerPush({send,publicKey,privateKey,clock=Date.now,auto=true}={}) {
  const devices=new Map(), endpointOwners=new Map();
  const keyOK=!!(publicKey&&privateKey);
  const hostOK=h=>h==="fcm.googleapis.com"||h==="web.push.apple.com"||h.endsWith(".push.apple.com")||h==="updates.push.services.mozilla.com"||h==="push.services.mozilla.com";
  function cleanSubscription(s) {
    if(typeof s?.endpoint!=="string"||s.endpoint.length>2048)throw Error("subscription");
    const u=new URL(s.endpoint);
    if(u.protocol!=="https:"||u.username||u.password||u.port||u.hash||!hostOK(u.hostname))throw Error("endpoint");
    if(!/^[A-Za-z0-9_-]{87}$/.test(s.keys?.p256dh||"")||!/^[A-Za-z0-9_-]{22}$/.test(s.keys?.auth||""))throw Error("keys");
    return {endpoint:u.href,keys:{p256dh:s.keys.p256dh,auth:s.keys.auth}};
  }
  function reply(res,status,data) {res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store","Access-Control-Allow-Origin":ORIGIN,"Access-Control-Allow-Headers":"Content-Type, Authorization","Access-Control-Allow-Methods":"GET,POST,DELETE,OPTIONS","Vary":"Origin"});res.end(JSON.stringify(data));}
  async function body(req){let size=0,parts=[];for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY)throw Error("body too large");parts.push(chunk);}return JSON.parse(Buffer.concat(parts).toString("utf8"));}
  function remove(id){const d=devices.get(id);if(d){endpointOwners.delete(d.sub.endpoint);devices.delete(id);}}
  let busy=false;
  async function tick(){
    if(busy||!keyOK)return;busy=true;
    try{
      const now=clock();
      for(const [id,d] of devices){
        if(now-d.updated>31*86400000){remove(id);continue}
        for(const [k,t] of d.sent)if(t<now-86400000)d.sent.delete(k);
        for(const [k,j] of d.jobs){
          if(j.due<now-3600000||d.sent.has(k)){d.jobs.delete(k);continue}
          if(j.due>now||j.retry>now)continue;
          try {
            await send(d.sub,JSON.stringify({type:"madenflow-reminder",tag:"madenflow-"+k,body:j.body}),{TTL:3600,urgency:"high",timeout:10000,vapidDetails:{subject:"https://madenjanna-ui.github.io/planner-5.1/",publicKey,privateKey}});
            d.sent.set(k,now);d.jobs.delete(k);
          } catch(e) {
            if([404,410].includes(e.statusCode)){remove(id);break;}
            j.retry=now+60000;
          }
        }
      }
    }finally{busy=false}
  }
  if(auto)setInterval(()=>{tick().catch(()=>{})},5000).unref();
  async function handle(req,res){
    try{
      if(req.headers.origin&&req.headers.origin!==ORIGIN)return reply(res,403,{error:"origin"});
      if(req.method==="OPTIONS")return reply(res,204,{});
      const path=new URL(req.url,"http://localhost").pathname;
      if(req.method==="GET"&&path==="/api/madenflow/health")return reply(res,200,{ok:keyOK,mode:"test-memory"});
      if(!keyOK)return reply(res,503,{error:"push not configured"});
      if(req.method==="GET"&&path==="/api/madenflow/key")return reply(res,200,{publicKey});
      const token=(req.headers.authorization||"").match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if(!token)return reply(res,401,{error:"device token required"});
      const id=crypto.createHash("sha256").update(token).digest("hex");
      let d=devices.get(id);
      if(req.method==="DELETE"&&path==="/api/madenflow/subscription"){remove(id);return reply(res,200,{ok:true});}
      if(req.method!=="POST")return reply(res,404,{error:"not found"});
      if(path==="/api/madenflow/sync"&&d&&clock()-d.lastRequest<1000)return reply(res,429,{error:"try again"});
      const input=await body(req);
      if(path==="/api/madenflow/sync"){
        const sub=cleanSubscription(input.subscription);
        const owner=endpointOwners.get(sub.endpoint);
        if(owner&&owner!==id)return reply(res,409,{error:"subscription already registered"});
        if(!d&&devices.size>=MAX_DEVICES)return reply(res,429,{error:"test capacity reached"});
        if(!Array.isArray(input.jobs)||input.jobs.length>MAX_JOBS)return reply(res,400,{error:"too many reminders"});
        const now=clock(),jobs=new Map();
        for(const j of input.jobs){
          if(typeof j?.key!=="string"||!/^[-a-zA-Z0-9_|]{1,140}$/.test(j.key)||!Number.isSafeInteger(j.due)||j.due<now-60000||j.due>now+400*86400000||typeof j.body!=="string"||j.body.length>280)continue;
          if(!d?.sent.has(j.key))jobs.set(j.key,{due:j.due,body:j.body,retry:0});
        }
        if(!d)d={sub,jobs:new Map(),sent:new Map(),updated:now,lastRequest:0};
        if(d.sub.endpoint!==sub.endpoint)endpointOwners.delete(d.sub.endpoint);
        // Preserve an explicitly scheduled test during regular resync.
        for(const [k,j] of d.jobs)if(k.startsWith("test-")&&j.due>=now-3600000)jobs.set(k,j);
        Object.assign(d,{sub,jobs,updated:now,lastRequest:now});
        devices.set(id,d);endpointOwners.set(sub.endpoint,id);
        return reply(res,200,{ok:true,count:jobs.size,mode:"test-memory"});
      }
      if(path==="/api/madenflow/test"&&d){
        const now=clock();if(d.lastTest&&now-d.lastTest<60000)return reply(res,429,{error:"wait one minute"});
        d.lastTest=now;d.lastRequest=now;
        d.jobs.set("test-"+now,{due:now+60000,body:"Фоновое уведомление MaDenFlow — тест.",retry:0});
        return reply(res,200,{ok:true,due:now+60000});
      }
      return reply(res,404,{error:"not connected"});
    }catch(e){if(!res.headersSent)reply(res,400,{error:"invalid request"});}
  }
  return {handle,tick,devices};
}
module.exports=createPlannerPush({send:(...a)=>require("web-push").sendNotification(...a),publicKey:process.env.MADENFLOW_VAPID_PUBLIC,privateKey:process.env.MADENFLOW_VAPID_PRIVATE});
module.exports.createPlannerPush=createPlannerPush;
