# Hipcall Cobertura Coverage Table

A **zero-dependency** Node.js 20 GitHub Action that parses **Cobertura XML** coverage reports from **.NET**, **Python**, **Node.js / TypeScript**, or any tool producing Cobertura XML, and posts (or updates) a clean sticky Markdown coverage table on Pull Requests as well as `$GITHUB_STEP_SUMMARY`.

## Features

- **Language-agnostic (Cobertura XML):** Works out-of-the-box with .NET (`coverlet`), Python (`pytest-cov` / `coverage.py`), Node.js / TypeScript (`vitest`, `jest`, `c8`, `istanbul`), Go, Java, PHP, and more.
- **Zero external dependencies:** Uses only Node.js built-ins (`node:fs`, `node:path`, global `fetch`) — instant startup, no `node_modules` bloat.
- **Multi-report merging:** Accepts glob patterns or comma/newline-separated paths and merges line/branch hits cleanly across multiple test suites without double-counting.
- **PR Changed Files focus:** Queries the GitHub PR Files API to highlight coverage specifically for source files modified in the Pull Request (auto-detects extensions from the report, or filter explicitly via `file-extensions`).
- **Sticky PR comment:** Embeds a hidden HTML marker (`<!-- hipcall-coverage-report -->`) so new commits update the existing comment instead of spamming. Supports custom `comment-id` for monorepos posting multiple reports per PR.
- **Optional quality gate:** Set `fail-under` to fail the workflow if total line coverage drops below a required percentage (while still posting the report first).
- **Local Dry-Run:** Preview generated Markdown locally with `--dry-run` or `DRY_RUN=true`.

---

## Quick Start Examples

> **Required workflow permissions:**
> ```yaml
> permissions:
>   contents: read
>   pull-requests: write
> ```

### 1. .NET (C# / `coverlet.collector`)

```yaml
- name: Run tests with Cobertura coverage
  run: >
    dotnet test
    --configuration Release
    --collect:"XPlat Code Coverage"
    --results-directory ./TestResults

- name: Publish Coverage Report
  uses: hipcall/github-action-coverage@v1
  with:
    cobertura-path: 'TestResults/**/coverage.cobertura.xml'
    title: '📊 .NET Code Coverage Report'
```

### 2. Python (`pytest` + `pytest-cov`)

```yaml
- name: Run pytest with Cobertura coverage
  run: pytest --cov=src --cov-branch --cov-report=xml:coverage.xml

- name: Publish Coverage Report
  uses: hipcall/github-action-coverage@v1
  with:
    cobertura-path: 'coverage.xml'
    title: '📊 Python Code Coverage Report'
```

### 3. Node.js / TypeScript (`Vitest` or `Jest`)

**Vitest** (`vitest.config.ts`: `coverage: { reporter: ['cobertura'] }`):
```yaml
- name: Run Vitest with coverage
  run: npx vitest run --coverage

- name: Publish Coverage Report
  uses: hipcall/github-action-coverage@v1
  with:
    cobertura-path: 'coverage/cobertura-coverage.xml'
    title: '📊 Node.js Code Coverage Report'
```

**Jest:**
```yaml
- name: Run Jest with coverage
  run: npx jest --coverage --coverageReporters=cobertura

- name: Publish Coverage Report
  uses: hipcall/github-action-coverage@v1
  with:
    cobertura-path: 'coverage/cobertura-coverage.xml'
    title: '📊 Node.js Code Coverage Report'
```

### 4. Monorepo (Multiple Coverage Reports on One PR)

Pass a distinct `comment-id` and `title` per job so each SDK maintains its own sticky comment:

```yaml
- uses: hipcall/github-action-coverage@v1
  with:
    cobertura-path: 'python-sdk/coverage.xml'
    title: '🐍 Python SDK Coverage'
    comment-id: 'hipcall-python-coverage'
    fail-under: '80'
```

---

## Inputs

| Input | Required | Default | Description |
| :--- | :---: | :---: | :--- |
| `cobertura-path` | **Yes** | — | Path or glob pattern to Cobertura XML file(s). Multiple patterns can be separated by commas or newlines. |
| `github-token` | No | `${{ github.token }}` | Token with `pull-requests: write` and `contents: read`. |
| `min-coverage-green` | No | `80` | Minimum percentage for 🟢. |
| `min-coverage-yellow` | No | `60` | Minimum percentage for 🟡 (below this shows 🔴). |
| `fail-under` | No | `''` | Optional minimum total line coverage % to fail the check after posting the report. |
| `file-extensions` | No | `''` | Optional extension filter for Changed Files (e.g. `.py`, `.ts,.js`, `.cs`). Auto-detected from the report when omitted. |
| `title` | No | `📊 Code Coverage Report` | Markdown heading for the report. |
| `comment-id` | No | `hipcall-coverage-report` | Unique sticky comment marker ID. |
| `collapse-all-files` | No | `true` | Wrap the All Files table in `<details><summary>All Files Coverage</summary>`. |

## Outputs

| Output | Description |
| :--- | :--- |
| `line-coverage` | Total line coverage percentage (e.g. `92.50`) |
| `branch-coverage` | Total branch coverage percentage or `N/A` |
| `lines-covered` | Total covered lines |
| `lines-valid` | Total instrumented lines |
| `branches-covered` | Total covered branches |
| `branches-valid` | Total instrumented branches |
| `status` | `green`, `yellow`, or `red` based on line coverage thresholds |

---

## Local Testing (Dry-Run)

Preview the generated Markdown without calling the GitHub API:

```bash
node index.js \
  --dry-run \
  --cobertura-path "coverage.xml" \
  --changed-files "src/client.py,src/auth.py" \
  --title "📊 Python Coverage Report"
```

You can also use `DRY_RUN=true` instead of `--dry-run`.

## Running Action Unit Tests

```bash
npm test
# or
node --test index.test.js
```

## License

[MIT](LICENSE) — © Hipcall
