/*
 * YouTube Auto Chinese Captions request script
 * Redirects English ASR timed text to YouTube's own Traditional Chinese track.
 */
const originalUrl=String($request.url || "");
function queryValue(name) {
  const match=originalUrl.match(new RegExp("(?:[?&])"+name+"=([^&]*)","i"));
  if(!match) return "";
  try { return decodeURIComponent(match[1].replace(/\+/g," ")); } catch(_) { return match[1]; }
}
function setQueryValue(name,value) {
  const hashPos=originalUrl.indexOf("#");
  const base=hashPos<0?originalUrl:originalUrl.slice(0,hashPos);
  const hash=hashPos<0?"":originalUrl.slice(hashPos);
  const queryPos=base.indexOf("?");
  if(queryPos<0) return base+"?"+name+"="+encodeURIComponent(value)+hash;
  const path=base.slice(0,queryPos);
  const pairs=base.slice(queryPos+1).split("&").filter(Boolean).filter(pair=>{
    try { return decodeURIComponent(pair.split("=")[0]).toLowerCase()!==name.toLowerCase(); }
    catch(_) { return true; }
  });
  pairs.push(name+"="+encodeURIComponent(value));
  return path+"?"+pairs.join("&")+hash;
}
const kind=queryValue("kind").toLowerCase();
const caps=queryValue("caps").toLowerCase();
const language=queryValue("lang").toLowerCase();
const subtype=queryValue("subtype").toLowerCase();
const englishAsr=(kind==="asr" || /(?:^|,)asr(?:,|$)/.test(caps)) && language.indexOf("en")===0;
const translated=subtype==="translate" || !!queryValue("tlang");
if(englishAsr || translated) $done({url:setQueryValue("tlang","zh-Hant")});
else $done({});
