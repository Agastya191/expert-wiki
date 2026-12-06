#!/usr/bin/env node
// Retrieval eval for the Ask box (issue #89): do everyday-word questions find the same papers as technical ones?
//
// Usage: node eval/run.js [--split dev|test|all] [--verbose] [--json out.json] [--compare before.json]
//
// It loads the real retrieval code instead of copying it, so the numbers always reflect what is in the repo:
//   worker  = narrow() from worker/src/index.js: picks the abstracts Claude reads (the live Ask box)
//   local   = localSearch() from assets/expert.js: the in-browser fallback, shows the top 5
// Corpora come from the built /<slug>/corpus.json files (run python3 tools/build_experts.py first).

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const SPLIT = opt("--split", "all");
const VERBOSE = args.includes("--verbose");
const JSON_OUT = opt("--json", null);
const COMPARE = opt("--compare", null); // a --json file from an earlier run, e.g. before a retrieval change

// ---- Load the real retrieval functions -------------------------------------------------------

function loadNarrow() {
  const src = fs.readFileSync(path.join(ROOT, "worker/src/index.js"), "utf8")
    .replace(/^export default/m, "const __worker =");
  const ctx = vm.createContext({});
  vm.runInContext(src + "\n;globalThis.__narrow = narrow; globalThis.__MAX = MAX_PAPERS;", ctx);
  return { narrow: ctx.__narrow, max: ctx.__MAX };
}

function loadLocalSearch() {
  const src = fs.readFileSync(path.join(ROOT, "assets/expert.js"), "utf8");
  const start = src.indexOf("var STOP =");
  const end = src.indexOf("var showLocal");
  if (start < 0 || end < 0) throw new Error("Could not find localSearch() in assets/expert.js");
  // localSearch() calls corpus(), which fetches corpus.json in the browser; here it returns the corpus we pass in.
  const ctx = vm.createContext({ __corpus: null });
  vm.runInContext("var corpus = function () { return Promise.resolve(__corpus); };\n" +
    src.slice(start, end) + "\nglobalThis.__localSearch = localSearch;", ctx);
  return async (corpus, q) => {
    // localSearch() caches word lists on the paper objects, so give it a fresh copy each time.
    ctx.__corpus = { ...corpus, papers: corpus.papers.map((p) => ({ ...p })) };
    return ctx.__localSearch(q);
  };
}

// ---- Metrics ---------------------------------------------------------------------------------

// recall@k: share of the gold papers found in the top k, capped so a perfect top k scores 1 even when
// there are more than k gold papers.
const recallAt = (ids, gold, k) => ids.slice(0, k).filter((id) => gold.has(id)).length / Math.min(gold.size, k);
// MRR: 1 / rank of the first gold paper (0 if none in the list).
const rr = (ids, gold) => { const i = ids.findIndex((id) => gold.has(id)); return i < 0 ? 0 : 1 / (i + 1); };

// ---- Run -------------------------------------------------------------------------------------

async function main() {
  const evalSet = JSON.parse(fs.readFileSync(path.join(__dirname, "questions.json"), "utf8"));
  const { narrow, max } = loadNarrow();
  const localSearch = loadLocalSearch();
  const corpora = {};
  const getCorpus = (slug) => corpora[slug] ||
    (corpora[slug] = JSON.parse(fs.readFileSync(path.join(ROOT, slug, "corpus.json"), "utf8")));

  const pairs = evalSet.pairs.filter((p) => SPLIT === "all" || p.split === SPLIT);
  const rows = [];
  for (const pair of pairs) {
    const corpus = getCorpus(pair.expert);
    const known = new Set(corpus.papers.map((p) => p.pmid));
    const missing = pair.gold.filter((id) => !known.has(id));
    if (missing.length) throw new Error(`${pair.id}: gold pmids not in ${pair.expert} corpus: ${missing}`);
    const gold = new Set(pair.gold);
    for (const style of ["technical", "everyday"]) {
      const q = pair[style];
      // Same call the worker makes (corpus.expand is ignored by versions of narrow() without it).
      const wIds = narrow(corpus.papers.filter((p) => p.abstract), q, corpus.expand).map((p) => p.pmid);
      const lIds = (await localSearch(corpus, q)).map((p) => p.pmid);
      rows.push({
        id: pair.id, expert: pair.expert, split: pair.split, style, q,
        worker_recall40: recallAt(wIds, gold, max),
        local_recall5: recallAt(lIds, gold, 5),
        local_mrr: rr(lIds, gold),
        local_top5: lIds,
      });
    }
  }

  const mean = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
  const f = (x) => x.toFixed(2);
  const METRICS = [["worker_recall40", `worker recall@${max}`], ["local_recall5", "local recall@5"], ["local_mrr", "local MRR"]];
  const summarize = (rs) => Object.fromEntries(["technical", "everyday"].map((s) =>
    [s, Object.fromEntries(METRICS.map(([k]) => [k, mean(rs.filter((r) => r.style === s).map((r) => r[k]))]))]));

  const table = (label, rs) => {
    const s = summarize(rs);
    console.log(`\n${label}  (${rs.length / 2} pairs)`);
    console.log("  metric               technical  everyday  gap");
    for (const [k, name] of METRICS)
      console.log(`  ${name.padEnd(20)} ${f(s.technical[k]).padStart(9)} ${f(s.everyday[k]).padStart(9)} ${f(s.technical[k] - s.everyday[k]).padStart(5)}`);
    return s;
  };

  console.log(`Split: ${SPLIT}`);
  const overall = table("ALL EXPERTS", rows);
  const byExpert = {};
  for (const slug of [...new Set(rows.map((r) => r.expert))])
    byExpert[slug] = table(`${slug} (${getCorpus(slug).papers.length} papers)`, rows.filter((r) => r.expert === slug));

  if (VERBOSE) {
    console.log("\nPer question (worker recall@40 / local recall@5 / local MRR):");
    for (const r of rows)
      console.log(`  ${r.id.padEnd(7)} ${r.style.padEnd(9)} ${f(r.worker_recall40)} ${f(r.local_recall5)} ${f(r.local_mrr)}  ${r.q}`);
  }
  if (COMPARE) {
    // Averages over a few pairs can hide one pair getting much worse, so count each question's change too.
    const before = new Map(JSON.parse(fs.readFileSync(COMPARE, "utf8")).rows.map((r) => [`${r.id}|${r.style}`, r]));
    const matched = rows.filter((r) => before.has(`${r.id}|${r.style}`));
    if (!matched.length) throw new Error(`No questions in ${COMPARE} match this run (check --split)`);
    console.log(`\nCHANGE vs ${path.basename(COMPARE)}  (${matched.length} questions; better / same / worse)`);
    for (const [k, name] of METRICS)
      for (const style of ["technical", "everyday"]) {
        const d = matched.filter((r) => r.style === style).map((r) => ({ r, b: before.get(`${r.id}|${r.style}`)[k] }));
        const better = d.filter((x) => x.r[k] > x.b + 1e-9).length;
        const worse = d.filter((x) => x.r[k] < x.b - 1e-9);
        const list = worse.map((x) => `${x.r.id} ${f(x.b)}->${f(x.r[k])}`).join(", ");
        console.log(`  ${name.padEnd(20)} ${style.padEnd(9)} ${String(better).padStart(3)} / ${String(d.length - better - worse.length).padStart(3)} / ${String(worse.length).padStart(3)}${list ? "   worse: " + list : ""}`);
      }
  }
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ split: SPLIT, overall, byExpert, rows }, null, 1));
}

main().catch((e) => { console.error(e); process.exit(1); });
