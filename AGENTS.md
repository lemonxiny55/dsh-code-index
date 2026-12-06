# Project Task Execution Rules

Applies to all work here, especially release gates and runtime diagnostics.

## Bounded scope

- State minimal observable pass criteria before a gate; never self-expand scope.
- Prefer minimal fixtures.
- Manual DSH Web, Host API, and CLI checks are valid; prefer a short direct check over extra automation.

## Failure classification

- Check events first: zero `tool/call` events means this plugin did not run (not a plugin defect).
- Classify as plugin, DSH host, or third-party extension. Fix plugin bugs; record external notes and continue when possible.
- Do not debug or edit host or third-party code unless asked, or still blocking after isolation.

## Isolate once, then stop

- Set a stop condition first, then run one minimal isolation check (`dsh-code-index` + core DSH only). If tools run, mark external and stop.
- Ask the user before expanding into profile internals, other plugins, or host debugging.

## Proportional reporting

- Report minimal pass/fail evidence, separate host/third-party notes from plugin blockers, and state exact methods (never call manual checks automated).

