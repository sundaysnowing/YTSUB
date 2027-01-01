/*
 * YouTube Context Subtitles
 * Groups short adjacent timed-text cues before translation, then keeps each
 * translation aligned to the combined caption interval. JSON3 and XML timed
 * text are supported. If parsing or translation fails, the original response
 * is returned unchanged.
 */
const rawArg = typeof $argument === "undefined" ? "" : $argument;
function targetLanguage(value) {
  if (value && typeof value === "object") return String(value.tl || value.target || "zh-Hans");
  const s=String(value || "").trim();
  const m=s.match(/(?:^|&)tl=([^&]+)/i);
  if(m) { try { return decodeURIComponent(m[1]); } catch(_) { return m[1]; } }
  return s || "zh-Hans";
}
const TARGET = targetLanguage(rawArg);
const MAX_CHARS = 240;
const MAX_MS = 15000;
const PAUSE_MS = 900;
const body = $response.body || "";

function finish(value) { $done({ body: value || body }); }
function decode(s) {
  return String(s || "").replace(/&amp;/g,"&").replace(/&lt;/g,"<")
    .replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&#39;/g,"'")
    .replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(+n));
}
function encode(s) {
  return String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;")
    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function textOf(e) { return (e.segs || []).map(s=>s.utf8 || "").join("").replace(/\s+/g," ").trim(); }
function groupsFrom(rows) {
  const out=[]; let cur=null;
  for (const row of rows) {
    const clean=row.text.replace(/\s+/g," ").trim(); if(!clean) continue;
    const start=Number(row.start)||0, end=start+(Number(row.duration)||1800);
    const gap=cur ? start-cur.end : 0;
    const sentenceEnd=/[.!?]["')\]]*$/.test(cur?.text || "");
    const overflow=cur && (cur.text.length+clean.length+1>MAX_CHARS || end-cur.start>MAX_MS || gap>PAUSE_MS || sentenceEnd);
    if(overflow){out.push(cur);cur=null;}
    if(!cur) cur={start,end,text:clean,rows:[row]};
    else {cur.end=end;cur.text+=" "+clean;cur.rows.push(row);}
  }
  if(cur) out.push(cur);
  return out;
}
function translate(text) {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error("translate timeout")),12000);
    $httpClient.post({
      url:"https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl="+encodeURIComponent(TARGET)+"&dt=t",
      node:"美国手动策略",
      headers:{"Content-Type":"application/x-www-form-urlencoded","User-Agent":"Mozilla/5.0"},
      body:"q="+encodeURIComponent(text)
    },(err,res,raw)=>{
      clearTimeout(timer);
      if(err || !res || Number(res.status)<200 || Number(res.status)>=300) return reject(err || new Error("translate HTTP error"));
      try { const data=JSON.parse(raw); resolve((data[0]||[]).map(x=>x&&x[0]||"").join("").trim()); }
      catch(e){reject(e);}
    });
  });
}
async function translateGroups(groups) {
  const out=[]; let i=0;
  while(i<groups.length){
    const batch=groups.slice(i,i+20);
    const results=await Promise.all(batch.map(g=>translate(g.text).catch(()=>"")));
    batch.forEach((g,n)=>out.push({...g,translation:results[n]}));
    i+=batch.length;
  }
  return out;
}
async function runJson() {
  const data=JSON.parse(body); if(!Array.isArray(data.events)) return finish(body);
  const rows=data.events.filter(e=>e && e.segs && textOf(e)).map(e=>({event:e,text:textOf(e),start:Number(e.tStartMs)||0,duration:Number(e.dDurationMs)||1800}));
  if(!rows.length) return finish(body);
  const groups=await translateGroups(groupsFrom(rows));
  if(groups.some(g=>!g.translation)) return finish(body);
  for(const g of groups){
    const original=g.rows.map(r=>r.text).join(" ");
    const merged={...g.rows[0].event,tStartMs:g.start,dDurationMs:Math.max(500,g.end-g.start),segs:[{utf8:g.translation+"\n"+original}]};
    g.rows[0].event.__ctxReplacement=merged;
    for(let j=1;j<g.rows.length;j++) g.rows[j].event.__ctxDrop=true;
  }
  data.events=data.events.flatMap(e=>e && e.__ctxReplacement ? [e.__ctxReplacement] : e && e.__ctxDrop ? [] : [e]);
  return finish(JSON.stringify(data));
}
async function runXml() {
  const matches=[]; const re=/<p\b([^>]*)>([\s\S]*?)<\/p>/gi; let m;
  while((m=re.exec(body))){
    if(/\ba=["']?1["']?/.test(m[1])) continue;
    const tm=m[1].match(/\bt="(\d+)"/), dm=m[1].match(/\bd="(\d+)"/);
    const t=decode(m[2]).replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
    if(tm && t) matches.push({start:+tm[1],duration:dm?+dm[1]:1800,text:t,attrs:m[1],raw:m[0]});
  }
  if(!matches.length) return finish(body);
  const groups=await translateGroups(groupsFrom(matches)); let result=body;
  if(groups.some(g=>!g.translation)) return finish(body);
  for(const g of groups){
    const original=g.rows.map(r=>r.text).join(" ");
    const attrs=g.rows[0].attrs.replace(/\bd="\d+"/,'d="'+Math.max(500,g.end-g.start)+'"');
    const caption=g.translation+"\n"+original;
    result=result.replace(g.rows[0].raw,"<p"+attrs+">"+encode(caption)+"</p>");
    for(let j=1;j<g.rows.length;j++) result=result.replace(g.rows[j].raw,"");
  }
  return finish(result);
}
(async()=>{
  try {
    if(!body || body.length<10) return finish(body);
    const trimmed=body.trimStart();
    if(trimmed.startsWith("{")) return await runJson();
    if(trimmed.startsWith("<")) return await runXml();
    return finish(body);
  } catch(e) { console.log("[YTContextSubs] "+e.message); return finish(body); }
})();
