#!/usr/bin/env python3
"""Azure OpenAI token usage and estimated cost per deployment, from Azure Monitor metrics.

The same counters as a deployment's Monitor tab in the Foundry portal: requests, input, cached input
and output tokens. Needs the Azure CLI signed in (`az login`) with read access to the accounts.
Metrics belong to the Foundry (AIServices / OpenAI) account, so a project selects its parent account.

The cost is an estimate: tokens x the public list price (Azure Retail Prices API, USD) for the
deployment's model, region and SKU. "est" uses short-context prices, "long" the long-context ones.
Cache writes, discounts and taxes are not included; the invoice is in Cost Management.

Examples:
  azure_openai_usage.py                          # every account in the subscription, last 7 days
  azure_openai_usage.py -d 30 -p my-project      # the project's account, 30 days
  azure_openai_usage.py -a my-account -m gpt-6.2-astra --daily
  azure_openai_usage.py --price gpt-6.2-astra=8,0.4,40   # USD per 1M input, cached, output
"""
import argparse
import json
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone

KINDS = {"AIServices", "OpenAI"}
METRICS = ["ModelRequests", "InputTokens", "cacheReadInputTokens", "AzureOpenAIContextTokensCacheMatchRate", "OutputTokens"]
SKU_TIER = {"GlobalStandard": "stdgl", "DataZoneStandard": "stddz"}  # shortcut: other SKUs need --price
PRICES_URL = "https://prices.azure.com/api/retail/prices"


def az(*args):
    run = subprocess.run(["az", *args, "-o", "json"], capture_output=True, text=True)
    if run.returncode:
        sys.exit(f"az {' '.join(args[:3])}: {run.stderr.strip() or 'failed'}")
    return json.loads(run.stdout or "null")


def norm(text):
    return re.sub(r"[^a-z0-9]", "", text.lower())


def classify(meter, model, sku):
    """('short'|'long', 'input'|'cached'|'output') for a retail meter of this model and SKU, else None."""
    key = norm(re.sub(r"^gpt-", "", model, flags=re.I))
    name = norm(meter)
    if not name.startswith(key):
        return None
    hit = re.match(r"(shco|shortco|loco|longco)?(cdinp|inp|opt)(.*)", name[len(key):])
    tier = SKU_TIER.get(sku)
    if not hit or not tier or not hit.group(3).startswith(tier):
        return None
    context = "long" if hit.group(1) in ("loco", "longco") else "short"
    return context, {"cdinp": "cached", "inp": "input", "opt": "output"}[hit.group(2)]


def retail_prices(region, model, sku, cache={}, note=print):
    """USD per 1M tokens: {'short': {...}, 'long': {...}}, or None when prices are unavailable."""
    token = re.sub(r"^gpt-", "", model, flags=re.I).split("-")[0]
    if (region, token) not in cache:
        query = f"serviceName eq 'Foundry Models' and armRegionName eq '{region}' and contains(meterName, '{token}')"
        url, items = f"{PRICES_URL}?{urllib.parse.urlencode({'$filter': query})}", []
        try:
            while url:
                with urllib.request.urlopen(url, timeout=30) as response:
                    page = json.load(response)
                items += page.get("Items", [])
                url = page.get("NextPageLink")
        except (OSError, ValueError) as error:
            note(f"Retail Prices API lookup for {token} in {region} failed: {error}")
            items = []  # Discard incomplete pages and skip this lookup for the rest of this report.
        cache[(region, token)] = items
    found = defaultdict(dict)
    for item in cache[(region, token)]:
        unit = {"1M": 1, "1K": 1000}.get(item.get("unitOfMeasure"))
        kind = classify(item["meterName"], model, sku)
        if kind and unit and item.get("type") == "Consumption":
            found[kind[0]][kind[1]] = item["retailPrice"] * unit
    if not found:
        return None
    if "long" not in found:
        found["long"] = found["short"]
    return found if all(len(found[c]) == 3 for c in ("short", "long")) else None


def cost(usage, price):
    uncached = usage["input"] - usage["cached"]
    return (uncached * price["input"] + usage["cached"] * price["cached"] + usage["output"] * price["output"]) / 1e6


def parse_metrics(result):
    """{(deployment, day): {requests, input, cached, rate, output}} from one `az monitor metrics list`."""
    rows = defaultdict(lambda: defaultdict(float))
    field = {"ModelRequests": "requests", "InputTokens": "input", "cacheReadInputTokens": "cached",
             "AzureOpenAIContextTokensCacheMatchRate": "rate", "OutputTokens": "output"}
    for metric in result.get("value", []):
        name = field[metric["name"]["value"]]
        for series in metric.get("timeseries", []):
            labels = {m["name"]["value"].lower(): m["value"] for m in series.get("metadatavalues", [])}
            deployment = labels.get("modeldeploymentname", "?")
            for point in series.get("data", []):
                value = point.get("average") if name == "rate" else point.get("total")
                if value:
                    rows[(deployment, point["timeStamp"][:10])][name] += value
    return rows


def settle(day):
    """Cached tokens: the cache-read counter when present, else input x the day's cache match rate."""
    cached, source = day["cached"], "metric"
    if not cached and day["rate"]:
        cached, source = day["input"] * day["rate"] / 100, "rate"
    return {"requests": day["requests"], "input": day["input"], "cached": min(cached, day["input"]),
            "output": day["output"], "source": source if cached else "none"}


def select_accounts(args):
    sub = ["--subscription", args.subscription] if args.subscription else []
    accounts = [a for a in az("resource", "list", "--resource-type", "Microsoft.CognitiveServices/accounts", *sub)
                if a.get("kind") in KINDS]
    wanted = set(args.account)
    if args.project:
        projects = az("resource", "list", "--resource-type", "Microsoft.CognitiveServices/accounts/projects", *sub)
        for name in args.project:
            parents = {p["name"].split("/")[0] for p in projects if p["name"] == name or p["name"].endswith("/" + name)}
            if not parents:
                sys.exit(f"project {name}: not found in the subscription")
            wanted |= parents
    if wanted:
        missing = wanted - {a["name"] for a in accounts}
        if missing:
            sys.exit(f"account not found: {', '.join(sorted(missing))}")
        accounts = [a for a in accounts if a["name"] in wanted]
    return accounts, sub


def fmt(n):
    return f"{n:,.0f}"


def table(rows, headers):
    widths = [max(len(str(r[i])) for r in [headers, *rows]) for i in range(len(headers))]
    for r in [headers, ["-" * w for w in widths], *rows]:
        print("  ".join(str(c).ljust(w) if i < 2 else str(c).rjust(w) for i, (c, w) in enumerate(zip(r, widths))))


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("-d", "--days", type=int, default=7, help="past days, 1-93 (default 7)")
    p.add_argument("-p", "--project", action="append", default=[], help="Foundry project name (repeatable)")
    p.add_argument("-a", "--account", action="append", default=[], help="Foundry/OpenAI account name (repeatable)")
    p.add_argument("-m", "--deployment", action="append", default=[], help="deployment name (repeatable)")
    p.add_argument("-s", "--subscription", help="subscription ID or name (default: az account show)")
    p.add_argument("--daily", action="store_true", help="also list each day")
    p.add_argument("--price", action="append", default=[], metavar="MODEL=IN,CACHED,OUT",
                   help="USD per 1M tokens, overrides the retail lookup (repeatable)")
    p.add_argument("--self-test", action="store_true", help=argparse.SUPPRESS)
    args = p.parse_args()
    if args.self_test:
        return self_test()
    if not 1 <= args.days <= 93:
        p.error("--days must be 1-93 (Azure Monitor keeps 93 days of metrics)")
    overrides = {}
    for spec in args.price:
        model, _, values = spec.partition("=")
        try:
            i, c, o = (float(v) for v in values.split(","))
        except ValueError:
            p.error(f"--price {spec}: expected MODEL=IN,CACHED,OUT")
        overrides[model] = {"input": i, "cached": c, "output": o}

    end = datetime.now(timezone.utc).replace(microsecond=0)
    start = end - timedelta(days=args.days)
    accounts, sub = select_accounts(args)
    print(f"Azure OpenAI usage {start:%Y-%m-%d %H:%M} - {end:%Y-%m-%d %H:%M} UTC, {len(accounts)} account(s)\n")
    summary, daily, notes, totals = [], [], set(), defaultdict(float)
    price_cache, cost_suffix = {}, ""
    for account in accounts:
        deployments = {d["name"]: d for d in az("cognitiveservices", "account", "deployment", "list", *sub,
                                                "-g", account["resourceGroup"], "-n", account["name"])}
        result = az("monitor", "metrics", "list", "--resource", account["id"], "--metrics", *METRICS,
                    "--aggregation", "Total", "Average", "--interval", "P1D", "--filter", "ModelDeploymentName eq '*'",
                    "--start-time", start.isoformat(), "--end-time", end.isoformat())
        per_deployment = defaultdict(list)
        for (name, day), values in sorted(parse_metrics(result).items()):
            per_deployment[name].append((day, settle(values)))
        names = args.deployment or sorted(per_deployment)
        for name in names:
            if args.deployment and name not in deployments and name not in per_deployment:
                continue
            info = deployments.get(name, {})
            model = info.get("properties", {}).get("model", {}).get("name", name)
            sku = info.get("sku", {}).get("name", "?")
            if model in overrides:
                prices = {"short": overrides[model], "long": overrides[model]}
            else:
                prices = retail_prices(account["location"], model, sku, price_cache, notes.add)
                if not prices:
                    cost_suffix = " (partial)"
                    notes.add(f"{model} ({sku}, {account['location']}): no retail price found; pass --price {model}=IN,CACHED,OUT")
            usage = defaultdict(float)
            for day, values in per_deployment.get(name, []):
                for k in ("requests", "input", "cached", "output"):
                    usage[k] += values[k]
                if values["source"] == "rate":
                    notes.add("~ cached input estimated from the cache match rate (no cache-read counter)")
                if values["source"] == "none" and values["input"]:
                    notes.add("cached input 0: no cache counter or match rate for those days, so 'est' is an upper bound")
                if args.daily:
                    daily.append([day, f"{account['name']}/{name}", fmt(values["requests"]), fmt(values["input"]),
                                  ("~" if values["source"] == "rate" else "") + fmt(values["cached"]), fmt(values["output"]),
                                  f"{cost(values, prices['short']):.2f}" if prices else "n/a"])
            est = cost(usage, prices["short"]) if prices else None
            high = cost(usage, prices["long"]) if prices else None
            for k in ("requests", "input", "cached", "output"):
                totals[k] += usage[k]
            totals["est"] += est or 0
            totals["high"] += high or 0
            summary.append([f"{account['name']}/{name}", f"{model} {sku}", fmt(usage["requests"]), fmt(usage["input"]),
                            fmt(usage["cached"]), fmt(usage["output"]),
                            f"{est:.2f}" if est is not None else "n/a", f"{high:.2f}" if high is not None else "n/a"])
    if not summary:
        print("No usage in this period.")
        return
    summary.append(["TOTAL", "", fmt(totals["requests"]), fmt(totals["input"]), fmt(totals["cached"]), fmt(totals["output"]),
                    f"{totals['est']:.2f}{cost_suffix}", f"{totals['high']:.2f}{cost_suffix}"])
    table(summary, ["account/deployment", "model sku", "requests", "input", "cached", "output", "est USD", "long USD"])
    if daily:
        print()
        table(daily, ["day (UTC)", "account/deployment", "requests", "input", "cached", "output", "est USD"])
    for note in sorted(notes):
        print(f"note: {note}")


def self_test():
    from io import BytesIO
    from unittest.mock import patch

    model, sku = "gpt-6.2-astra", "GlobalStandard"
    assert classify("6.2-astra ShCo Inp Std Gl 1M Tokens", model, sku) == ("short", "input")
    assert classify("6.2-astra LoCo Cd Inp Std Gl 1M Tokens", model, sku) == ("long", "cached")
    assert classify("6.2-astra ShCo Opt Std DZ 1M Tokens", model, sku) is None
    assert classify("6.2-astra ShCo Cd Wr Std Gl 1M Tokens", model, sku) is None
    assert classify("6.2-astra ShCo Inp Flex Gl 1M Tokens", model, sku) is None
    assert classify("5.6 terra LongCo Cd Inp Std Gl 1M Tokens", "gpt-5.6-terra", sku) == ("long", "cached")
    assert classify("6.2-sol ShCo Inp Std Gl 1M Tokens", model, sku) is None
    usage = {"input": 1_000_000, "cached": 800_000, "output": 100_000}
    assert abs(cost(usage, {"input": 8, "cached": 0.4, "output": 40}) - (1.6 + 0.32 + 4.0)) < 1e-9
    day = settle({"requests": 2, "input": 1000, "cached": 0, "rate": 50, "output": 10})
    assert day["cached"] == 500 and day["source"] == "rate"
    metrics = {"value": [{"name": {"value": "InputTokens"}, "timeseries": [
        {"metadatavalues": [{"name": {"value": "modeldeploymentname"}, "value": "d1"}],
         "data": [{"timeStamp": "2026-12-01T00:00:00Z", "total": 5.0}]}]}]}
    rows = parse_metrics(metrics)
    assert rows[("d1", "2026-12-01")]["input"] == 5.0
    meters = [{"meterName": f"6.2-astra {kind} Std Gl", "type": "Consumption", "unitOfMeasure": "1M", "retailPrice": 1}
              for kind in ("Inp", "Cd Inp", "Opt")]
    for bad_page, detail in ((OSError("offline"), "offline"), (BytesIO(b"!"), "Expecting value")):
        cache, notes = {}, set()
        first = BytesIO(json.dumps({"Items": meters, "NextPageLink": "page-2"}).encode())
        with patch.object(urllib.request, "urlopen", side_effect=[first, bad_page, BytesIO(b"{}")]) as fetch:
            assert retail_prices("region", model, sku, cache, notes.add) is None
            assert any("Retail Prices API" in note and detail in note for note in notes)
            assert retail_prices("region", model, sku, cache, notes.add) is None and fetch.call_count == 2
    account = {"name": "example", "resourceGroup": "group", "location": "region", "id": "account"}
    deployments = [{"name": "lookup", "properties": {"model": {"name": model}}, "sku": {"name": sku}}, {"name": "d1"}]
    retry = BytesIO(json.dumps({"Items": meters}).encode())
    with patch.object(sys, "argv", ["usage", "--price", "d1=2000,1,1", "-m", "lookup", "-m", "d1"]), \
            patch(f"{__name__}.select_accounts", return_value=([account], [])), \
            patch(f"{__name__}.az", side_effect=[deployments, metrics] * 2), patch(f"{__name__}.table") as render, \
            patch.object(urllib.request, "urlopen", side_effect=[OSError("offline"), retry]), patch("builtins.print") as output:
        for price, total in (("n/a", "0.01 (partial)"), ("0.00", "0.01")):
            main()
            assert render.call_args.args[0][0][-2:] == [price, price]
            assert render.call_args.args[0][-1][-2:] == [total, total]
        assert any("offline" in str(call) for call in output.call_args_list)
    print("self-test OK")


if __name__ == "__main__":
    main()
