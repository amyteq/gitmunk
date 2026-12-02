---
name: dev-cloud-bills
description: Check monthly Google Cloud, AWS and Azure bills using local provider CLIs. Print the last three completed months or update a specified GitHub Discussion bill ledger.
argument-hint: "[dest=<GitHub Discussion URL>]"
disable-model-invocation: true
---

# Monthly cloud bills

Run `python3 "${CLAUDE_SKILL_DIR}/scripts/bills.py"` with the caller’s optional destination as a single quoted argument. Omit the argument for console output. A destination authorizes publishing billing amounts to that discussion’s audience.

Use the active AWS profile and Azure subscription unless the operator configured different scopes. Google Cloud needs a standard BigQuery billing export or a monthly CSV. For setup, scheduling and source definitions, see `${CLAUDE_SKILL_DIR}/README.md`. Report any missing provider and the covered months. Put the shared billing basis for each cloud above the table. Use `A$` for AUD and `$` for USD. Keep estimates, alternative sources and month-specific tax details with their figures.
