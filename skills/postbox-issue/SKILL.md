---
name: postbox-issue
description: Draft or file a GitHub issue from a chat brief for a Postbox crew. Use for new Postbox tasks, bugs, feature requests, and issue drafts that need intake validation.
---

# File a Postbox issue

1. Resolve the GitHub repository from the current checkout or the user's explicit target. Read the relevant specs, existing behavior, and nearby tests before drafting. Search for an existing issue when the brief refers to work already in flight.
2. Ask one short, grouped set of questions if repo evidence leaves a material ambiguity. Class A covers product behavior, architecture, compatibility, and security boundaries. Class C covers conflicts with an established boundary or a missing external prerequisite. Resolve routine Class B choices such as helper names and internal structure from local conventions.
3. Fill in the [issue template](references/issue-template.md). Write acceptance criteria as observable outcomes. Add real repo-relative paths or spec links under `Relevant Areas` where known.
4. Validate the exact draft via `crew_preflight` or `POST /v1/crew/runs/preflight` using the target checkout and the advertised input schema. If a local `postbox preflight` command is available, use its help to pass the same draft and repo. Fix blocking checks and share any remaining warnings. When none of these interfaces is available, apply the structural checklist in the template and report that you used offline lint.
5. If the user asked to file the issue, use the configured GitHub identity and send the validated body. For a draft request, return the title and body in chat. The `postbox` label makes the issue eligible for admission.

```sh
gh issue create --label postbox --repo "$repo" --title "$title" --body-file "$issue_body_file"
```

Return the issue URL. If GitHub reports an error or an uncertain result, check the target repo for the issue before attempting another creation.
