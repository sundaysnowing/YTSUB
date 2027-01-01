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
const requestUrl = typeof $request === "undefined" ? "" : String($request.url || "");
function urlParam(url, name) {
  const match=String(url||"").match(new RegExp("(?:[?&])"+name+"=([^&]+)","i"));
  if(!match) return "";
  try { return decodeURIComponent(match[1].replace(/\+/g," ")); } catch(_) { return match[1]; }
}
const urlTarget = urlParam(requestUrl,"tlang") || urlParam(requestUrl,"tl");
const TARGET = targetLanguage(rawArg || urlTarget || "zh-Hans");
const IS_TRANSLATED_CAPTION = /(?:[?&]subtype=Translate(?:&|$)|[?&]tlang=[^&]+)/i.test(requestUrl);
const MAX_CHARS = 180;
const MAX_MS = 10000;
const PAUSE_MS = 1000;
const body = $response.body || "";
let didRetry429 = false;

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
function splitAtPunctuation(text, pattern) {
  const parts=[]; let from=0;
  for(let i=0;i<text.length;i++) {
    if(pattern.test(text[i]) && i-from>=65) {
      parts.push(text.slice(from,i+1).trim()); from=i+1;
      while(from<text.length && /\s/.test(text[from])) from++;
    }
  }
  const tail=text.slice(from).trim(); if(tail) parts.push(tail);
  return parts.length ? parts : [text];
}
function naturalRows(rows) {
  const out=[];
  for(const row of rows) {
    const text=String(row.text||"").replace(/\s+/g," ").trim();
    const sentences=text.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [text];
    const parts=[];
    for(const sentence of sentences) {
      const clean=sentence.trim(); if(!clean) continue;
      if(clean.length>MAX_CHARS) parts.push(...splitAtPunctuation(clean,/[，,;；:：]/));
      else parts.push(clean);
    }
    const total=parts.reduce((n,p)=>n+p.length,0)||1;
    let cursor=Number(row.start)||0, used=0;
    parts.forEach((part,i)=>{
      const fullDuration=Number(row.duration)||1800;
      const duration=i===parts.length-1 ? Math.max(1,fullDuration-used) : Math.max(1,Math.round(fullDuration*part.length/total));
      out.push({...row,text:part,start:cursor,duration}); cursor+=duration; used+=duration;
    });
  }
  return out;
}
function groupsFrom(rows) {
  const out=[]; let cur=null;
  for (const row of rows) {
    const clean=row.text.replace(/\s+/g," ").trim(); if(!clean) continue;
    const start=Number(row.start)||0, end=start+(Number(row.duration)||1800);
    const gap=cur ? start-cur.end : 0;
    const overflow=cur && (cur.text.length+clean.length+1>MAX_CHARS || end-cur.start>MAX_MS || gap>PAUSE_MS);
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
      if(err || !res) return reject(err || new Error("translate HTTP error"));
      if(Number(res.status)===429) {
        const limited=new Error("translate rate limited"); limited.status=429;
        return reject(limited);
      }
      if(Number(res.status)<200 || Number(res.status)>=300) return reject(new Error("translate HTTP error"));
      try { const data=JSON.parse(raw); resolve((data[0]||[]).map(x=>x&&x[0]||"").join("").trim()); }
      catch(e){reject(e);}
    });
  });
}
async function translateGroups(groups) {
  // Translate multiple complete caption groups in one request. This reads the
  // full timed-text response before making batches, while keeping the original
  // cue/group boundaries with marker tokens for reconstruction.
  const batches=[]; let batch=[], chars=0;
  for(const group of groups){
    const size=group.text.length+32;
    if(batch.length && chars+size>2600){ batches.push(batch); batch=[]; chars=0; }
    batch.push(group); chars+=size;
  }
  if(batch.length) batches.push(batch);
  const out=[];
  for(let b=0;b<batches.length;b++){
    const current=batches[b];
    const markers=current.map((_,i)=>"ZXQCAP"+String(b).padStart(3,"0")+"SEG"+String(i).padStart(3,"0")+"QXZ");
    const prompt=current.map((g,i)=>markers[i]+" "+g.text).join("\n");
    let translated="";
    try { translated=await translate(prompt); }
    catch(error) {
      if(error && error.status===429 && !didRetry429) {
        didRetry429=true;
        await new Promise(resolve=>setTimeout(resolve,6000));
        try { translated=await translate(prompt); }
        catch(_) { return groups.map(g=>({...g,translation:""})); }
      } else return groups.map(g=>({...g,translation:""}));
    }
    const positions=markers.map(marker=>translated.indexOf(marker));
    if(positions.some(p=>p<0) || positions.some((p,i)=>i>0 && p<=positions[i-1]))
      return groups.map(g=>({...g,translation:""}));
    for(let i=0;i<current.length;i++){
      const from=positions[i]+markers[i].length;
      const to=i+1<current.length?positions[i+1]:translated.length;
      const value=translated.slice(from,to).replace(/^[:：\s\-–—]+/,"").trim();
      if(!value) return groups.map(g=>({...g,translation:""}));
      out.push({...current[i],translation:value});
    }
  }
  return out;
}
async function runJson() {
  const data=JSON.parse(body); if(!Array.isArray(data.events)) return finish(body);
  const base=[];
  data.events.forEach((e,index)=>{const text=e && e.segs ? textOf(e) : ""; if(text) base.push({event:e,sourceIndex:index,text,start:Number(e.tStartMs)||0,duration:Number(e.dDurationMs)||1800});});
  const rows=naturalRows(base);
  if(!rows.length) return finish(body);
  const groups=await translateGroups(groupsFrom(rows));
  if(groups.some(g=>!g.translation)) return finish(body);
  const captionIndices=new Set(rows.map(r=>r.sourceIndex)); const replacements=new Map();
  for(const g of groups){
    const original=g.rows.map(r=>r.text).join(" ");
    const merged={...g.rows[0].event,tStartMs:Math.round(g.start),dDurationMs:Math.max(500,Math.round(g.end-g.start)),segs:[{utf8:g.translation+"\n"+original}]};
    const index=g.rows[0].sourceIndex; if(!replacements.has(index)) replacements.set(index,[]); replacements.get(index).push(merged);
  }
  data.events=data.events.flatMap((e,index)=>replacements.has(index) ? replacements.get(index) : captionIndices.has(index) ? [] : [e]);
  return finish(JSON.stringify(data));
}
async function runXml() {
  const matches=[]; const re=/<p\b([^>]*)>([\s\S]*?)<\/p>/gi; let m;
  while((m=re.exec(body))){
    if(/\ba=["']?1["']?/.test(m[1])) continue;
    const tm=m[1].match(/\bt="(\d+)"/), dm=m[1].match(/\bd="(\d+)"/);
    const t=decode(m[2]).replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
    if(tm && t) matches.push({sourceIndex:matches.length,start:+tm[1],duration:dm?+dm[1]:1800,text:t,attrs:m[1],raw:m[0]});
  }
  if(!matches.length) return finish(body);
  const rows=naturalRows(matches); const groups=await translateGroups(groupsFrom(rows));
  if(groups.some(g=>!g.translation)) return finish(body);
  const replacements=new Map();
  for(const g of groups){
    const original=g.rows.map(r=>r.text).join(" ");
    const first=g.rows[0];
    const attrs=first.attrs.replace(/\bt="\d+"/,'t="'+Math.round(g.start)+'"').replace(/\bd="\d+"/,'d="'+Math.max(500,Math.round(g.end-g.start))+'"');
    const caption=g.translation+"\n"+original;
    const xml="<p"+attrs+">"+encode(caption)+"</p>";
    if(!replacements.has(first.sourceIndex)) replacements.set(first.sourceIndex,[]); replacements.get(first.sourceIndex).push(xml);
  }
  let result=body;
  for(let i=matches.length-1;i>=0;i--) result=result.replace(matches[i].raw,(replacements.get(i)||[]).join(""));
  return finish(result);
}
(async()=>{
  try {
    // Let YouTube's original ASR caption response pass through untouched.
    // Only translate the separate request generated by YouTube's auto-translate.
    if(!IS_TRANSLATED_CAPTION) return finish(body);
    if(!body || body.length<10) return finish(body);
    const trimmed=body.trimStart();
    if(trimmed.startsWith("{")) return await runJson();
    if(trimmed.startsWith("<")) return await runXml();
    return finish(body);
  } catch(e) { console.log("[YTContextSubs] "+e.message); return finish(body); }
})();
