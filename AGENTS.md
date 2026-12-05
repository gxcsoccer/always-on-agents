# Working on always-on-agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) for coding conventions, test expectations, and the project's review criteria.

| What you changed | How to check it |
| --- | --- |
| A behaviour with a known regression | Run `pnpm exec vitest run test/<file>.test.ts -t '<case>'` on the commit under review. A failed CI run lists reproduction commands in the job summary. Keep the listed `CONNECTOR_DECLARATIONS` value when reproducing a flag-on failure. |
| Production code or tests | Run `pnpm check` for type checking and the full suite in the Workers runtime. Check the exit code, including unhandled errors. |
| Design tokens | Run `node design/build-tokens.mjs --check` to verify the generated assets. |
| A prompt, model decision, or connector interaction | See [model evaluation](eval/README.md) and [local end-to-end scenarios](docs/local-runtime-e2e.zh-CN.md) to choose a matching case. State which external services were real or simulated. |

For repeated local runs, `pnpm tasks ci-test` can replay a previous successful test result. Use `pnpm --silent tasks --dry-run --json ci-test` to see what changed. For independent verification of a fix, run the reproduction command and `pnpm check` directly.

When reporting a review, include the commit, commands, and exit status. Identify any cached results separately from the tests executed on that commit.
