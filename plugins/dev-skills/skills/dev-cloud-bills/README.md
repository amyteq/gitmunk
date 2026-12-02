# Monthly cloud bill ledger

Run `/dev-cloud-bills` for the last three completed calendar months. Supply `dest=https://github.com/example-org/example-repo/discussions/1` to also update that discussion body. Each row keeps the providers’ reported currencies.

## Billing sources

| Provider | Set up once | What the amount means |
|---|---|---|
| Google Cloud | Authenticate `bq` with a principal that can query the export and run jobs. Set `CLOUD_BILLS_GCP_ACCOUNT` to discover a standard billing export across linked projects using `gcloud billing projects list` and `bq ls`, or set `CLOUD_BILLS_GCP_TABLE` to the full `project.dataset.gcp_billing_export_v1_…` table name. Alternatively set `CLOUD_BILLS_GCP_CSV` to the absolute path of a reconciled monthly CSV. | The standard export groups by invoice month and sums exported costs plus all credits. Tax and adjustments are included when present in the export. An export started partway through a period may have partial coverage. |
| AWS | Authenticate `aws` for the desired billing account with `ce:GetCostAndUsage`. Use `AWS_PROFILE` to select a profile. `CLOUD_BILLS_AWS_REGION` defaults to `us-east-1`. | Monthly unblended Cost Explorer cost, including posted tax, refunds and credits. AWS marks provisional months estimated. The management account can include multiple linked accounts. |
| Azure | Run `az login` with cost query access. The default is the current subscription. To aggregate specific subscriptions, set `CLOUD_BILLS_AZURE_SCOPES` to space-separated `/subscriptions/<id>` scopes. | Actual pre-tax costs before sponsorship offsets, grouped by currency. A monthly total requires a row from every subscription. An empty page leaves the whole query period unverified. In either case, missing totals keep their existing ledger values. |

The BigQuery per-query cap defaults to one billion bytes. Set `CLOUD_BILLS_BQ_MAX_BYTES` to change it. The tool uses the existing export. Provider queries can incur normal usage charges. Consult the [Google export schema](https://cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage), [AWS Cost Explorer API](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetCostAndUsage.html) and [Azure Cost Management query API](https://learn.microsoft.com/en-us/rest/api/cost-management/query/usage).

The optional local CSV uses one row per month with the header `month,amount,currency,basis`. Use `YYYY-MM`, a decimal amount, an ISO currency and one of `invoice`, `usage report` or `estimate`. Keep source invoices, private scope IDs and destinations outside the plugin.

Shared provider definitions appear above the table. Amounts use `A$` for AUD, `$` for USD and ISO codes for other currencies. Estimates and source-specific tax details stay with the relevant month. Existing ledgers adopt the same display across their history on the next successful update.

## Update a discussion

Authenticate `gh` with permission to edit the target discussion. The first run appends a marked table. Later runs update the last three closed months inside that table and preserve earlier rows, notes and surrounding prose. Provider cells marked `<!-- dev-cloud-bills:auto -->` are refreshed. To keep a reconciled invoice against later estimates, enter its value and remove that cell’s marker. A missing source row preserves the existing value. An unavailable figure is shown as an em dash. Provider errors go to stderr. If all sources fail, the command exits unsuccessfully before publication.

## Install the monthly user timer

On Linux with systemd, run the following from this skill directory using Python 3.10+ and the authenticated CLIs. Copy the helper so the timer survives plugin cache or checkout changes.

```sh
install -Dm755 scripts/bills.py ~/.local/bin/dev-cloud-bills
install -Dm644 -t ~/.config/systemd/user scripts/dev-cloud-bills.service scripts/dev-cloud-bills.timer
install -d -m 700 ~/.config
(umask 077; touch ~/.config/dev-cloud-bills.env)
```

Edit `~/.config/dev-cloud-bills.env`. Set `CLOUD_BILLS_DEST=https://github.com/example-org/example-repo/discussions/1`, the required provider settings above and, when necessary, an absolute `PATH` that includes the installed CLI directories. The user service does not load shell startup files. Use credential profiles or the provider credential stores. systemd environment files take literal values and do not expand shell variables.

```sh
systemctl --user daemon-reload
systemctl --user start dev-cloud-bills.service
journalctl --user -u dev-cloud-bills.service -n 20 --no-pager
systemctl --user enable --now dev-cloud-bills.timer
systemctl --user list-timers dev-cloud-bills.timer
```

The timer runs at 09:00 local time on the third of each month. With `Persistent=true`, a missed run catches up when the user manager starts. For operation while logged out, check the account’s linger setting and site policy. Reauthenticate expired cloud or GitHub sessions when the journal reports missing totals.

To uninstall, run `systemctl --user disable --now dev-cloud-bills.timer`, remove the two unit files from `~/.config/systemd/user` and the helper from `~/.local/bin`, then run `systemctl --user daemon-reload`. The ledger and local billing configuration remain available.
