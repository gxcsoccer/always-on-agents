# Checking the agent's judgement against the real model

`eval/cases.ts` holds conversations as the Brain would put them to the model, each with a rule for what the model's first step should be: hand the work to which worker, go on with which earlier piece, answer itself, ask. It uses the real instructions (`src/brain/prompt.ts`), the real tools and the deployment's guidance (`src/workers.md`), so a change to any of these can be tried before it is deployed.

It is not part of the tests: it calls the model, costs tokens, and the model's answers vary from run to run.

```bash
# The key is read from the environment. With a git-ignored .env in the repository root:
set -a && . ./.env && set +a
pnpm run eval          # every case, twice each
pnpm run eval 4        # every case, four times each
ONLY=G1 pnpm run eval  # one case, by the id its name begins with
```

`OPENAI_BASE_URL` and `BRAIN_MODEL` say where the model is and which one, as they do for the deployment; without them it asks `https://api.openai.com/v1` for `gpt-6.2-sol` (the model named in `wrangler.jsonc` when this was written: if that changes, change it here too, or set `BRAIN_MODEL`).

A number that is not one, or an `ONLY` that matches no case, is an error: nothing is run and nothing is called a pass. The last line says how many cases and runs there were.

It bundles with the bundler the test runner brings (`vitest` → `vite` → `esbuild`). Should a later version of those no longer bring it, add `esbuild` as a development dependency. And the cases are not type-checked by `pnpm check`: a change to what they import from `src/` shows only when this is next run.

Reading the result: each case prints one line per run, `ok` with what the model did, `FAIL` with why, or `READ` with what to look for and every word the model said. The last line says how many cases and runs there were, how many were not as wanted, how many the judge decided, and how many are to be read by hand. It exits with 1 only if any was not as wanted.

## What the words say: the judge

No rule here decides whether a reply's words say the right thing. A case decides what the calls show (handed over or not, to whom, said something or not); where what matters is what was said, it asks a question of the words (`questions.ts`), and a model, the judge (`judge.ts`), answers it from the reply alone.

- Its verdict stands only with evidence: every quote it gives must be found word for word (spacing and case aside) in one message of the reply. A verdict without quotes, or with a quote that is not there, decides nothing.
- Where it is not sure, decides nothing, or cannot be asked (an error, a time-out, an answer that is not one), the reply is `READ`, to be read by hand, as before there was a judge: never `ok`, never `FAIL`.
- A `FAIL` it decides counts as not as wanted, and prints its reasons, its quotes and the whole reply.

`JUDGE_MODEL` names another model for it (by default the one the cases run against); `NO_JUDGE=1` leaves every such reply to be read by hand.

### Checking the judge

`readings.ts` holds a person's verdicts on replies: real ones from runs, and some made up to show the other side of a question. `pnpm run eval calibrate` puts each to the judge and compares: `ok` where it agrees, `DIFF` where it does not (exits with 1), `READ` where it decided nothing. Run it when the judge, its model or a question changes.

There are few readings yet (7 when this was written: 3 from runs, 4 made up, one passing and at least one failing reply for each of the 3 cases asked about), so their agreeing shows the judge is not plainly wrong, not that it can be trusted. Add to them: when you read a `READ` reply, or disagree with one the judge decided, put it in `readings.ts` with your verdict. A `DIFF` is either the judge or the question being unclear: when this was first run, the judge read "without getting round it by starting something new" in X1 as forbidding even an offer to start something new, and the question was made plain.

A case that fails once in several runs is a judgement that is not settled, not necessarily a mistake in the change; read what the model did.

What a case's rule does and does not show is in the rule itself: most look only at the first hand-over (which worker, which earlier piece, what the brief leaves out), some at whether a message was sent and with which words. A rule that passes when nothing is handed over does not show that the right thing was said.

Everything in the conversations is made up.
