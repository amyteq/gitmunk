---
name: dev-cloud-bills
description: Check monthly Google Cloud, AWS and Azure bills using local provider CLIs. Print the last three completed months or update a specified GitHub Discussion bill ledger.
argument-hint: "[dest=<GitHub Discussion URL>]"
disable-model-invocation: true
---

# Monthly cloud bills

Resolve the [billing helper](scripts/bills.py) relative to the directory containing this loaded `SKILL.md`. Set `BILLS` to its absolute path and run it from the caller’s working directory. For console output, run `python3 "$BILLS"`. If the caller supplied a destination, set `DEST` to that argument and run `python3 "$BILLS" "$DEST"`. A destination authorizes publishing billing amounts to that discussion’s audience.

Use the active AWS profile and Azure subscription unless the operator configured different scopes. Google Cloud needs a standard BigQuery billing export or a monthly CSV. For setup, scheduling and source definitions, see the [billing README](README.md). Report any missing provider and the covered months. Put the shared billing basis for each cloud above the table. Use `A$` for AUD and `$` for USD. Keep estimates, alternative sources and month-specific tax details with their figures.
