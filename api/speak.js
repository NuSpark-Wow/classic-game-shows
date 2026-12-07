// Classic Game Shows voices — ElevenLabs text-to-speech (same voices as Paul's other Learn...Wow! tools)
// Env: ELEVENLABS_API_KEY (required for real voices; without it the page uses the browser voice, or text only)
// Mr. Paul the host rotates 3 big, deep announcer voices (a different one per channel).
// Optional swaps in Vercel: VOICE_HOST_1, VOICE_HOST_2, VOICE_HOST_3 (swap one host voice),
//   VOICE_HOST (one voice for every channel, e.g. Paul's own cloned voice), VOICE_P0 ... VOICE_P17 (the cast), ELEVENLABS_MODEL
// If a host voice isn't available on the ElevenLabs account, Mr. Paul falls back to David automatically.
// Each game uses its own set of cast voices, so every show sounds different. Only the show's own lines are sent here.

const env = k => process.env[k];
const POOL = [
  "nPczCjzI2devNBz1zQrb", // Brian - deep, resonant
  "h2OBoQqre8SPfGehinER", // Melanie - confident
  "fIoDqeVKE9jI9AGvEvZU", // CJ - articulate
  "bmAn0TLASQN7ctGBMHgN", // Bennett - clear, warm
  "iP95p4xoKVk53GoZ742B", // Chris - down-to-earth
  "5MxhuJFpo9hpzbxa88y6", // Megan - crisp
  "bPMKpgEe88vKSwusXTMU", // Bryan - charismatic
  "hpp4J3VqNfWAUOO0d1Us", // Bella - bright, warm
  "pqHfZKP75CvOlQylNhV4", // Bill - wise, mature
  "rCuVrCHOUMY3OwyJBJym", // Maryanne - smooth
  "HKFOb9iktHA85uKXydRT", // Russ - deep, calm
  "Nhs7eitvQWFTQBsf0yiT", // Sarah - approachable
  "plP9aw1rizYgjFfuvLQ7", // Heather - warm, expressive
  "cjVigY5qzO86Huf0OWal", // Eric - smooth
  "XrExE9yKIg1WjnnlVkGX", // Matilda - professional
  "pNInz6obpgDQGcFmaJgB", // Adam - firm
  "VUGQSU6BSEjkbudnJbOj", // Emily - confident
  "nPczCjzI2devNBz1zQrb"  // (spare slot, swap with VOICE_P17)
];
const BACKUP_HOST = "x8EpqJ1pKzP4vo35tTCm"; // David - clear, friendly (backup host)
const VOICES = {
  host: env("VOICE_HOST") || BACKUP_HOST,
  host0: env("VOICE_HOST") || env("VOICE_HOST_1") || "6dcFFb31LVaCdYevmTAx", // Jerry B. - deep, commanding "voice of God" announcer
  host1: env("VOICE_HOST") || env("VOICE_HOST_2") || "34lPwSZ54D8fWbX1aHzk", // Guy - upbeat TV announcer
  host2: env("VOICE_HOST") || env("VOICE_HOST_3") || "VOJyehUzZPmLbl8DHdih"  // Phil - rich baritone radio host
};
POOL.forEach((id, i) => { VOICES["p" + i] = env("VOICE_P" + i) || id; });
// Delivery: the host is warm and steady; contestants and stars are a bit more lively.
const STYLE = {
  host: { stability: 0.4, style: 0.55, speed: 1.03 },
  cast: { stability: 0.38, style: 0.55, speed: 1.05 }
};
const cache = new Map();

module.exports = async (req, res) => {
  if (!(await require("./_lwgate")(req, res, "classic-game-shows"))) return;
  if (!allowedRequest(req)) return blockRequest(res);
  const key = process.env.ELEVENLABS_API_KEY;
  if (req.method === "GET") {
    const out = { api_key_set: !!key, voices: VOICES };
    if (key) {
      try {
        const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICES.host}?output_format=mp3_22050_32`, {
          method: "POST", headers: { "xi-api-key": key, "content-type": "application/json" },
          body: JSON.stringify({ text: "Hi.", model_id: process.env.ELEVENLABS_MODEL || "eleven_flash_v2_5" })
        });
        out.voice = r.ok ? "working" : `error ${r.status}: ${(await r.text()).slice(0, 200)}`;
      } catch (e) { out.voice = "error: " + e.message; }
    }
    return res.json(out);
  }
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!key) return res.status(501).json({ error: "voice_off" });
  const b = req.body || {};
  const voice = VOICES[b.voice] ? b.voice : "host";
  const persona = /^host/.test(voice) ? "host" : "cast";
  const text = String(b.text || "").trim().slice(0, 1200);
  if (!text) return res.status(400).json({ error: "empty" });
  const st = STYLE[persona];
  const ck = voice + "|" + persona + "|" + text;
  if (cache.has(ck)) return res.json(cache.get(ck));
  const tts = id => fetch(`https://api.elevenlabs.io/v1/text-to-speech/${id}?output_format=mp3_44100_64`, {
      method: "POST",
      headers: { "xi-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({
        text: speakable(text).out,
        model_id: process.env.ELEVENLABS_MODEL || "eleven_flash_v2_5",
        voice_settings: { stability: st.stability, similarity_boost: 0.8, style: st.style, speed: st.speed, use_speaker_boost: true }
      })
    });
  try {
    let r = await tts(VOICES[voice]);
    if (!r.ok && /^host/.test(voice) && VOICES[voice] !== BACKUP_HOST) r = await tts(BACKUP_HOST); // host voice missing -> David
    if (!r.ok) return res.status(502).json({ error: "voice_failed" });
    const buf = Buffer.from(await r.arrayBuffer());
    const out = { audio: buf.toString("base64") };
    if (cache.size > 120) cache.clear();
    cache.set(ck, out);
    return res.json(out);
  } catch (e) {
    return res.status(502).json({ error: "voice_failed" });
  }
};

// ---------- read symbols out loud ----------
// "$40" stays as is (the voice reads it right); "x" between numbers -> "times", "÷" -> "divided by", "%" stays.
// The read-along timing is mapped back to the original letters, so the word highlighting on screen still lines up.
const SAY_SYMBOL = { "x": "times", "×": "times", "÷": "divided by", "²": "squared", "√": "the square root of", "−": "minus" };
function speakable(text) {
  const re = /(\d[\d.,]*(?:\s?(?:%|units|days))?|\))(\s*)(x)(\s*)(?=\d|\()|([×÷²√−])/g;
  let out = "", last = 0, m;
  const map = new Array(text.length);
  while ((m = re.exec(text))) {
    const xPos = m[5] ? m.index : m.index + m[1].length + m[2].length;
    for (let i = last; i < xPos; i++) { map[i] = out.length; out += text[i]; }
    const prev = xPos > 0 ? text[xPos - 1] : "", next = xPos + 1 < text.length ? text[xPos + 1] : "";
    const padL = (!prev || /[\s(]/.test(prev)) ? "" : " ";
    const padR = (!next || /[\s.,;:!?)]/.test(next)) ? "" : " ";
    map[xPos] = out.length + padL.length;
    out += padL + SAY_SYMBOL[text[xPos]] + padR;
    last = xPos + 1;
    re.lastIndex = last;
  }
  for (let i = last; i < text.length; i++) { map[i] = out.length; out += text[i]; }
  return { out, map };
}
function remapAlign(al, text) {
  const { out, map } = speakable(text);
  if (!al || out === text || !Array.isArray(al.character_start_times_seconds) || al.character_start_times_seconds.length !== out.length) return al;
  const s = al.character_start_times_seconds, e = al.character_end_times_seconds || s;
  return { characters: text.split(""), character_start_times_seconds: map.map(j => s[j]), character_end_times_seconds: map.map(j => e[j]) };
}

// ---------- website lock ----------
function allowedRequest(req) {
  if (String(process.env.LOCK_OFF || "") === "1") return true;
  const sites = ["nusparkpublishing.com", "nusparkmarketing.com", "nusparklearnwow.com"]
    .concat(String(process.env.ALLOWED_SITES || "").split(",").map(s => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean));
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase().split(":")[0];
  const ok = u => {
    try {
      const h = new URL(u).hostname.toLowerCase();
      return h === host || h === "localhost" || h === "127.0.0.1" || sites.some(d => h === d || h.endsWith("." + d));
    } catch (e) { return false; }
  };
  const origin = req.headers.origin, ref = req.headers.referer || req.headers.referrer;
  if (origin && origin !== "null") return ok(origin);
  if (ref) return ok(ref);
  return req.method === "GET";
}
function blockRequest(res) {
  res.statusCode = 403;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: "not_allowed", message: "This tool only works on NuSpark websites." }));
}
