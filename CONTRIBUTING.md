# Contributing

Keep `dsh-code-index` dependency-light. Build, test, and smoke commands live in `package.json` and `.github/workflows/ci.yml`.

## Local DSH Web check

```sh
pnpm install && pnpm build
npx @deepseek-ai/dsh plugin --profile web add ./dsh-code-index
npx @deepseek-ai/dsh web
```

Restart DSH Web after rebuilding.

## Conventions

- Keep tool `output.render` thin.
- Ship every behavior change with a regression test.

## Release gate

- Record runtime/smoke evidence separately from real Agent/Web evidence, and follow `AGENTS.md` stop conditions.
- Obtain explicit operator authorization before publishing to npm, tagging, creating a GitHub Release, or pushing `main`. RC readiness alone authorizes none of these actions.

