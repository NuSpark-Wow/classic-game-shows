// Classic Game Shows — writes each game's round, judges answers, plays the "Who's the Real One?" challengers,
// and writes the Learn More cards. The code (not the AI) decides who is telling the truth, who bluffs and who wins.
// Parts (POST JSON with "part"):
//   round  { game, age, era, avoid:[...], real }  -> the game's content (see GAMES below)
//   judge  { answer, aliases, guess, q }          -> { correct }
//   swapcat { age, titles, avoid }                -> { category }  (one fresh board category)
//   pick   { guess, options:[...], q, many }      -> { index } or { indexes:[...] }  (which answers the guess matches)
//   ask    { age, person, claim, facts, real, to, question, history } -> { reply }
//   learn  { game, age, subject, answer, context } -> { title, about, impact, facts:[5] }
// Env: ANTHROPIC_API_KEY (required), CLAUDE_MODEL (writer, default Sonnet), CLAUDE_CHECK_MODEL (quick jobs, default Haiku)
// Optional: UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL + KV_REST_API_TOKEN) to remember
// recently played content site-wide for more variety. Nothing about players is stored.

const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const FAST = process.env.CLAUDE_CHECK_MODEL || "claude-haiku-5-5";
const HOURLY_LIMIT = 300;
const hits = new Map();

const AGE = {
  teen: "kids and teens ages 10 to 17. Middle and high school level. Fun, upbeat, totally family-friendly. Nothing romantic, nothing gross.",
  adult: "adults (18+). Grown-up general knowledge and pop culture through the decades, a little witty and cheeky, but always clean: PG-13 at most, no innuendo, no crude jokes."
};
const SAFE = "Everything must be family-friendly, true and checkable. Never about current politics, elections, religion debates, tragedies, violence, crime, drugs or alcohol, or anything mean about groups of people. No private people. Topics are national or worldwide, never just one city (no local-only references). Never quote song lyrics, poems or passages from books. Never mention any real TV game show, its host, its name or its catchphrases. Celebrity characters are made up; never put words in a real celebrity's mouth.";
const STR = { type: "string" };
const ARR = it => ({ type: "array", items: it });
const OBJ = (props, req) => ({ type: "object", properties: props, required: req || Object.keys(props) });

// ---------- the 10 games ----------
const PANEL = [
  "Dottie Flash (bubbly, says the first silly thing that pops into her head)",
  "Professor Pemberton (stuffy know-it-all, very literal)",
  "Rex Rocket (loud, goofy, loves food)",
  "Lulu Starlight (glamorous, dramatic)",
  "Chuck Barnaby (laid-back joker)",
  "Gigi Gadget (clever, a little sarcastic)"
];
const GAMES = {
  blank: {
    max: 3500,
    ask: (a) => `Write a "Fill in the Blank" round. The player tries to match the answers of a 6-member celebrity panel.
Write 4 funny statements, each with ONE blank shown as ____ . Good ones have several likely answers (e.g. "Clumsy Carl tripped so hard he landed in a giant bowl of ____."). Keep them silly and clean for ${a}.
For each statement, write each panelist's answer (1-3 words) plus a short in-character quip (under 14 words). Panelists, in this order: ${PANEL.join("; ")}. Make 3-5 of the 6 answers the most common, obvious answer so a player can match them; the rest can be quirky.
Also write a bonus "Audience Match": a phrase with a blank like "Apple ____", with the top 3 answers people would most likely say and points 500, 250, 100 (top answer 500).
Each statement and the bonus gets a hint: a gentle nudge that doesn't give the answer away.`,
    schema: OBJ({
      statements: ARR(OBJ({ text: STR, hint: STR, panel: ARR(OBJ({ answer: STR, quip: STR })) })),
      bonus: OBJ({ phrase: STR, hint: STR, answers: ARR(OBJ({ text: STR, points: { type: "number" }, aliases: ARR(STR) })) })
    }),
    check: j => Array.isArray(j.statements) && j.statements.length >= 3 && j.statements.every(s => /_{2,}/.test(s.text) && Array.isArray(s.panel) && s.panel.length >= 6) && j.bonus && Array.isArray(j.bonus.answers) && j.bonus.answers.length >= 3
  },
  pyramid: {
    max: 5000,
    ask: (a) => `Write a "Pyramid Climb" round for ${a}. A celebrity partner gives the player clues and the player guesses the words.
MAIN GAME: 2 categories (fun names like "Things That Are Sticky" or "Famous Ships"), each with 6 words or short phrases. Each word gets 3 clues from the partner, getting easier (never use the word itself, part of it, or a rhyme of it), 1-3 aliases (other accepted answers), and a hint.
WINNER'S CIRCLE: 6 categories phrased like "Things That Bounce" or "Things You Find in a Garage". For each, a list of 4 items the partner would say, the category as the answer, 3-5 aliases (other ways to say the same category), and a hint.`,
    schema: OBJ({
      categories: ARR(OBJ({ name: STR, words: ARR(OBJ({ word: STR, aliases: ARR(STR), clues: ARR(STR), hint: STR })) })),
      circle: ARR(OBJ({ items: ARR(STR), answer: STR, aliases: ARR(STR), hint: STR }))
    }),
    check: j => Array.isArray(j.categories) && j.categories.length >= 2 && j.categories.every(c => Array.isArray(c.words) && c.words.length >= 5 && c.words.every(w => w.word && Array.isArray(w.clues) && w.clues.length >= 2)) && Array.isArray(j.circle) && j.circle.length >= 5
  },
  password: {
    max: 4500,
    ask: (a) => `Write a "One Word Clue" round for ${a}. Two teams try to guess a secret word from ONE-WORD clues.
Write 5 secret words (common nouns, verbs or adjectives everyone knows). For each: 6 one-word clues, from tricky to easy (never the word itself, part of it, or a rhyme); for each clue, a plausible WRONG one-word guess someone might make from the clues so far; 1-3 aliases (plurals, close forms); and a hint.
Then a LIGHTNING ROUND: 5 more secret words, each with 4 one-word clues (easy to medium) and aliases.
Every clue must be exactly one word, no spaces or hyphens.`,
    schema: OBJ({
      words: ARR(OBJ({ word: STR, aliases: ARR(STR), clues: ARR(STR), wrong_guesses: ARR(STR), hint: STR })),
      lightning: ARR(OBJ({ word: STR, aliases: ARR(STR), clues: ARR(STR) }))
    }),
    check: j => Array.isArray(j.words) && j.words.length >= 4 && j.words.every(w => w.word && Array.isArray(w.clues) && w.clues.length >= 4) && Array.isArray(j.lightning) && j.lightning.length >= 3
  },
  wheel: {
    max: 1800,
    ask: (a) => `Write a "Spin & Solve" round for ${a}: 3 word puzzles plus 1 bonus puzzle.
Each puzzle is a well-known phrase, saying, place, thing, food or everyday activity that ${a} would know. 2 to 5 words, 10 to 26 letters total. Only letters A-Z, spaces, apostrophes, hyphens and &. No song titles, no movie or TV titles, no brand names.
Categories to use: Phrase, Thing, Place, Food & Drink, What Are You Doing?, Around the House, Same Name, Fun & Games. Each puzzle gets a hint (a nudge, not the answer). The bonus puzzle is a little shorter (8 to 16 letters).`,
    schema: OBJ({
      puzzles: ARR(OBJ({ category: STR, phrase: STR, hint: STR })),
      bonus: OBJ({ category: STR, phrase: STR, hint: STR })
    }),
    check: j => {
      const fix = p => { if (p && p.phrase) p.phrase = String(p.phrase).toUpperCase().replace(/[^A-Z '&-]/g, "").replace(/\s+/g, " ").trim(); return p && p.phrase && p.phrase.replace(/[^A-Z]/g, "").length >= 4 && p.phrase.length <= 44; };
      return Array.isArray(j.puzzles) && j.puzzles.filter(fix).length >= 3 && j.bonus && fix(j.bonus) && (j.puzzles = j.puzzles.filter(p => p.phrase && p.phrase.replace(/[^A-Z]/g, "").length >= 4)).length >= 3;
    }
  },
  board: {
    max: 5000,
    ask: (a, b) => `Write ${b.half ? "HALF of " : ""}an "Answer to the Question" board for ${a}: ${b.half ? "3" : "6"} categories with 5 clues each, plus a final clue.${b.subjects ? " Build the categories (with fun names) around these subjects, one each: " + b.subjects.join(", ") + "." : ""}
The clue is written as a statement ("This planet is known as the Red Planet."); the player responds in the form of a question. Clues go from easy (row 1) to hard (row 5). Category names should be clever and fun.
For each clue give the answer as a short noun phrase WITHOUT "What is" (e.g. "Mars"), 1-4 aliases (other accepted forms), and a hint. Every fact must be correct and have exactly one right answer.
The final clue is a little harder, from a 7th category.`,
    schema: OBJ({
      categories: ARR(OBJ({ title: STR, clues: ARR(OBJ({ clue: STR, answer: STR, aliases: ARR(STR), hint: STR })) })),
      final: OBJ({ category: STR, clue: STR, answer: STR, aliases: ARR(STR), hint: STR })
    }),
    check: j => Array.isArray(j.categories) && j.categories.length >= 3 && j.categories.every(c => c.title && Array.isArray(c.clues) && c.clues.length >= 5 && c.clues.every(k => k.clue && k.answer)) && j.final && j.final.clue && j.final.answer
  },
  squares: {
    max: 4200,
    ask: (a) => `Write a "Tic-Tac-Truth" round for ${a}: 14 trivia questions for a tic-tac-toe board of made-up celebrity stars.
For each question: the question (short, fun, from science, history, animals, food, geography, inventions, sports, the human body, everyday life); the TRUE answer (short); a BLUFF answer that is wrong but sounds believable (short); a funny family-friendly joke the star says first (a "zinger", under 16 words, not the answer); and a hint. Facts must be true.`,
    schema: OBJ({ questions: ARR(OBJ({ q: STR, answer: STR, bluff: STR, zinger: STR, hint: STR })) }),
    check: j => Array.isArray(j.questions) && j.questions.length >= 10 && j.questions.every(q => q.q && q.answer && q.bluff)
  },
  feud: {
    max: 4200,
    ask: (a, b) => `Write a "What Most People Said" round for ${a}. There is NO real survey: give your best estimate of what 100 people would say.
Write 3 main questions ("Name something people do right after they wake up."). Question 1 has exactly ${b.counts[0]} answers, question 2 has exactly ${b.counts[1]}, question 3 has exactly ${b.counts[2]}. Answers are sorted from most to least popular, with points that add up to 80-98 for each question, and 2-4 aliases each (other ways to say it).
Then 5 quick-round questions, each with 5 answers sorted by points (add up to 70-95) and aliases.
Each main question gets a hint. Questions are light, everyday and clean.`,
    schema: OBJ({
      questions: ARR(OBJ({ q: STR, hint: STR, answers: ARR(OBJ({ text: STR, points: { type: "number" }, aliases: ARR(STR) })) })),
      fast: ARR(OBJ({ q: STR, answers: ARR(OBJ({ text: STR, points: { type: "number" }, aliases: ARR(STR) })) }))
    }),
    check: j => Array.isArray(j.questions) && j.questions.length >= 3 && j.questions.every(q => Array.isArray(q.answers) && q.answers.length >= 4) && Array.isArray(j.fast) && j.fast.length >= 5
  },
  truth: {
    max: 3500,
    ask: (a, b) => `Write a "Who's the Real One?" round for ${a}.
Pick ONE real, well-documented person from history (no longer living, from before 1990) with an unusual true story that ${a} may not know. This time pick ${b.spice.who}, ${b.spice.when}, ${b.spice.where}. Not someone mainly famous for crime, war or tragedy.
Three challengers all claim to be this person. Challenger #${b.real} is the REAL one and only ever says true things. The other two are impostors who answer confidently and believably, but each slips once in a small detail.
Write: the person's name; their claim, first person, 3-4 sentences ("I, Bessie Coleman, ..."), which is all true; 8 true facts about them; and 6 panel questions from three made-up celebrity panelists, 2 each, in this order: ${b.order.join(", ")}. Each question names a challenger number (1, 2 or 3) and has that challenger's in-character answer (1-2 sentences). Spread them out: every challenger gets asked at least once, and at least two questions go to the real one. Second-round questions can follow up on earlier answers.
Also a hint: one true fact the real challenger would know that a faker probably wouldn't.`,
    schema: OBJ({
      person: OBJ({ name: STR, claim: STR, facts: ARR(STR), hint: STR }),
      panel: ARR(OBJ({ asker: STR, to: { type: "number" }, q: STR, a: STR }))
    }),
    check: j => j.person && j.person.name && j.person.claim && Array.isArray(j.person.facts) && j.person.facts.length >= 5 && Array.isArray(j.panel) && j.panel.length >= 4
  },
  conc: {
    max: 2500,
    ask: (a) => `Write 3 picture-rebus puzzles for a memory-match game (like the classic TV puzzle board) for ${a}.
A rebus spells a common word or short phrase by "sounding out" pictures: 🌞 + 🌻 = SUNFLOWER, ⭐ + 🐟 = STARFISH, 🔥 + 🪵 = FIREWOOD, 🐝 + 🐝 + 🐝 = BUSY BEES.
Rules: the answer is 1 to 3 everyday words. Build it from pieces: "pic" (one or two standard emoji), "plus", "minus", and only when there is no picture, "letters" (1 to 4 capital letters). At least three-quarters of the non-plus/minus pieces must be pics. Use 2 to 7 pieces. The pictures must clearly sound out the answer to someone who knows the trick; no obscure emoji.
Also give: a category (Thing, Phrase, Food, Animal, Place, Nature, Around the House, Science), 1-3 aliases (other accepted answers), a hint (a nudge, not the answer), and "reading": how it sounds out (e.g. "sun + flower").
Pick answers that are good to learn about (nature, science, inventions, animals, everyday things, well-known sayings).`,
    schema: OBJ({ puzzles: ARR(OBJ({ category: STR, answer: STR, aliases: ARR(STR), hint: STR, reading: STR, pieces: ARR(OBJ({ kind: { type: "string", enum: ["pic", "letters", "plus", "minus"] }, value: STR }, ["kind"])) })) }),
    check: j => {
      if (!Array.isArray(j.puzzles)) return false;
      j.puzzles = j.puzzles.filter(p => {
        if (!p || !p.answer || !Array.isArray(p.pieces)) return false;
        p.answer = String(p.answer).replace(/[^A-Za-z '&-]/g, "").trim();
        p.pieces = p.pieces.filter(x => x && ["pic", "letters", "plus", "minus"].includes(x.kind)).slice(0, 8).map(x => ({ kind: x.kind, value: x.kind === "letters" ? String(x.value || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4) : x.kind === "pic" ? String(x.value || "").slice(0, 12) : "" })).filter(x => x.kind !== "letters" || x.value).filter(x => x.kind !== "pic" || x.value);
        const main = p.pieces.filter(x => x.kind === "pic" || x.kind === "letters");
        return p.answer.length >= 3 && main.length >= 2 && main.filter(x => x.kind === "pic").length / main.length >= 0.6;
      });
      return j.puzzles.length >= 2;
    }
  },
  ladder: {
    max: 4500,
    ask: (a) => `Write a "Money Ladder" game for ${a}: 16 multiple-choice questions that climb from very easy (question 1) to very hard (question 16).
Each has 4 short options with exactly one right answer, the right option copied exactly into "correct", a hint (a nudge), and a one-sentence "why". Mix subjects: science, history, geography, words, animals, food, sports, inventions, space, art and music history, everyday life. Wrong options are believable. Facts must be correct.`,
    schema: OBJ({ questions: ARR(OBJ({ q: STR, options: ARR(STR), correct: STR, hint: STR, why: STR })) }),
    check: j => {
      if (!Array.isArray(j.questions)) return false;
      j.questions = j.questions.filter(q => {
        if (!q || !Array.isArray(q.options) || q.options.length < 4) return false;
        q.options = q.options.slice(0, 4).map(String);
        if (!q.options.includes(q.correct)) {
          const c = String(q.correct || "").trim().toLowerCase().replace(/^[a-d][:.)]\s*/, "");
          const hit = q.options.find(o => o.trim().toLowerCase() === c) || q.options.find(o => o.toLowerCase().includes(c) && c.length > 2);
          if (!hit) return false;
          q.correct = hit;
        }
        return true;
      });
      return j.questions.length >= 15;
    }
  }
};
const ERAS = { "today": "today" };

// ---------- variety ----------
// Every round gets random themes picked by the code, and (when Upstash is connected) the last answers played
// site-wide are sent as "don't reuse", so people who play a lot keep getting fresh games.
const SUBJECTS = ["outer space","the ocean","dinosaurs","inventions","the human body","weather","volcanoes and earthquakes","insects","birds","jungle animals","pets","farm life","famous explorers","ancient Egypt","ancient Greece and Rome","the Middle Ages","the American West","the 1950s","the 1960s","the 1970s","the 1980s","the 1990s","world geography","US states","national parks","famous landmarks","rivers and mountains","flags and capitals","food from around the world","desserts","breakfast","fruits and vegetables","cooking","baseball","football","basketball","the Olympics","board games","toys through the decades","cartoons (made-up references only)","classical music","musical instruments","art and famous painters","architecture","words and spelling","idioms and sayings","math and numbers","money and coins","cars","trains","airplanes and flight","boats and ships","computers","video games history","phones through the years","radio and early TV","holidays","the calendar","colors","shapes","clothing and fashion history","school","jobs and careers","fairy tales and fables","mythology","knights and castles","pirates","the moon","planets","stars and constellations","chemistry in the kitchen","electricity","magnets","light and sound","plants and trees","flowers","deserts","the Arctic and Antarctica","islands","bridges and tunnels","skyscrapers","famous firsts","world records","hobbies","camping and the outdoors","the circus","amusement parks","inventors","the post office and mail","libraries and books","newspapers","photography"];
const TRUTH_WHO = ["an inventor","an explorer","a pilot","a scientist","an athlete","an entrepreneur","a record-setter","a doctor or nurse pioneer","an engineer","a mathematician","a naturalist","an astronomer","a photographer","an architect","a food pioneer","a teacher or education pioneer","a mountain climber","a deep-sea diver","a showman or circus performer","a mapmaker"];
const TRUTH_WHEN = ["from the 1700s","from the 1800s","from 1900 to 1930","from 1930 to 1960","from 1960 to 1990","from any era before 1990"];
const TRUTH_WHERE = ["from the United States","from Europe","from Asia","from Africa","from Latin America","from Canada or Australia","from anywhere in the world"];
const STYLES = {
  blank: ["school and classroom mix-ups","kitchen disasters","pets misbehaving","vacation trouble","sports bloopers","weird inventions","fairy-tale characters in modern life","office or job chaos"],
  feud: ["home life","food","school or work","holidays","travel","hobbies","growing up","around town"],
  squares: ["science","history","animals","geography","sports","food","inventions","words"],
  ladder: ["mixed subjects","a little history-heavy","a little science-heavy","a little geography-heavy","a little pop-culture and arts heavy"]
};
const pickN = (a, n) => { const c = a.slice(), out = []; while (out.length < n && c.length) out.push(c.splice(Math.floor(Math.random() * c.length), 1)[0]); return out; };
const pickOne = a => a[Math.floor(Math.random() * a.length)];
const R_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const R_TOK = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
async function redis(cmd) {
  if (!R_URL || !R_TOK) return null;
  try {
    const r = await fetch(R_URL, { method: "POST", headers: { Authorization: `Bearer ${R_TOK}`, "Content-Type": "application/json" }, body: JSON.stringify(cmd) });
    const j = await r.json(); return j.result ?? null;
  } catch (e) { return null; }
}
function played(game, o) {
  try {
    if (game === "blank") return o.statements.map(x => x.text);
    if (game === "pyramid") return o.categories.flatMap(c => c.words.map(w => w.word)).concat(o.circle.map(c => c.answer));
    if (game === "password") return o.words.concat(o.lightning || []).map(w => w.word);
    if (game === "wheel") return o.puzzles.map(p => p.phrase).concat(o.bonus ? [o.bonus.phrase] : []);
    if (game === "board") return o.categories.map(c => c.title).concat(o.categories.flatMap(c => c.clues.map(k => k.answer)));
    if (game === "squares" || game === "ladder") return o.questions.map(q => q.q);
    if (game === "feud") return o.questions.concat(o.fast || []).map(q => q.q);
    if (game === "truth") return [o.person.name];
    if (game === "conc") return o.puzzles.map(p => p.answer);
  } catch (e) {}
  return [];
}

// ---------- helpers ----------
async function anthropic(body) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body)
  });
  if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error("api_" + r.status + " " + t.slice(0, 200)); }
  return r.json();
}
async function callTool(system, tool, user, maxTokens, check, model) {
  const m = model || MODEL;
  const data = await anthropic({
    model: m, max_tokens: maxTokens, system,
    ...(/haiku/i.test(m) ? { thinking: { type: "disabled" } } : {}),
    tools: [tool], tool_choice: { type: "tool", name: tool.name },
    messages: [{ role: "user", content: user }]
  });
  if (data.stop_reason === "max_tokens") throw new Error("too_long");
  const block = (data.content || []).find(b => b.type === "tool_use");
  if (block && block.input && check(block.input)) return block.input;
  throw new Error("bad_shape");
}
async function tryTwice(fn, first, second) {
  try { return await fn(first || MODEL); } catch (e) { console.error("retry:", e.message); return await fn(second || MODEL); }
}
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
const ageOf = a => AGE[a] ? a : "adult";
const safeHtml = (s, n) => clip(s, n || 1500).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/&lt;(\/?)b&gt;/g, "<$1b>");
function limited(req) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "x";
  const now = Date.now(), hr = 3600e3;
  const list = (hits.get(ip) || []).filter(t => now - t < hr);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > HOURLY_LIMIT;
}
const systemFor = age => `You write content for "Classic Game Shows", a Learn...Wow! game tool hosted by Mr. Paul, a warm, funny teacher. Audience: ${AGE[ageOf(age)]}\n${SAFE}`;

// ---------- parts ----------
async function round(b) {
  const g = GAMES[b.game];
  if (!g) throw new Error("bad_game");
  const age = ageOf(b.age);
  const extra = { real: [1, 2, 3].includes(+b.real) ? +b.real : 1 + Math.floor(Math.random() * 3), eraText: ERAS[b.era] || ERAS.today };
  const rkey = `cgs:recent:${b.game}`;
  const recent = ((await redis(["LRANGE", rkey, 0, 59])) || []).map(s => clip(s, 60)).filter(Boolean);
  const mine = Array.isArray(b.avoid) ? b.avoid.slice(-60).map(s => clip(s, 60)).filter(Boolean) : [];
  const avoid = [...new Set(mine.concat(recent))].slice(-100);
  const ra = v => Math.min(8, Math.max(4, Math.round(+v) || 6));
  extra.counts = Array.isArray(b.counts) && b.counts.length === 3 ? b.counts.map(ra) : [8, 6, 4];
  extra.order = Array.isArray(b.order) && b.order.length ? b.order.map(s => clip(s, 40)) : ["Dottie Flash", "Professor Pemberton", "Rex Rocket", "Dottie Flash", "Professor Pemberton", "Rex Rocket"];
  extra.spice = { who: pickOne(TRUTH_WHO), when: pickOne(TRUTH_WHEN), where: pickOne(TRUTH_WHERE) };
  const theme = STYLES[b.game] ? `\n\nFor variety, lean this round toward: ${pickOne(STYLES[b.game])}, and touch on some of these subjects: ${pickN(SUBJECTS, 4).join(", ")}.`
    : ["pyramid", "password", "wheel", "conc"].includes(b.game) ? `\n\nFor variety, draw from some of these subjects this time: ${pickN(SUBJECTS, 5).join(", ")}.` : "";
  const fresh = "\nAvoid the most overused trivia and the most obvious picks; surprise the player with something fresh.";
  const tailOf = () => theme + fresh + (avoid.length ? `\n\nDon't reuse any of these (already played): ${avoid.join("; ")}.` : "") + `\n\nRandom seed for variety: ${Math.random().toString(36).slice(2, 8)}.`;
  const user = g.ask(AGE[age], extra) + tailOf();
  const tool = { name: "game_round", description: "The round's content.", input_schema: g.schema };
  const t0 = Date.now();
  const write = async (u) => {
    try { return await callTool(systemFor(age), tool, u, g.max, g.check, MODEL); }
    catch (e) {
      console.error("first try failed:", e.message);
      if (Date.now() - t0 > 24000) throw e;            // not enough time left for a second try
      return await callTool(systemFor(age), tool, u, g.max, g.check, FAST);
    }
  };
  let out;
  if (b.game === "board") {
    const subs = pickN(SUBJECTS, 6);
    const tail = fresh + (avoid.length ? `\n\nDon't reuse any of these (already played): ${avoid.join("; ")}.` : "") + `\n\nRandom seed: ${Math.random().toString(36).slice(2, 8)}.`;
    const [h1, h2] = await Promise.all([1, 2].map(h => write(g.ask(AGE[age], Object.assign({}, extra, { half: h, subjects: subs.slice((h - 1) * 3, h * 3) })) + tail)));
    out = { categories: h1.categories.slice(0, 3).concat(h2.categories.slice(0, 3)), final: h2.final || h1.final };
  } else out = await write(user);
  if (b.game === "truth") out.real = extra.real;
  const sig = played(b.game, out).map(s => clip(s, 60)).filter(Boolean);
  if (sig.length) { await redis(["LPUSH", rkey, ...sig]); await redis(["LTRIM", rkey, 0, 59]); }
  if (b.game === "wheel") { out.puzzles.forEach(p => p.phrase = p.phrase.toUpperCase().trim()); out.bonus.phrase = out.bonus.phrase.toUpperCase().trim(); }
  if (b.game === "password") out.words.concat(out.lightning).forEach(w => w.clues = w.clues.map(c => String(c).trim().split(/[\s-]+/)[0]));
  return out;
}

async function swapcat(b) {
  const age = ageOf(b.age);
  const g = GAMES.board;
  const avoid = (Array.isArray(b.avoid) ? b.avoid : []).slice(-60).map(s => clip(s, 60)).filter(Boolean);
  const schema = OBJ({ category: OBJ({ title: STR, clues: ARR(OBJ({ clue: STR, answer: STR, aliases: ARR(STR), hint: STR })) }) });
  const tool = { name: "new_category", description: "One new board category.", input_schema: schema };
  const out = await tryTwice(m => callTool(systemFor(age), tool,
    `Write ONE new category for an "Answer to the Question" board for ${AGE[age]}, built around this subject: ${pickOne(SUBJECTS)}. Give it a clever, fun title.
5 clues, easy (row 1) to hard (row 5). The clue is a statement; the player responds with a question. For each clue give the answer as a short noun phrase WITHOUT "What is", 1-4 aliases and a hint. Every fact must be correct with exactly one right answer.
The other categories on the board are: ${(Array.isArray(b.titles) ? b.titles : []).map(s => clip(s, 60)).join("; ") || "-"}. Make this one clearly different.` +
    (avoid.length ? `\nDon't reuse any of these: ${avoid.join("; ")}.` : "") + `\nRandom seed: ${Math.random().toString(36).slice(2, 8)}.`,
    2000, j => j.category && j.category.title && Array.isArray(j.category.clues) && j.category.clues.length >= 5 && j.category.clues.every(k => k.clue && k.answer), m), MODEL, FAST);
  return { category: { title: out.category.title, clues: out.category.clues.slice(0, 5) } };
}

async function judge(b) {
  const answer = clip(b.answer, 120), guess = clip(b.guess, 120);
  if (!answer || !guess.trim()) return { correct: false };
  const tool = { name: "verdict", description: "Is the guess right?", input_schema: OBJ({ correct: { type: "boolean" } }) };
  const out = await callTool("You judge game-show answers kindly but fairly. Accept spelling mistakes, missing or extra 'What is/Who is', plurals, first or last names alone when clear, and the same meaning in other words. Reject a different thing, or an answer that is too vague.", tool,
    `Question/clue: ${clip(b.q, 400)}\nRight answer: ${answer}\nAlso accepted: ${(Array.isArray(b.aliases) ? b.aliases : []).map(s => clip(s, 60)).join("; ") || "-"}\nPlayer said: ${guess}`, 200, j => typeof j.correct === "boolean", FAST);
  return { correct: out.correct };
}

async function pick(b) {
  const opts = (Array.isArray(b.options) ? b.options : []).slice(0, 12).map(s => clip(s, 80));
  const guess = clip(b.guess, 120);
  if (!opts.length || !guess.trim()) return b.many ? { indexes: [] } : { index: -1 };
  const tool = { name: "matches", description: "Which listed answers mean the same as the guess.", input_schema: OBJ({ indexes: ARR({ type: "number" }) }) };
  const out = await callTool("You match a game-show player's answer to a list of answers. A match means the same thing (spelling mistakes, plurals, synonyms and close wording count). A different thing is not a match.", tool,
    `Question: ${clip(b.q, 300)}\nPlayer said: ${guess}\nAnswers:\n${opts.map((o, i) => i + ". " + o).join("\n")}\n${b.many ? "Return EVERY index that matches." : "Return at most ONE index, the best match, or an empty list."}`, 200, j => Array.isArray(j.indexes), FAST);
  const idx = out.indexes.map(Number).filter(i => i >= 0 && i < opts.length);
  return b.many ? { indexes: [...new Set(idx)] } : { index: idx.length ? idx[0] : -1 };
}

async function ask(b) {
  const real = [1, 2, 3].includes(+b.real) ? +b.real : 1, to = [1, 2, 3].includes(+b.to) ? +b.to : 1;
  const isReal = real === to;
  const facts = (Array.isArray(b.facts) ? b.facts : []).slice(0, 10).map(s => clip(s, 200));
  const hist = (Array.isArray(b.history) ? b.history : []).slice(-6).map(h => `Q to #${clip(h.to, 2)}: ${clip(h.q, 200)} / A: ${clip(h.a, 300)}`).join("\n");
  const tool = { name: "reply", description: "The challenger's answer.", input_schema: OBJ({ reply: STR }) };
  const who = isReal
    ? `You ARE the real ${clip(b.person, 80)}. Answer truthfully using real facts about your life. Stay in character, friendly, 1-3 sentences.`
    : `You are an IMPOSTOR pretending to be ${clip(b.person, 80)}. Answer confidently and believably in 1-3 sentences, mostly with true-sounding details, but you don't truly know the person's life, so sometimes you get a small detail a little wrong or stay vague. Never admit you are an impostor.`;
  const out = await callTool(`${systemFor(b.age)}\nYou are Challenger #${to} on a game show where three people claim to be the same person.\n${who}\nIf the question is rude or off-topic, politely steer back to your story.`, tool,
    `The claim everyone made: ${clip(b.claim, 800)}\nTrue facts: ${facts.join(" | ")}\nEarlier questions:\n${hist || "-"}\n\nThe player asks you: ${clip(b.question, 300)}`, 400, j => typeof j.reply === "string" && j.reply.length > 1, FAST);
  return { reply: clip(out.reply, 600) };
}

async function learn(b) {
  const age = ageOf(b.age);
  const tool = { name: "learn_more", description: "A Learn More card.", input_schema: OBJ({ title: STR, about: STR, impact: STR, facts: ARR(STR) }) };
  const out = await tryTwice(m => callTool(systemFor(age), tool,
    `The game just revealed this answer. Write a Learn More card about it.
Game: ${clip(b.game, 30)}
Subject: ${clip(b.subject, 300)}
Answer: ${clip(b.answer, 200)}
Context: ${clip(b.context, 400)}

title: a short title (the answer itself, nicely written).
about: 2 short paragraphs (separate with a blank line) describing the answer in plain English, as a great teacher would. Include one plain-English definition of a key term with the term in <b>bold</b> tags, and bold 2-3 other keywords with <b> tags.
impact: 2-3 sentences on why it matters or how it affected the world or everyday life. Bold 1-2 keywords.
facts: exactly 5 interesting, true, surprising facts, one sentence each.
For a word or phrase, cover where it comes from. For a person, their story. For a price, why it costs that and how its price changed over time.`, 1800, j => j.title && j.about && Array.isArray(j.facts) && j.facts.length >= 4, m), MODEL, FAST);
  return { title: clip(out.title, 120), about: safeHtml(out.about, 1800), impact: safeHtml(out.impact, 700), facts: out.facts.slice(0, 5).map(f => safeHtml(f, 300)) };
}

// ---------- handler ----------
module.exports = async (req, res) => {
  if (!(await require("./_lwgate")(req, res, "classic-game-shows"))) return;
  if (!allowedRequest(req)) return blockRequest(res);
  if (req.method === "GET") return res.json({ ok: true, anthropic_key_set: !!process.env.ANTHROPIC_API_KEY, model: MODEL, fast_model: FAST });
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "missing_key", message: "The studio isn't set up yet." });
  if (limited(req)) return res.status(429).json({ error: "slow_down", message: "That's a lot of game shows! Take a short commercial break and come back soon." });
  let body = req.body || {};
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  try {
    if (body.part === "round") return res.json(await round(body));
    if (body.part === "judge") return res.json(await judge(body));
    if (body.part === "swapcat") return res.json(await swapcat(body));
    if (body.part === "pick") return res.json(await pick(body));
    if (body.part === "ask") return res.json(await ask(body));
    if (body.part === "learn") return res.json(await learn(body));
    return res.status(400).json({ error: "unknown_part" });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: "failed", message: "We're having technical difficulties. Please try again.", detail: String(e && e.message || e).slice(0, 180) });
  }
};

// ---------- website lock ----------
// Only answer this tool's own pages and Paul's websites, so nobody else can run the tool on his credits.
// Add more sites in Vercel with an ALLOWED_SITES setting (comma separated); set LOCK_OFF to 1 to switch the lock off.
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
