#!/usr/bin/env python3
"""Collect the last three complete months and optionally update one discussion body."""
import argparse
import csv
import datetime as dt
from decimal import Decimal
import json
import os
from pathlib import Path
import re
import subprocess
import sys

START = "<!-- dev-cloud-bills:begin -->"
END = "<!-- dev-cloud-bills:end -->"
AUTO = "<!-- dev-cloud-bills:auto -->"
HEADER = "| Month | Google Cloud | AWS | Azure | Notes |"
DIVIDER = "|---|---:|---:|---:|---|"
DESCRIPTION = """- **Google Cloud** uses invoice-month export totals after credits. Export coverage can be partial. Other sources and tax details appear in the relevant month.
- **AWS** shows Cost Explorer unblended cost, including posted taxes, refunds and credits. Provisional months are marked estimated.
- **Azure (pre-tax)** shows actual cost before sponsorship offsets.

Amounts are in their original currencies. `A$` means AUD, `$` means USD, and a dash (—) means no verified amount."""
CURRENCY = re.compile(r"\b(AUD|USD) ([+-]?)(?=\d)")
MONTH = re.compile(r"[0-9]{4}-(?:0[1-9]|1[0-2])")

class BillingError(ValueError):
    """Operator-facing reason. Keep private inputs and external error text out."""

def months(today):
    cursor = today.replace(day=1)
    result = []
    for _ in range(3):
        cursor = (cursor - dt.timedelta(days=1)).replace(day=1)
        result.append(cursor.strftime("%Y-%m"))
    return result

def auto(text):
    return f"{text} {AUTO}"

def money(amount, unit):
    if not isinstance(unit, str) or not re.fullmatch(r"[A-Z]{3}", unit):
        raise BillingError("unexpected currency")
    number = Decimal(str(amount))
    if not number.is_finite():
        raise BillingError("invalid amount")
    return f"{unit} {number:,.2f}"

def format_row(cells):
    def currency(match):
        symbol = "A$" if match[1] == "AUD" else "$"
        return match[2] + symbol

    google, aws, azure, notes = [CURRENCY.sub(currency, cell) for cell in cells]

    def label(cell, old, new=""):
        value = cell.removesuffix(" " + AUTO)
        if value.endswith(old):
            value = value.removesuffix(old) + new
            return auto(value) if cell.endswith(" " + AUTO) else value
        return cell

    return [label(google, " (invoice-month export)"),
            label(label(aws, " (CE reported)"), " (CE estimated)", " (estimated)"),
            label(azure, " (pre-tax)"), notes]

def render(rows):
    lines = [START, DESCRIPTION, "", HEADER, DIVIDER]
    for month in sorted(rows, reverse=True):
        lines.append("| " + " | ".join([month, *format_row(rows[month])]) + " |")
    return "\n".join([*lines, END])

def merge(body, incoming):
    newline = "\r\n" if "\r\n" in body else "\n"
    prefix, found, rest = body.partition(START)
    if body.count(START) != body.count(END) or body.count(START) > 1:
        raise BillingError("ambiguous bill ledger markers")
    rows = {}
    if found:
        block, end, suffix = rest.partition(END)
        table = block.replace("\r\n", "\n").strip().removeprefix(DESCRIPTION + "\n\n")
        lines = table.splitlines()
        if not end or lines[:2] != [HEADER, DIVIDER]:
            raise BillingError("unrecognized bill ledger format")
        for line in lines[2:]:
            cols = [cell.strip() for cell in re.split(r"(?<!\\)\|", line)]
            if len(cols) != 7 or cols[0] or cols[-1] or not MONTH.fullmatch(cols[1]) or cols[1] in rows:
                raise BillingError("invalid or duplicate monthly bill row")
            rows[cols[1]] = cols[2:-1]
    else:
        prefix = body + newline * 2 + "## Monthly cloud bills" + newline * 2
        suffix = newline
    for month, values in incoming.items():
        row = rows.setdefault(month, ["—", "—", "—", ""])
        for i, value in enumerate(values):
            if value is not None and (row[i] == "—" or row[i].endswith(AUTO)):
                row[i] = auto(value)
    return prefix + render(rows).replace("\n", newline) + suffix

def run_json(cmd, payload=None):
    try:
        result = subprocess.run(cmd, input=payload, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise BillingError(f"{cmd[0]} unavailable or timed out") from exc
    if result.returncode:
        # Cloud CLI error output may contain account information or a GitHub body.
        raise BillingError(f"{cmd[0]} exited {result.returncode}; check authentication, permissions and scope")
    return json.loads(result.stdout, parse_float=Decimal) if result.stdout.strip() else {}

def aws_cost(start, end):
    data = run_json(["aws", "ce", "get-cost-and-usage", "--region", os.getenv("CLOUD_BILLS_AWS_REGION","us-east-1"),
                     "--time-period", f"Start={start},End={end}", "--granularity", "MONTHLY",
                     "--metrics", "UnblendedCost", "--output", "json", "--no-cli-pager"])
    rows = {}
    for entry in data["ResultsByTime"]:
        total = entry["Total"]["UnblendedCost"]
        label = "estimated" if entry["Estimated"] else "reported"
        rows[entry["TimePeriod"]["Start"][:7]] = f"{money(total['Amount'], total['Unit'])} (CE {label})"
    return rows

def azure_cost(start, end):
    scopes = os.environ.get("CLOUD_BILLS_AZURE_SCOPES", "").split()
    if not scopes:
        account = run_json(["az", "account", "show", "-o", "json"])
        scopes = ["/subscriptions/" + account["id"]]
    # Multiple configured subscriptions must be disjoint to avoid counting a charge twice.
    if len(set(s.lower() for s in scopes)) != len(scopes) or not all(
            re.fullmatch(r"/subscriptions/[0-9a-fA-F-]{36}", s) for s in scopes):
        raise BillingError("expected distinct Azure subscription scopes")
    last = dt.date.fromisoformat(end) - dt.timedelta(days=1)
    query = {"type":"ActualCost", "timeframe":"Custom", "timePeriod":{"from":start+"T00:00:00Z","to":f"{last}T23:59:59Z"},
             "dataset":{"granularity":"Monthly","aggregation":{"amount":{"name":"PreTaxCost","function":"Sum"}}}}
    totals = {}
    reporting_scopes = {}
    for scope in scopes:
        url = f"https://management.azure.com{scope}/providers/Microsoft.CostManagement/query?api-version=2025-03-01"
        seen = set()
        while url:
            if not url.startswith("https://management.azure.com/") or url in seen:
                raise BillingError("unexpected Azure pagination")
            seen.add(url)
            data = run_json(["az","rest","--method","post","--url",url,"--body",json.dumps(query),"--output","json"])
            page = data.get("properties", {})
            if not page.get("rows"):
                return {}
            cols = [c["name"] for c in page["columns"]]
            for raw in page["rows"]:
                row = dict(zip(cols, raw, strict=True))
                month = row["BillingMonth"][:7]
                reporting_scopes.setdefault(month, set()).add(scope)
                by_currency = totals.setdefault(month, {})
                currency = row["Currency"]
                by_currency[currency] = by_currency.get(currency, Decimal(0)) + Decimal(str(row["PreTaxCost"]))
            url = page.get("nextLink")
    return {m: " + ".join(money(v,c) for c,v in sorted(values.items()))+" (pre-tax)"
            for m,values in totals.items() if len(reporting_scopes[m]) == len(scopes)}

def discover_export(account):
    if not re.fullmatch(r"[0-9A-Fa-f]{6}(?:-[0-9A-Fa-f]{6}){2}", account):
        raise BillingError("invalid Google Cloud billing account ID")
    projects = run_json(["gcloud","billing","projects","list","--billing-account="+account,"--format=json"])
    matches = []
    incomplete = False
    expected = "gcp_billing_export_v1_" + account.upper().replace("-", "_")
    for project in projects:
        if not project.get("billingEnabled"): continue
        pr = project["projectId"]
        try:
            datasets = run_json(["bq","--format=json","ls","--max_results=1000","--project_id="+pr])
            for dataset in datasets:
                ds = dataset["datasetReference"]["datasetId"]
                tables = run_json(["bq","--format=json","ls","--max_results=1000",pr+":"+ds])
                if any(t["tableReference"]["tableId"] == expected for t in tables):
                    matches.append(pr+"."+ds+"."+expected)
        except (ValueError, OSError, TypeError, KeyError):
            incomplete = True
    if len(matches) != 1:
        detail = " (some projects or datasets unavailable)" if incomplete else ""
        raise BillingError("expected one visible standard export; found " + str(len(matches)) + detail +
                           "; set CLOUD_BILLS_GCP_TABLE for an export in another project")
    return matches[0]

def gcp_cost(start, end):
    table = os.getenv("CLOUD_BILLS_GCP_TABLE")
    path = os.getenv("CLOUD_BILLS_GCP_CSV")
    if table and path:
        raise BillingError("select either a billing export table or a monthly CSV")
    if path:
        result = {}
        with Path(path).open(encoding="utf-8-sig", newline="") as f:
            for row in csv.DictReader(f):
                month, basis = row["month"], row["basis"]
                if not MONTH.fullmatch(month) or basis not in ("invoice", "usage report", "estimate") or month in result:
                    raise BillingError("invalid or duplicate GCP CSV month or basis")
                result[month] = f"{money(row['amount'],row['currency'])} ({basis})"
        return result
    if not table and os.getenv("CLOUD_BILLS_GCP_ACCOUNT"):
        table = discover_export(os.environ["CLOUD_BILLS_GCP_ACCOUNT"])
    if not table:
        raise BillingError("set CLOUD_BILLS_GCP_ACCOUNT, CLOUD_BILLS_GCP_TABLE or CLOUD_BILLS_GCP_CSV")
    if not re.fullmatch(r"[a-z][a-z0-9-]*\.[A-Za-z0-9_]+\.gcp_billing_export_v1_[A-Za-z0-9_]+", table):
        raise BillingError("expected a fully qualified standard billing export table")
    # Aggregate each line's credits before summing to preserve lines with multiple credits.
    sql = f"""SELECT invoice.month AS month, currency,
      SUM(CAST(cost AS NUMERIC) + IFNULL((SELECT SUM(CAST(c.amount AS NUMERIC)) FROM UNNEST(credits) c), 0)) AS net
      FROM `{table}` WHERE invoice.month >= @start AND invoice.month < @end GROUP BY month, currency"""
    data = run_json(["bq","--format=json","query","--use_legacy_sql=false",
                     "--maximum_bytes_billed="+os.getenv("CLOUD_BILLS_BQ_MAX_BYTES","1000000000"),
                     "--parameter=start:STRING:"+start[:7].replace("-",""),"--parameter=end:STRING:"+end[:7].replace("-",""),sql])
    results = {}
    for row in data:
        month = row["month"][:4]+"-"+row["month"][4:]
        results.setdefault(month, []).append(money(row["net"],row["currency"]))
    return {m:" + ".join(sorted(v))+" (invoice-month export)" for m,v in results.items()}

def destination(value):
    match = re.fullmatch(r"https://github\.com/([\w.-]+)/([\w.-]+)/discussions/([1-9]\d*)/?(?:#discussion-\d+)?", value)
    if not match: raise BillingError("dest must be a GitHub discussion body URL")
    return match[1], match[2], int(match[3])

def graphql(query, variables):
    result = run_json(["gh","api","--hostname","github.com","graphql","--input","-"], json.dumps({"query":query,"variables":variables}))
    if result.get("errors"): raise BillingError("GitHub rejected the ledger operation")
    return result["data"]

def publish(target, data):
    owner, repo, number = target
    def read():
        query = "query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){discussion(number:$n){id body}}}"
        return graphql(query, {"o":owner,"r":repo,"n":number})["repository"]["discussion"]
    initial = read()
    if not initial: raise BillingError("discussion unavailable")
    updated = merge(initial["body"],data)
    if updated == initial["body"]: return
    if read() != initial:
        raise BillingError("Discussion changed before the update. Nothing was written. Rerun to use the latest body.")
    graphql("mutation($id:ID!,$body:String!){updateDiscussion(input:{discussionId:$id,body:$body}){discussion{id}}}",
            {"id":initial["id"],"body":updated})
    if read()["body"].replace("\r\n","\n") != updated.replace("\r\n","\n"):
        raise BillingError("Discussion readback differs after the update. Inspect the discussion before retrying.")

class BillArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        super().error("expected a single optional GitHub Discussion URL")

def main():
    parser = BillArgumentParser(prog="dev-cloud-bills", description=__doc__)
    parser.add_argument("dest", nargs="?", help="GitHub Discussion URL, optionally prefixed with dest=")
    args = parser.parse_args()
    target = destination(args.dest.removeprefix("dest=")) if args.dest is not None else None
    today = dt.date.today()
    recent = months(today)
    collected = {month:[None,None,None] for month in recent}
    for column, (name, fetch) in enumerate([("Google Cloud",gcp_cost),("AWS",aws_cost),("Azure",azure_cost)]):
        try:
            values = fetch(recent[-1]+"-01", today.replace(day=1).isoformat())
            for month in recent:
                collected[month][column] = values.get(month)
            if any(month not in values for month in recent):
                print(f"{name}: incomplete coverage for one or more months", file=sys.stderr)
        except BillingError as exc:
            print(f"{name}: {exc}", file=sys.stderr)
        except (OSError, ValueError, KeyError, TypeError, ArithmeticError, csv.Error):
            print(f"{name}: billing data unavailable. Check source configuration and access.", file=sys.stderr)
    print(render({m:[*[v or "—" for v in vals],""] for m,vals in collected.items()}).split("\n",1)[1].rsplit("\n",1)[0])
    if not any(any(row) for row in collected.values()):
        raise BillingError("all provider amounts unavailable")
    if target: publish(target,collected)

if __name__ == "__main__":
    try: main()
    except BillingError as exc: sys.exit(str(exc))
    except Exception: sys.exit("Cloud bill run failed. Check the sources and discussion body before retrying.")
