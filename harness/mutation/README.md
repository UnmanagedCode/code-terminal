# Mutation harness

Driven by the shared code-mutant runner; this directory holds only `config.json`.

## Invocation

Run from the project root:

```bash
node "$CC_PROJECTS_ROOT/.plugins/code-mutant/mutate.mjs" <command>
```

A shell that cc did not spawn must first `export CC_PROJECTS_ROOT=<absolute projects root>`.
Commands and flags: `node "$CC_PROJECTS_ROOT/.plugins/code-mutant/mutate.mjs" --help`.
Mutant catalog format: `mutants.schema.md` in the code-mutant plugin. The catalog (`.mutation/mutants.json`) is not committed.

## Config

- `isolation`: `in-place`; `baseBranch`: `main`.
- Routes, each scoped to its runner's test discovery:

| Route | Runner | Tests |
|---|---|---|
| `backend` | `node-test` | `tests/**/*.test.mjs` |
| `frontend` | `vitest` | `frontend/src/**/*.test.ts`, `frontend/src/**/*.test.tsx` |

- `client/cct.py` is mutated through the `backend` route: its tests run the file in place.
- The runner cannot tell a Python syntax error from a kill, as both fail every test. Check each mutant of that file with `python3 -m py_compile client/cct.py`, and give it an `expectPass` test.
- The baseline needs a clean, committed tree (`.mutation/` is git-ignored).
