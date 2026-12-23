/* District Notebook: everything the app needs from the phone. No server.
   - DN.idb       saves the notebook on this device
   - DN.dictation the phone's own speech-to-text
   - DN.recorder  records a check-in so Gemini can tell which languages are spoken (only with AI on)
   - DN.ai        the tutor's own Gemini key (optional); district names are removed from any text it sends */
(() => {
"use strict";
const DN = window.DN = {};

/* ---------- storage ---------- */
const DB = "district-notebook", LS = "district-notebook-v1";
function open(){
  return new Promise((res, rej) => {
    const q = indexedDB.open(DB, 1);
    q.onupgradeneeded = () => q.result.createObjectStore("kv");
    q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); q.onblocked = () => rej(new Error("blocked"));
  });
}
let dbp = null; const db = () => dbp || (dbp = open());
DN.idb = {
  async load(){
    try {
      const d = await db();
      const v = await new Promise((res, rej) => { const q = d.transaction("kv").objectStore("kv").get("data"); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      if (v) return v;
    } catch(e){}
    try { return JSON.parse(localStorage.getItem(LS) || "null"); } catch(e){ return null; }
  },
  async save(data){
    try {
      const d = await db();
      await new Promise((res, rej) => { const t = d.transaction("kv", "readwrite"); t.objectStore("kv").put(data, "data"); t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
    } catch(e){ localStorage.setItem(LS, JSON.stringify(data)); }
  }
};
try { navigator.storage && navigator.storage.persist && navigator.storage.persist().catch(() => {}); } catch(e){}

/* ---------- install ---------- */
DN.standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
DN.ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
DN.phone = DN.ios || /Android/.test(navigator.userAgent);
DN.installPrompt = null;
addEventListener("beforeinstallprompt", e => { e.preventDefault(); DN.installPrompt = e; dispatchEvent(new Event("dn-install")); });

/* ---------- files ---------- */
DN.sendFile = async (name, text) => {
  const file = new File([text], name, {type:"text/plain"});
  if (DN.phone && navigator.canShare && navigator.canShare({files:[file]})){
    try { await navigator.share({files:[file], title:name}); return "shared"; }
    catch(e){ if (e && e.name === "AbortError") return "cancelled"; }
  }
  const a = document.createElement("a"), u = URL.createObjectURL(file);
  a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 10000);
  return "saved";
};

/* ---------- speech to text ---------- */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SR){
  const P = [], F = [], T = []; let rec = null, on = false, quick = 0;
  const say = (state, reason) => T.forEach(h => h({state, reason}));
  const end = reason => { if (!on) return; on = false; const r = rec; rec = null; try { r && r.abort(); } catch(e){} say("idle", reason); };
  DN.dictation = {
    start({language} = {}){
      return new Promise((res, rej) => {
        let settled = false, pending = "";
        const fail = code => { if (settled){ end(code === "not_granted" ? code : "upstream_error"); return; } settled = true; on = false; rec = null; rej({code}); };
        on = true; quick = 0; say("starting");
        const begin = () => {
          const r = rec = new SR(); let t0 = Date.now(), used = 0;
          r.lang = language || "en-US"; r.interimResults = true; r.maxAlternatives = 1;
          r.continuous = !/Android/.test(navigator.userAgent);   // Android repeats phrases in continuous mode
          r.onstart = () => { if (!settled){ settled = true; say("listening"); res(); } };
          r.onresult = e => {
            let live = "";
            for (let i = used; i < e.results.length; i++){
              const x = e.results[i], s = x[0] ? x[0].transcript : "";
              if (x.isFinal && i === used){ used++; if (s.trim()) F.forEach(h => h({text: (/^\s/.test(s) ? "" : " ") + s})); }
              else live += s;
            }
            pending = live; P.forEach(h => h({text: live}));
          };
          r.onerror = e => {
            if (e.error === "not-allowed") fail("not_granted");
            else if (e.error === "service-not-allowed" || e.error === "audio-capture" || e.error === "language-not-supported") fail("unavailable");
            else if (e.error === "network") fail(settled ? "upstream_error" : "unavailable");
          };
          r.onend = () => {
            if (rec !== r) return;
            if (pending.trim()){ const s = pending; F.forEach(h => h({text: " " + s.trim()})); }   // keep the last words
            pending = ""; P.forEach(h => h({text:""}));
            if (!on){ rec = null; return; }
            quick = Date.now() - t0 < 400 ? quick + 1 : 0;
            if (quick > 4){ fail("unavailable"); return; }
            setTimeout(() => { if (on) try { begin(); } catch(err){ fail("upstream_error"); } }, 120);
          };
          r.start();
        };
        try { begin(); } catch(e){ fail("unavailable"); }
        setTimeout(() => { if (!settled) { try { rec && rec.abort(); } catch(e){} fail("unavailable"); } }, 15000);
      });
    },
    stop(){
      return new Promise(res => {
        if (!on || !rec){ if (on) end("stopped"); res(); return; }
        const r = rec, old = r.onend; let done = false; on = false;
        const fin = () => { if (done) return; done = true; old && old(); rec = null; say("idle", "stopped"); res(); };
        r.onend = fin; try { r.stop(); } catch(e){ fin(); } setTimeout(fin, 1500);
      });
    },
    active: () => on,
    onPartial(h){ P.push(h); }, onFinal(h){ F.push(h); }, onState(h){ T.push(h); }
  };
}

/* ---------- recorder (used when AI is on) ---------- */
if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder && window.OfflineAudioContext){
  const T = []; let mr = null, stream = null, ctx = null, an = null, buf = null, on = false, blob = null, why = "";
  const say = (state, reason) => T.forEach(h => h({state, reason}));
  const free = () => { try { stream && stream.getTracks().forEach(t => t.stop()); } catch(e){} try { ctx && ctx.close(); } catch(e){} stream = ctx = an = mr = null; };
  DN.recorder = {
    async start(){
      on = true; blob = null; why = "stopped"; say("starting");
      try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch(e){}
      try { stream = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1, echoCancellation:false, noiseSuppression:true, autoGainControl:true}}); }
      catch(e){ free(); on = false; throw {code: e && (e.name === "NotAllowedError" || e.name === "SecurityError") ? "not_granted" : "unavailable"}; }
      if (!on){ free(); throw {code:"stopped"}; }
      try {
        const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find(t => MediaRecorder.isTypeSupported(t));
        const parts = [], r = mr = new MediaRecorder(stream, {...(type ? {mimeType:type} : {}), audioBitsPerSecond:48000});
        r.ondataavailable = e => { if (e.data && e.data.size) parts.push(e.data); };
        r.onstop = () => { blob = parts.length ? new Blob(parts, {type:r.mimeType || type || ""}) : null; on = false; free(); say("idle", why); };
        stream.getAudioTracks()[0].onended = () => { why = "hidden"; try { r.state !== "inactive" && r.stop(); } catch(e){} };   // a call or another app took the mic: keep what we have
        r.start(1000);
      } catch(e){ free(); on = false; throw {code:"unavailable"}; }
      if (ctx) try { ctx.resume(); an = ctx.createAnalyser(); an.fftSize = 512; buf = new Uint8Array(an.fftSize); ctx.createMediaStreamSource(stream).connect(an); } catch(e){ an = null; }
      say("listening");
    },
    async stop(){ if (!on) return; if (mr && mr.state !== "inactive") mr.stop(); else { on = false; free(); say("idle", "stopped"); } },
    active: () => on,
    take(){ const b = blob; blob = null; return b; },
    level(){ if (!an) return 0; an.getByteTimeDomainData(buf); let s = 0; for (const v of buf) s += (v - 128) ** 2; return Math.min(1, Math.sqrt(s / buf.length) / 128 * 5); },
    onState(h){ T.push(h); }
  };
}
/* any recording -> 16 kHz mono WAV pieces of at most 12 minutes; [] when nobody spoke */
const RATE = 16000, PIECE = RATE * 720;
async function toWavs(b){
  const a = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await b.arrayBuffer()), chans = Array.from({length:a.numberOfChannels}, (_, i) => a.getChannelData(i));
  let loud = 0; const out = [];
  for (let s = 0; s < a.length; s += PIECE){
    const n = Math.min(PIECE, a.length - s), v = new DataView(new ArrayBuffer(44 + n * 2)), str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 2, true);
    let e = 0;
    for (let i = 0; i < n; i++){ let x = 0; for (const c of chans) x += c[s + i]; x = Math.max(-1, Math.min(1, x / chans.length)); v.setInt16(44 + i * 2, x * 32767, true); e += x * x; if (i % 1600 === 1599){ loud = Math.max(loud, Math.sqrt(e / 1600)); e = 0; } }
    out.push(new Blob([v], {type:"audio/wav"}));
  }
  return loud < .004 ? [] : out;
}
const b64 = b => new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(String(f.result).split(",")[1]); f.onerror = () => rej(f.error); f.readAsDataURL(b); });

/* ---------- optional AI ---------- */
const KEY = "district-notebook-ai-key", MODELS = ["gemini-3.5-flash-lite", "gemini-flash-latest"];
const URLB = "https://generativelanguage.googleapis.com/v1beta/models/";
const rx = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/* people: [{name, tag, title}] -> hide() swaps names for Person1, Person2…; show() puts them back */
DN.mask = people => {
  const pairs = [], back = [];
  people.forEach((p, i) => {
    const tok = "Person" + (i + 1), parts = String(p.name || "").split(/[\s,]+/).filter(x => x.length > 2);
    [p.name, p.tag, ...parts].forEach(x => { x = String(x || "").trim(); if (x.length > 1) pairs.push([x, tok]); });
    back.push([tok, p.tag || p.name || tok, p.title || ""]);
  });
  pairs.sort((a, b) => b[0].length - a[0].length);
  const map = new Map(); pairs.forEach(([x, t]) => { const k = x.toLowerCase(); if (!map.has(k)) map.set(k, t); });
  const re = map.size ? new RegExp("(?<![\\p{L}\\p{N}])(" + [...map.keys()].map(rx).join("|") + ")(?![\\p{L}\\p{N}])", "giu") : null;
  return {
    hide: s => re ? s.replace(re, m => map.get(m.toLowerCase()) || m) : s,
    show: s => s.replace(/(Elder|Sister|Élder|Síster)?(\s*)Person(\d+)(?!\d)/g, (all, t, sp, n) => { const b = back[n - 1]; return !b ? all : t ? t + sp + b[1] : sp + (b[2] ? b[2] + " " : "") + b[1]; })
  };
};
const deep = (v, f) => typeof v === "string" ? f(v) : Array.isArray(v) ? v.map(x => deep(x, f)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x, f)])) : v;
function parseJSON(t){
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  try { return JSON.parse(t); } catch(e){} try { return JSON.parse(t.slice(a, b + 1)); } catch(e){ throw {code:"invalid_json"}; }
}
async function call(key, model, parts, ms){
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(URLB + model + ":generateContent", {method:"POST", signal:c.signal, headers:{"Content-Type":"application/json", "x-goog-api-key":key},
      body: JSON.stringify({contents:[{role:"user", parts}], generationConfig:{responseMimeType:"application/json", temperature:0.2}})});
    const j = await r.json().catch(() => ({}));
    if (!r.ok){
      const why = JSON.stringify(j.error || "");
      if (r.status === 401 || r.status === 403 || /API_KEY_INVALID|API key/i.test(why)) throw {code:"bad_key"};
      if (r.status === 429) throw {code:"rate_limited"};
      throw {code: r.status === 404 ? "no_model" : "upstream_error"};
    }
    const p = j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
    const out = (p || []).filter(x => !x.thought).map(x => x.text || "").join("");
    if (!out) throw {code:"empty"};
    return out;
  } catch(e){ if (e && e.code && typeof e.code === "string") throw e; throw {code: navigator.onLine === false ? "offline" : "upstream_error"}; }
  finally { clearTimeout(t); }
}
async function ask(key, parts, models = MODELS, ms = 60000){
  if (typeof parts === "string") parts = [{text:parts}];
  let last; for (const m of models){ try { return await call(key, m, parts, ms); } catch(e){ last = e; if (e.code === "bad_key" || e.code === "offline") throw e; } } throw last;
}
DN.ai = {
  key(){ try { return localStorage.getItem(KEY) || ""; } catch(e){ return ""; } },
  setKey(k){ if (k) localStorage.setItem(KEY, k); else localStorage.removeItem(KEY); },
  async test(k){ parseJSON(await ask(k, 'Reply with only this JSON: {"ok": true}')); },
  /* what was said, each part in the language it was spoken in */
  async hear(blob, language){
    let wavs; try { wavs = await toWavs(blob); } catch(e){ throw {code:"bad_audio"}; }
    const out = [];
    for (const w of wavs){
      const prompt = `Write down exactly what is said in this recording of a language tutor and a student.
- Detect the language yourself. They speak English${language ? " and " + language : ""}, often both in one sentence. Write every word in the language it was spoken in. Never translate.
- Keep the student's language mistakes exactly as spoken. Do not correct them.
- Start a new line when the speaker changes. Do not add names, labels, times or comments.
- If there is no speech, use an empty string.
Reply with only this JSON: {"transcript": "..."}`;
      const j = parseJSON(await ask(this.key(), [{inlineData:{mimeType:"audio/wav", data:await b64(w)}}, {text:prompt}], [...MODELS].reverse(), 240000));
      if (typeof j.transcript === "string" && j.transcript.trim()) out.push(j.transcript.trim());
    }
    return out.join("\n");
  },
  async json(prompt, people){ const m = DN.mask(people || []); return deep(parseJSON(await ask(this.key(), m.hide(prompt))), m.show); }
};

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
})();
