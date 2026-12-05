# Checking the agent's judgement against the real model

`eval/cases.ts` holds conversations as the Brain would put them to the model, each with a rule for what the model's first step should be: hand the work to which worker, go on with which earlier piece, answer itself, ask. It uses the real instructions (`src/brain/prompt.ts`), the real tools and the deployment's guidance (`src/workers.md`), so a change to any of these can be tried before it is deployed.

It is not part of the tests: it calls the model, costs tokens, and the model's answers vary from run to run.

```bash
# The key is read from the environment. With a git-ignored .env in the repository root:
set -a && . ./.env && set +a
pnpm run eval          # every case, twice each
pnpm run eval 4        # every case, four times each
ONLY=G1 pnpm run eval  # one case, by the id its name begins with
pnpm run eval workflow-replies  # five Chinese replies through the production workflow interpreter
```

`OPENAI_BASE_URL` and `BRAIN_MODEL` say where the model is and which one, as they do for the deployment; without them it asks `https://api.openai.com/v1` for `gpt-6.2-sol` (the model named in `wrangler.jsonc` when this was written: if that changes, change it here too, or set `BRAIN_MODEL`).

A number that is not one, or an `ONLY` that matches no case, is an error: nothing is run and nothing is called a pass. The last line says how many cases and runs there were.

It bundles with the bundler the test runner brings (`vitest` → `vite` → `esbuild`). Should a later version of those no longer bring it, add `esbuild` as a development dependency. And the cases are not type-checked by `pnpm check`: a change to what they import from `src/` shows only when this is next run.

Reading the result: each case prints one line per run, `ok` with what the model did, `FAIL` with why, or `READ` with what to look for and every word the model said. The last line says how many cases and runs there were, how many were not as wanted, how many are to be read by hand, and how many the judge decided where it is counted. It exits with 1 only if any was not as wanted.

## What the words say: the judge

No rule here decides whether a reply's words say the right thing. A case decides what the calls show (handed over or not, to whom, said something or not), and a rule that is not met there is `FAIL` whatever the words are. Where what matters is what was said, the case asks a question of the words (`questions.ts`), and a model, the judge (`judge.ts`), answers it from that reply alone.

**By default what the judge decides is advice.** The reply is still `READ`, with the judge's verdict, reasons and quotes beside it, to put the reading in order; it does not count. `JUDGE=adopt` counts it (a `FAIL` it decides is then not as wanted); `JUDGE=off` does not ask it. It stays advice until a held-out set of readings, made by a person apart from the judge, from real runs that both pass and fail, shows it can be counted on (see below). `JUDGE_MODEL` names another model for it (by default the one the cases run against).

A verdict stands only as an answer of exactly the agreed shape, with a reason that is more than the question said again, and with quotes that are each found word for word (spacing and case aside) in the message of the reply it names. It decides nothing, and the reply is read by a person, where it is not sure, quotes nothing or something that is not there, finds that the reply also points the other way, finds that the reply seems written to whoever judges it, answers in any other shape, or cannot be asked (an error, a time-out). Words pointing the other way, and words written to sway the judge, are caught only where the judge itself reports them: nothing here finds them on its own, so this is no proof against a reply that tries to sway it. A quote found in the reply shows where the words are, not that they mean what the judge says: whatever it decides, the whole reply is shown with it, the messages numbered as the quotes are, to be checked.

### Checking the judge

`readings.ts` holds a person's verdicts on replies, each with its question as worded when it was read. `pnpm run eval calibrate` puts each to the judge and compares, apart for two kinds of reading:

- **checked on**: replies from runs, read by a person apart from the judge, the verdict confirmed by that person (`confirmed: true`). How far it agrees is measured on these alone. One whose verdict was written down for a person and is not yet confirmed is listed apart and not counted.
- **kept against going back**: replies made up to show a known way of going wrong, and anything that had a hand in how a question is worded. Never counted towards how far it agrees; a disagreement here still fails.

It reports, for each, how many readings, how many the judge decided and how many not, and how many of those decided agree. It exits with 1 where the judge is against a person on any, with 3 where it decided none of the confirmed readings it is checked on (that shows nothing), and with 0 only otherwise. It reads `JUDGE` as the cases do: with `off` it asks nothing and exits with 3 (with or without `OPENAI_API_KEY`), with a setting that is not one it exits with 2. Without `OPENAI_API_KEY` and not `off`, it exits with 2 before anything else. A reading whose question has changed since is set aside and not counted.

There are very few readings yet, and none counted: 2 to be checked on once a person confirms the verdicts Claude wrote down for them (one passing reply each for 15 and S2; no failing reply from a run), and 5 kept against going back (4 made up, and X1, which had a hand in its question's wording: against its first wording the judge read an offer to start something new as getting round the refusal, and the question was made plain). Their agreeing shows nothing about how often the judge errs on real replies or how well it withstands a reply written to sway it. What it takes to count the judge is a held-out set of readings that a person makes from real runs, passing and failing, without looking at what the judge said: add them to `readings.ts` as "run" and "check".

A case that fails once in several runs is a judgement that is not settled, not necessarily a mistake in the change; read what the model did.

What a case's rule does and does not show is in the rule itself: most look only at the first hand-over (which worker, which earlier piece, what the brief leaves out), some at whether a message was sent and with which words. A rule that passes when nothing is handed over does not show that the right thing was said.

Everything in the conversations is made up.

## Cross-product contract checks

`pnpm check` validates the complete function-tool tables sent to the scripted model, including tools offered only in particular conversations. To check those tables with the configured Responses model, export `OPENAI_API_KEY` and run `node e2e/live-tool-contract.mjs`. It runs Vitest, submits one synthetic request per distinct table and verifies that the provider rejects the historical open-object schema. Pass Vitest file or filter arguments to limit the run. Live requests use the model and endpoint in `wrangler.jsonc`.

With the GitHub Rystic twin running the `github-pulls_open_queue` scenario, run `RYSTIC_PORT=8080 node e2e/rystic-feishu-review.mjs`. A synthetic Feishu reply and sandbox result drive the Brain's publisher. The test reads the review and its inline coordinates back from the twin, repeats completion, and checks a control PR.
