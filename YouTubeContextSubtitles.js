/*
 * YouTube Auto Chinese Captions
 * Changes English ASR timed-text requests to YouTube's native Traditional
 * Chinese translated timed-text track. No external translation service call.
 */
const url=String($request && $request.url || "");
function getParam(name) {
  const match=url.match(new RegExp("(?:[?&])"+name+"=([^&]*)","i"));
  if(!match) return "";
  try { return decodeURIComponent(match[1].replace(/\+/g," ")); } catch(_) { return match[1]; }
}
function setParam(name,value) {
  const hashIndex=url.indexOf("#");
  const base=hashIndex<0?url:url.slice(0,hashIndex);
  const hash=hashIndex<0?"":url.slice(hashIndex);
  const q=base.indexOf("?");
  if(q<0) return base+"?"+name+"="+encodeURIComponent(value)+hash;
  const path=base.slice(0,q);
  const pairs=base.slice(q+1).split("&").filter(Boolean).filter(pair=>decodeURIComponent(pair.split("=")[0]).toLowerCase()!==name.toLowerCase());
  pairs.push(name+"="+encodeURIComponent(value));
  return path+"?"+pairs.join("&")+hash;
}
const kind=getParam("kind").toLowerCase();
const lang=getParam("lang").toLowerCase();
const subtype=getParam("subtype").toLowerCase();
const isEnglishAsr=kind==="asr" && lang.indexOf("en")===0;
const isTranslatedRequest=subtype==="translate" || !!getParam("tlang");
if(isEnglishAsr || isTranslatedRequest) $done({url:setParam("tlang","zh-Hant")});
else $done({});
