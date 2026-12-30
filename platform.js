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
/* a recording in progress is saved every few seconds, so a crash or a closed app never loses it */
const kv = async (mode, f) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction("kv", mode), q = f(t.objectStore("kv")); t.oncomplete = () => res(q && q.result); t.onerror = t.onabort = () => rej(t.error); }); };
const keysOf = async id => (await kv("readonly", o => o.getAllKeys())).map(String).filter(k => k.startsWith("rec:") && (id == null || k === "rec:" + id || k.startsWith("rec:" + id + "#")));
DN.kept = {   // a long recording is kept in parts: rec:<id>, rec:<id>#1, rec:<id>#2 …
  async save(id, blob, n = 0){ try { const buf = await blob.arrayBuffer(); await kv("readwrite", o => o.put({buf, type:blob.type, at:Date.now()}, "rec:" + id + (n ? "#" + n : ""))); } catch(e){} },
  async clear(id){ try { for (const k of await keysOf(id)) await kv("readwrite", o => o.delete(k)); } catch(e){} },
  async all(){ try { const by = new Map();
    for (const k of await keysOf()){ const v = await kv("readonly", o => o.get(k)); if (!v || !v.buf || !v.buf.byteLength) continue; const [id, n] = k.slice(4).split("#"); if (!by.has(id)) by.set(id, []); by.get(id).push([Number(n || 0), new Blob([v.buf], {type:v.type || ""})]); }
    return [...by].map(([id, x]) => ({id, parts:x.sort((a, b) => a[0] - b[0]).map(y => y[1])})); } catch(e){ return []; } }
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
  const P = [], F = [], T = []; let rec = null, on = false, quick = 0, heard = 0;
  const say = (state, reason) => T.forEach(h => h({state, reason}));
  const end = reason => { if (!on) return; on = false; const r = rec; rec = null; try { r && r.abort(); } catch(e){} say("idle", reason); };
  DN.dictation = {
    start({language} = {}){
      return new Promise((res, rej) => {
        let settled = false, pending = "";
        const fail = code => { if (settled){ end(code === "not_granted" ? code : "upstream_error"); return; } settled = true; on = false; rec = null; rej({code}); };
        on = true; quick = 0; say("starting");
        const begin = () => {
          const r = rec = new SR(); let t0 = Date.now(), used = 0, begun = false; heard = Date.now();
          setTimeout(() => { if (settled && on && rec === r && !begun) end("lost"); }, 6000);
          r.lang = language || "en-US"; r.interimResults = true; r.maxAlternatives = 1;
          r.continuous = !/Android/.test(navigator.userAgent);   // Android repeats phrases in continuous mode
          r.onstart = () => { begun = true; if (!settled){ settled = true; say("listening"); res(); } };
          r.onresult = e => {
            heard = Date.now(); let live = "";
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
        setTimeout(() => { if (!settled) { try { rec && rec.abort(); } catch(e){} fail("unavailable"); } }, 60000);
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
    /* iPhones sometimes stop listening without saying so: after a long silence, start a fresh listener */
    health(){ const r = rec; if (!on || !r || !DN.ios || Date.now() - heard < 25000) return; heard = Date.now(); try { r.stop(); } catch(e){} setTimeout(() => { if (on && rec === r) r.onend(); }, 2000); },
    active: () => on,
    onPartial(h){ P.push(h); }, onFinal(h){ F.push(h); }, onState(h){ T.push(h); }
  };
}

/* ---------- recorder (used when AI is on) ---------- */
if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder && window.OfflineAudioContext){
  const T = [], PH = []; let cur = null, on = false, tape = null, turn = 0;
  const say = (state, reason) => T.forEach(h => h({state, reason}));
  const free = x => { try { x.stream && x.stream.getTracks().forEach(t => { t.onended = t.onmute = t.onunmute = null; t.stop(); }); } catch(e){} try { x.ctx && x.ctx.close().catch(() => {}); } catch(e){} x.an = null; };
  const whole = x => new Blob(x.parts, {type:(x.mr && x.mr.mimeType) || x.type || ""});
  /* one part is finished: keep it on the phone and hand it over, so it can be read while the talk goes on */
  const close = x => { if (!x.parts.length) return; const b = whole(x), i = x.segs.length; x.segs.push(b); x.parts = []; if (x.id) DN.kept.save(x.id, b, i); PH.forEach(h => h({id:x.id, i, blob:b})); };
  const open = x => { const r = x.mr = new MediaRecorder(x.stream, {...(x.type ? {mimeType:x.type} : {}), audioBitsPerSecond:48000}); x.got = 0; x.last = x.began = Date.now();
    r.ondataavailable = e => { if (!e.data || !e.data.size || x.done || x.mr !== r) return; x.parts.push(e.data); x.got++; x.last = Date.now();
      if (x.id && Date.now() - x.saved > 8000){ x.saved = Date.now(); DN.kept.save(x.id, whole(x), x.segs.length); } };
    r.onstop = () => finish(x, "lost"); r.onerror = () => halt(x, "lost"); r.start(1000); };
  /* every few minutes a new part starts, so an hour of talking never becomes one file too big for a phone */
  const roll = x => { if (x.done || x.halting || x.turning) return; x.turning = true; let did = false;
    const next = () => { if (did) return; did = true; x.turning = false; if (x.done || x.halting) return; close(x); try { open(x); } catch(e){ finish(x, "lost"); } };
    x.mr.onstop = next; try { x.mr.stop(); } catch(e){ next(); } setTimeout(next, 1500); };
  /* the only way a recording ends: runs once, keeps whatever was captured */
  const finish = (x, why) => { if (x.done) return; x.done = true; close(x); tape = x.segs.length ? x.segs : null; free(x); if (cur === x){ cur = null; on = false; say("idle", why); } };
  const halt = (x, why) => { if (x.done || x.halting) return; x.halting = true; setTimeout(() => finish(x, why), 1500);   // some phones never confirm the stop
    x.mr.onstop = () => finish(x, why); try { if (x.mr.state === "inactive") finish(x, why); else x.mr.stop(); } catch(e){ finish(x, why); } };
  DN.recorder = {
    partMs: 360000,
    async start({id} = {}){
      const me = ++turn, x = {id, segs:[], parts:[], got:0, last:0, saved:Date.now(), muted:0}; on = true; tape = null; say("starting");
      try { x.ctx = new (window.AudioContext || window.webkitAudioContext)(); x.ctx.resume().catch(() => {}); } catch(e){}
      try { x.stream = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1, echoCancellation:false, noiseSuppression:true, autoGainControl:true}}); }
      catch(e){ free(x); if (me === turn) on = false; throw {code: e && (e.name === "NotAllowedError" || e.name === "SecurityError") ? "not_granted" : "unavailable"}; }
      if (!on || me !== turn){ free(x); throw {code:"stopped"}; }
      try {
        x.type = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find(t => MediaRecorder.isTypeSupported(t));
        const tr = x.stream.getAudioTracks()[0]; if (id) await DN.kept.clear(id); if (!on || me !== turn){ free(x); throw {code:"stopped"}; }
        tr.onended = () => halt(x, "lost");   // a call, the lock screen or another app took the microphone: keep what we have
        tr.onmute = () => { x.muted = Date.now(); }; tr.onunmute = () => { x.muted = 0; };
        open(x);
      } catch(e){ free(x); if (e && e.code === "stopped") throw e; on = false; throw {code:"unavailable"}; }
      cur = x;
      if (x.ctx) try { x.an = x.ctx.createAnalyser(); x.an.fftSize = 512; x.buf = new Uint8Array(512); x.ctx.createMediaStreamSource(x.stream).connect(x.an); } catch(e){ x.an = null; }
      say("listening");
    },
    async stop(){ if (cur) halt(cur, "stopped"); else if (on){ on = false; turn++; say("idle", "stopped"); } },
    /* called every second while recording: ends a recording the phone has quietly killed */
    health(){ const x = cur; if (!x || x.done || x.halting || x.turning) return; const t = x.stream.getAudioTracks()[0], now = Date.now();
      if (!t || t.readyState === "ended" || x.mr.state === "inactive" || (x.muted && now - x.muted > 4000) || (x.got > 1 && now - x.last > 10000)) halt(x, "lost"); else if (now - x.began > this.partMs) roll(x); },
    active: () => on,
    take(){ const b = tape; tape = null; return b; },
    level(){ const x = cur; if (!x || !x.an) return 0; x.an.getByteTimeDomainData(x.buf); let s = 0; for (const v of x.buf) s += (v - 128) ** 2; return Math.min(1, Math.sqrt(s / x.buf.length) / 128 * 5); },
    onState(h){ T.push(h); }, onPart(h){ PH.push(h); }
  };
  document.addEventListener("visibilitychange", () => { const x = cur; if (!x || x.done) return;
    if (document.hidden){ try { x.mr.requestData(); } catch(e){} setTimeout(() => { if (x.id && x.parts.length) DN.kept.save(x.id, whole(x), x.segs.length); }, 60); }
    else { x.last = Date.now(); if (x.muted) x.muted = Date.now(); } });
}
/* any recording -> 16 kHz mono WAV pieces of at most 7 minutes (small enough for one request); [] when nobody spoke */
const RATE = 16000, PIECE = RATE * 420;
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
    let wavs; try { wavs = await Promise.race([toWavs(blob), new Promise((_, no) => setTimeout(no, 45000))]); } catch(e){ throw {code:"bad_audio"}; }
    const out = [];
    for (const w of wavs){
      const prompt = `Write down exactly what is said in this recording of a language tutor and a student.
- Detect the language yourself. They speak English${language ? " and " + language : ""}, often both in one sentence. Write every word in the language it was spoken in. Never translate.
- Keep the student's language mistakes exactly as spoken. Do not correct them.
- Start a new line when the speaker changes. Do not add names, labels, times or comments.
- If there is no speech, use an empty string.
Reply with only this JSON: {"transcript": "..."}`;
      const j = parseJSON(await ask(this.key(), [{inlineData:{mimeType:"audio/wav", data:await b64(w)}}, {text:prompt}], [...MODELS].reverse(), 45000 + w.size / 80));
      if (typeof j.transcript === "string" && j.transcript.trim()) out.push(j.transcript.trim());
    }
    return out.join("\n");
  },
  async json(prompt, people){ const m = DN.mask(people || []); return deep(parseJSON(await ask(this.key(), m.hide(prompt), MODELS, 60000 + prompt.length)), m.show); }
};

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
})();
