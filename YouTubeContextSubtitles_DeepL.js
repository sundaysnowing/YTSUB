/*
 * YouTube ASR bilingual captions for Loon.
 * Reads the complete timed-text response first, assembles fragmented English
 * ASR cues into sentence-sized groups, then translates the groups in batches
 * with surrounding context. Original cue intervals are kept at group level.
 * If the API key is missing or translation fails, the original body is kept.
 */
const body = $response.body || "";
const requestUrl = String(typeof $request === "undefined" || !$request ? "" : ($request.url || ""));
const rawArg = typeof $argument === "undefined" ? "" : $argument;
function getKey(arg) {
  if (arg && typeof arg === "object") return String(arg.apiKey || arg.key || "").trim();
  const s = String(arg || "");
  const m = s.match(/(?:^|&)apiKey=([^&]*)/i);
  if (!m) return s.trim();
  try { return decodeURIComponent(m[1]); } catch (_) { return m[1]; }
}
const API_KEY = getKey(rawArg);
let debugStatus="entered";
const MAX_GROUP_CHARS = 160;
const MAX_GROUP_MS = 10000;
const SENTENCE_GAP_MS = 950;
function finish(value) {
  let output=value || body;
  // Temporary invisible XML marker lets us inspect the fallback reason in a
  // Loon capture even though Loon strips custom diagnostic response headers.
  if (typeof output==="string" && /<timedtext\b/i.test(output) && /<\/timedtext>/i.test(output)) {
    const marker="<!--YTCTXDEBUG:"+String(debugStatus).replace(/[<>]/g,"")+"-->";
    output=output.replace(/<\/timedtext>/i,marker+"</timedtext>");
  }
  $done({ body: output });
}
function param(name) {
  const m = requestUrl.match(new RegExp("(?:[?&])" + name + "=([^&]*)", "i"));
  if (!m) return "";
  try { return decodeURIComponent(m[1].replace(/\\+/g, " ")); } catch (_) { return m[1]; }
}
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
function endsSentence(s) { return /[.!?]["')\]]*$/.test(s.trim()); }
function makeGroups(cues) {
  const groups=[]; let cur=null;
  for (const cue of cues) {
    const text=String(cue.text||"").replace(/\s+/g," ").trim();
    if (!text) continue;
    const start=Number(cue.start)||0, end=start+(Number(cue.duration)||1800);
    const gap=cur ? start-cur.end : 0;
    const curEnded=cur && endsSentence(cur.text);
    const clauseEnded=cur && /[,;:，；：]$/.test(cur.text.trim()) && (cur.text.length>=38 || cur.end-cur.start>=3500);
    const hardBreak=cur && (curEnded || clauseEnded || gap>SENTENCE_GAP_MS || cur.text.length+text.length+1>MAX_GROUP_CHARS || end-cur.start>MAX_GROUP_MS);
    if (hardBreak) { groups.push(cur); cur=null; }
    if (!cur) cur={start,end,text,cues:[cue]};
    else { cur.end=end; cur.text += (/^[,.;:!?]/.test(text) ? "" : " ")+text; cur.cues.push(cue); }
  }
  if (cur) groups.push(cur);
  return groups;
}
function contextFor(groups, i) {
  const before=i>0 ? groups[i-1].text : "";
  const after=i+1<groups.length ? groups[i+1].text : "";
  return [before,groups[i].text,after].filter(Boolean).join(" ").slice(0,4500);
}
function translateBatch(groups, offset) {
  return new Promise((resolve,reject)=>{
    const texts=groups.map(g=>g.text);
    const context=groups.map((_,i)=>contextFor(groups,offset+i)).join(" ").slice(0,4500);
    const timer=setTimeout(()=>reject(new Error("DeepL timeout")),18000);
    $httpClient.post({
      url:"https://api-free.deepl.com/v2/translate",
      headers:{"Authorization":"DeepL-Auth-Key "+API_KEY,"Content-Type":"application/json"},
      body:JSON.stringify({text:texts,source_lang:"EN",target_lang:"ZH-HANT",context})
    },(err,res,data)=>{
      clearTimeout(timer);
      if (err || !res || Number(res.status)<200 || Number(res.status)>=300) return reject(err || new Error("DeepL HTTP "+(res&&res.status)));
      try {
        // Loon builds may provide HTTPClient response data as either a string
        // or an already-decoded object. Accept both forms before validating.
        const payload=(data===undefined || data===null) && res ? res.body : data;
        let parsed=payload;
        if (typeof payload==="string") parsed=JSON.parse(payload);
        else if (payload && typeof payload==="object" && !Array.isArray(payload) && !payload.translations) {
          const textValue=typeof payload.toString==="function" ? payload.toString() : "";
          if (textValue && textValue!=="[object Object]") parsed=JSON.parse(textValue);
        }
        const translated=(parsed && parsed.translations || []).map(x=>String(x.text||"").trim());
        if (translated.length!==groups.length || translated.some(x=>!x)) return reject(new Error("DeepL incomplete response "+translated.length+"/"+groups.length));
        resolve(translated);
      } catch(e) { reject(e); }
    });
  });
}
async function translateGroups(groups) {
  if (!API_KEY) { debugStatus="missing-key"; return null; }
  const out=[];
  for (let i=0;i<groups.length;i+=30) {
    const batch=groups.slice(i,i+30);
    try {
      const translations=await translateBatch(batch,i);
      batch.forEach((g,j)=>out.push({...g,translation:translations[j]}));
    } catch(e) { debugStatus="translation-failed:"+String(e.message||e).slice(0,80); console.log("[YTDeepL] "+e.message); return null; }
  }
  debugStatus="translation-ok:"+out.length;
  return out;
}
function bilingual(group) {
  // Keep one compact Chinese sentence above the source sentence. The subtitle
  // renderer decides line wrapping; no artificial character-based line breaks.
  return group.translation+"\n"+group.text;
}
async function runJson() {
  let data; try { data=JSON.parse(body); } catch (_) { return finish(body); }
  if (!Array.isArray(data.events)) return finish(body);
  const cues=[];
  data.events.forEach((e,index)=>{ const text=e&&e.segs?textOf(e):""; if(text)cues.push({event:e,sourceIndex:index,text,start:Number(e.tStartMs)||0,duration:Number(e.dDurationMs)||1800}); });
  if (!cues.length) return finish(body);
  const groups=makeGroups(cues), translated=await translateGroups(groups);
  if (!translated) return finish(body);
  const sourceIndices=new Set(cues.map(c=>c.sourceIndex)), replacements=new Map();
  for (const g of translated) {
    const first=g.cues[0], event={...first.event,tStartMs:Math.round(g.start),dDurationMs:Math.max(500,Math.round(g.end-g.start)),segs:[{utf8:bilingual(g)}]};
    replacements.set(first.sourceIndex,[event]);
  }
  data.events=data.events.flatMap((e,i)=>replacements.has(i)?replacements.get(i):sourceIndices.has(i)?[]:[e]);
  return finish(JSON.stringify(data));
}
async function runXml() {
  const cues=[], re=/<p\b([^>]*)>([\s\S]*?)<\/p>/gi; let m;
  while((m=re.exec(body))) {
    if (/\ba=["']?1["']?/.test(m[1])) continue;
    const tm=m[1].match(/\bt="(\d+)"/), dm=m[1].match(/\bd="(\d+)"/);
    const text=decode(m[2]).replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
    if(tm&&text)cues.push({sourceIndex:cues.length,start:+tm[1],duration:dm?+dm[1]:1800,text,attrs:m[1],raw:m[0]});
  }
  if (!cues.length) return finish(body);
  const groups=makeGroups(cues), translated=await translateGroups(groups);
  if (!translated) return finish(body);
  const replacements=new Map();
  for(const g of translated) {
    const first=g.cues[0];
    const attrs=first.attrs.replace(/\bt="\d+"/,'t="'+Math.round(g.start)+'"').replace(/\bd="\d+"/,'d="'+Math.max(500,Math.round(g.end-g.start))+'"');
    replacements.set(first.sourceIndex,"<p"+attrs+">"+encode(bilingual(g))+"</p>");
  }
  let result=body;
  for(let i=cues.length-1;i>=0;i--) result=result.replace(cues[i].raw,replacements.get(i)||"");
  return finish(result);
}
(async()=>{
  try {
    if (!body || body.length<10) return finish(body);
    if (requestUrl) {
      const language=param("lang").toLowerCase(), kind=param("kind").toLowerCase(), caps=param("caps").toLowerCase();
      const asr=kind==="asr" || /(?:^|,)asr(?:,|$)/.test(caps);
      if (!asr || language.indexOf("en")!==0 || param("tlang")) return finish(body);
    }
    const trimmed=body.trimStart();
    if (trimmed.startsWith("{")) return await runJson();
    if (trimmed.startsWith("<")) return await runXml();
    return finish(body);
  } catch(e) { console.log("[YTDeepL] "+e.message); return finish(body); }
})();
