# Ask box retrieval eval (issue #89)

Checks whether a question in everyday words finds the same papers as the same question in technical words.

```sh
python3 tools/build_experts.py      # builds /<slug>/corpus.json, which the eval reads
node eval/run.js                     # all pairs
node eval/run.js --split dev         # only the pairs a fix may be tuned on
node eval/run.js --split test        # held-out pairs: report these, don't tune on them
node eval/run.js --verbose           # per-question scores
node eval/run.js --json out.json     # machine-readable results
```

To check a retrieval change, save a run first and compare against it. Averages over a few pairs can hide one question getting much worse, so this also counts how many questions got better, stayed the same or got worse:

```sh
node eval/run.js --split test --json before.json   # on main
node eval/run.js --split test --compare before.json   # on your branch
```

## What it measures

`run.js` loads the real retrieval code from the repo rather than a copy, so it scores whatever is checked in:

| Path | Code | Metric | Why |
| --- | --- | --- | --- |
| Worker (live Ask box) | `narrow()` in `worker/src/index.js` | recall@40 | For experts with more than 40 papers, Claude only reads the 40 abstracts `narrow()` picks. A gold paper outside those 40 cannot be cited. |
| Browser fallback | `localSearch()` in `assets/expert.js` | recall@5, MRR | It shows the top 5 papers and quotes from the top 3. |

- **recall@k** = gold papers in the top k ÷ min(number of gold papers, k). A perfect top k scores 1 even if there are more gold papers than k.
- **MRR** = 1 / rank of the first gold paper in the top 5 (0 if none).

Each metric is reported separately for the technical and everyday questions, along with the gap between them.

## The question set

`questions.json` has 42 pairs for four experts with corpora of different sizes: henrik-zetterberg (2,845 papers), steve-horvath (540), randy-bateman (378) and dan-belsky (223). Each pair has:

- `technical`: the question in the papers' vocabulary
- `everyday`: the same question as a visitor might type it
- `gold`: pmids of the papers that directly study the topic. Each pair's `gold_rule` says how they were chosen. Borderline papers were checked against their abstracts.
- `split`: `dev` or `test`. About 30% of each expert's pairs are held out. They are picked by a seeded shuffle in `make_questions.js`, not by hand. `hz-01`, the example from issue #89, is always in `dev`.

To change the set, edit `make_questions.js` and run `node eval/make_questions.js`. Once `frozen` is true, change the set only in a separate PR from any retrieval change, so a fix is never scored on questions written after it.
