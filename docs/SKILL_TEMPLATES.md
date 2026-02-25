# Skill Templates for HealthClaw

This document summarizes installed skills and provides copy-paste prompt templates.

## Installed Skill Capabilities

| Skill | Core capability | Best use case | Key output |
|---|---|---|---|
| `gh-fix-ci` | Diagnose GitHub PR check failures via `gh` and logs | Failing Actions checks on a PR | Failure summary + fix plan + patch after approval |
| `gh-address-comments` | Collect and address PR review comments systematically | Reviewer comment backlog on open PR | Numbered comment list + selected fixes |
| `security-threat-model` | Repo-grounded threat modeling | Pre-release security architecture review | `<repo>-threat-model.md` |
| `security-best-practices` | Language/framework security best-practice review | Secure-by-default audit and remediation | Security findings report + suggested fixes |
| `playwright` | Real browser automation from terminal | UI flow checks, screenshots, scraping, reproducible browser actions | Browser interaction artifacts and debug traces |
| `doc` | Read/create/edit `.docx` with layout fidelity checks | Client-ready Word docs and reports | `.docx` output with rendering checks |
| `pdf` | Read/create/review PDFs with rendering validation | Final distribution docs, reports, polished outputs | `.pdf` output validated via page rendering |

## Prompt Templates (Copy/Paste)

### 1) Fix failing PR checks (`gh-fix-ci`)

```text
Use gh-fix-ci.
Target repo: .
Target PR: <PR_NUMBER_OR_URL>
Please:
1) inspect all failing GitHub Actions checks,
2) summarize root causes with log snippets,
3) propose a minimal fix plan,
4) ask for my approval before code edits.
```

### 2) Address review comments (`gh-address-comments`)

```text
Use gh-address-comments.
Find the open PR for current branch and fetch all review comments.
Please:
1) number each comment thread,
2) summarize required action per item,
3) ask me which item numbers to fix first.
```

### 3) Generate threat model (`security-threat-model`)

```text
Use security-threat-model on this repository.
Scope: <PATH_OR_ENTIRE_REPO>
Please:
1) map trust boundaries, assets, entry points, abuse paths,
2) rank threats by likelihood/impact,
3) write final report to healthclaw-threat-model.md,
4) list top 5 mitigations with exact code touch points.
```

### 4) Security best-practice review (`security-best-practices`)

```text
Use security-best-practices.
Do a full secure-by-default review for this codebase.
Please:
1) identify framework/language-specific risks,
2) create a prioritized report with severity sections,
3) include file+line references,
4) propose fix order from highest impact to lowest risk.
```

### 5) Browser flow smoke test (`playwright`)

```text
Use playwright.
Goal: validate this web flow end-to-end: <URL_AND_FLOW_STEPS>.
Please:
1) run the flow in headed mode,
2) capture screenshots at critical steps,
3) report any UI breakages with exact step and evidence.
Save artifacts under output/playwright/.
```

### 6) Produce DOCX report (`doc`)

```text
Use doc.
Create a polished DOCX report titled "<TITLE>" from this content: <SOURCE_NOTES>.
Requirements:
1) clean heading hierarchy and table formatting,
2) render-check layout before finalizing,
3) output final file under output/doc/<FILE>.docx.
```

### 7) Produce PDF deliverable (`pdf`)

```text
Use pdf.
Create a polished PDF deliverable titled "<TITLE>" from this content: <SOURCE_NOTES>.
Requirements:
1) consistent typography and spacing,
2) render all pages and verify no visual defects,
3) output final file under output/pdf/<FILE>.pdf.
```

## High-Value Combined Workflow Template

Use this when preparing a production release:

```text
Run a release hardening sequence with these skills in order:
1) security-threat-model
2) security-best-practices
3) gh-fix-ci
4) gh-address-comments

Output:
- threat model file,
- prioritized security findings,
- CI failure fixes (after approval),
- resolved review comments list.
Keep changes minimal and test-backed.
```

## Notes

- Restart Codex after new skill installation.
- `gh-*` skills require authenticated `gh` CLI.
- `doc` and `pdf` quality depends on local rendering tools (Poppler/LibreOffice).
