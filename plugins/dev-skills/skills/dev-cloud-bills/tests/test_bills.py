import contextlib
import csv
import datetime as dt
import io
import json
import runpy
import subprocess
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import bills

class LedgerTests(unittest.TestCase):
    def test_completed_months_cross_year(self):
        self.assertEqual(bills.months(dt.date(2027, 1, 2)), ["2026-12", "2026-11", "2026-10"])

    def test_preserve_history_manual_invoice_and_unavailable_provider(self):
        body = "Introduction\n" + bills.render({
            "2026-10": ["AUD 12 (invoice)", bills.auto("USD 6"), "—", "Historical note"],
            "2026-08": ["—", "USD 3", "—", "September statement"],
        }) + "\nOther prose\n"
        data = {"2026-11": ["AUD 4", None, "AUD 0.00"], "2026-10": ["AUD 10", None, None]}
        new = bills.merge(body, data)
        self.assertIn("A$12 (invoice)", new)
        self.assertIn(bills.auto("$6"), new)
        self.assertIn("September statement", new)
        self.assertIn("A$0.00", new)
        self.assertNotIn("A$10", new)
        self.assertTrue(new.startswith("Introduction\n") and new.endswith("\nOther prose\n"))
        self.assertLess(new.index("2026-11"), new.index("2026-08"))
        self.assertEqual(new, bills.merge(new, data))

    def test_legacy_table_compacts_all_months_and_keeps_exceptions(self):
        body = "\r\n".join([
            "Budget in AUD 4", bills.START, bills.HEADER, bills.DIVIDER,
            "| 2024-05 | ≈ AUD 15 (estimate, incl. GST) | USD 0.00 (CE estimated) | — | AUD 3 credit |",
            f"| 2024-04 | {bills.auto('USD -1.50 (invoice-month export)')} | {bills.auto('USD 8.00 (CE reported)')} | {bills.auto('AUD 12.30 + EUR 4.00 (pre-tax)')} | note |",
            bills.END, "Other prose in USD 4",
        ])
        updated = bills.merge(body, {})
        description, table = updated.split(bills.HEADER)
        for label in ("Google Cloud", "AWS", "Azure (pre-tax)", "AUD", "USD"):
            self.assertIn(label, description)
        self.assertIn("| ≈ A$15 (estimate, incl. GST) | $0.00 (estimated) | — | A$3 credit |", table)
        expected = [bills.auto("-$1.50"), bills.auto("$8.00"), bills.auto("A$12.30 + EUR 4.00")]
        self.assertIn(" | ".join(expected), table)
        self.assertEqual(updated.count(bills.AUTO), 3)
        self.assertTrue(updated.startswith("Budget in AUD 4\r\n") and updated.endswith("\r\nOther prose in USD 4"))
        self.assertEqual(bills.merge(updated, {}), updated)

    def test_console_and_new_discussion_share_format(self):
        out = io.StringIO()
        values = {"2026-11": "AUD 1.00 (invoice-month export)"}
        with patch.object(sys, "argv", ["bills"]), patch.object(bills, "months", return_value=["2026-11"]), \
             patch.object(bills, "gcp_cost", return_value=values), \
             patch.object(bills, "aws_cost", return_value={"2026-11": "USD 2.40 (CE reported)"}), \
             patch.object(bills, "azure_cost", return_value={"2026-11": "AUD 3.00 (pre-tax)"}), \
             contextlib.redirect_stdout(out):
            bills.main()
        output = out.getvalue().strip()
        self.assertIn("Export coverage can be partial.", output.split(bills.HEADER)[0])
        self.assertIn("Azure (pre-tax)", output.split(bills.HEADER)[0])
        self.assertIn("| A$1.00 | $2.40 | A$3.00 |", output)
        published = bills.merge("", {"2026-11": [values["2026-11"], "USD 2.40 (CE reported)", "AUD 3.00 (pre-tax)"]})
        self.assertIn(output, published.replace(" " + bills.AUTO, ""))

    def test_broken_regions_refused(self):
        for body in [bills.START, bills.END, bills.START + "\n" + bills.END, bills.render({}) * 2,
                     bills.render({}).replace(bills.END, "| prose |\n"+bills.END)]:
            with self.assertRaises(bills.BillingError): bills.merge(body, {})

    def test_first_insert_preserves_entire_unmarked_body(self):
        for newline in ("\n", "\r\n"):
            for ending in ("    ", "\t", newline * 3):
                body = "Example" + newline * 2 + "    record" + ending
                updated = bills.merge(body, {})
                self.assertTrue(updated.startswith(body))
                self.assertIn(bills.START, updated[len(body):])

    def test_destination_scope(self):
        self.assertEqual(bills.destination("https://github.com/example-org/example-repo/discussions/8#discussion-123"),
                         ("example-org", "example-repo", 8))
        for url in ["https://example.invalid/a/b/discussions/8", "https://github.com/a/b/discussions/8#discussioncomment-1"]:
            with self.assertRaises(bills.BillingError): bills.destination(url)

    def test_explicit_destination_updates_and_reads_back_selected_discussion(self):
        recent = bills.months(dt.date.today())
        rows = {m: ["—", "—", "—", ""] for m in recent}
        rows[recent[0]] = [bills.auto("A$9.00"), "$3 (invoice)", "—", "Keep"]
        initial = "Opening\n" + bills.render(rows) + "\nClosing"
        body = initial
        operations = []

        def run_json(cmd, payload=None):
            nonlocal body
            if cmd[0] == "bq":
                return [{"month": recent[0].replace("-", ""), "currency": "AUD", "net": "1.25"}]
            if cmd[0] == "aws":
                return {"ResultsByTime": []}
            if cmd[0] == "az":
                return {}
            self.assertEqual(cmd, ["gh", "api", "--hostname", "github.com", "graphql", "--input", "-"])
            request = json.loads(payload)
            query, variables = request["query"], request["variables"]
            if query.startswith("query"):
                self.assertIn("repository(owner:$o,name:$r){discussion(number:$n){id body}", query)
                self.assertEqual(variables, {"o": "example-org", "r": "example-repo", "n": 8})
                operations.append("read")
                return {"data": {"repository": {"discussion": {"id": "example-discussion", "body": body}}}}
            self.assertIn("updateDiscussion(input:{discussionId:$id,body:$body})", query)
            self.assertEqual(variables["id"], "example-discussion")
            operations.append("write")
            body = variables["body"]
            return {"data": {"updateDiscussion": {"discussion": {"id": "example-discussion"}}}}

        env = {"CLOUD_BILLS_GCP_TABLE": "example-project.bills.gcp_billing_export_v1_example",
               "CLOUD_BILLS_AZURE_SCOPES": "/subscriptions/" + "a" * 36}
        with patch.dict(bills.os.environ, env, clear=True), patch.object(bills, "run_json", side_effect=run_json), \
             patch.object(sys, "argv", ["bills", "dest=https://github.com/example-org/example-repo/discussions/8"]), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            bills.main()
        self.assertEqual(operations, ["read", "read", "write", "read"])
        self.assertEqual(body, initial.replace(bills.auto("A$9.00"), bills.auto("A$1.25")))


class DiagnosticTests(unittest.TestCase):
    dest = "https://github.com/example-org/example-repo/discussions/8"

    def failed_cli(self, env, *responses):
        results = [subprocess.CompletedProcess([], 0, json.dumps(value), "") if isinstance(value, (list, dict)) else value
                   for value in responses]
        out, err = io.StringIO(), io.StringIO()
        with patch.dict(bills.os.environ, env, clear=True), patch.object(sys, "argv", ["bills", self.dest]), \
             patch.object(subprocess, "run", side_effect=results) as cli, \
             contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as stopped:
            runpy.run_path(bills.__file__, run_name="__main__")
        self.assertTrue(stopped.exception.code)
        diagnostics = str(stopped.exception.code) + err.getvalue() + out.getvalue()
        self.assertNotIn(self.dest, diagnostics)
        self.assertNotIn(bills.__file__, diagnostics)
        return stopped.exception.code, err.getvalue(), cli.call_args_list

    def failed_publication(self, *responses):
        recent = bills.months(dt.date.today())
        google = [{"month": m.replace("-", ""), "currency": "AUD", "net": "1"} for m in recent]
        aws = {"ResultsByTime": [{"TimePeriod": {"Start": m + "-01"}, "Estimated": False,
               "Total": {"UnblendedCost": {"Amount": "2", "Unit": "USD"}}} for m in recent]}
        azure = {"properties": {"columns": [{"name": n} for n in ("Currency", "BillingMonth", "PreTaxCost")],
                                "rows": [["USD", m + "-01", 3] for m in recent]}}
        env = {"CLOUD_BILLS_GCP_TABLE": "example-project.bills.gcp_billing_export_v1_example",
               "CLOUD_BILLS_AZURE_SCOPES": "/subscriptions/" + "a" * 36}
        reason, err, calls = self.failed_cli(env, google, aws, azure, *responses)
        self.assertEqual(err, "")
        operations = [json.loads(call.kwargs["input"])["query"].partition("(")[0]
                      for call in calls if call.args[0][0] == "gh"]
        return reason, operations

    def test_missing_sources_name_google_settings_and_stop_before_publication(self):
        failed = subprocess.CompletedProcess([], 7, "", self.dest)
        reason, err, calls = self.failed_cli({}, failed, FileNotFoundError(self.dest))
        self.assertIn("Google Cloud: set CLOUD_BILLS_GCP_ACCOUNT, CLOUD_BILLS_GCP_TABLE or CLOUD_BILLS_GCP_CSV", err)
        self.assertIn("AWS: aws exited 7", err)
        self.assertIn("Azure: az unavailable or timed out", err)
        self.assertEqual(reason, "all provider amounts unavailable")
        self.assertEqual([call.args[0][0] for call in calls], ["aws", "az"])

    def test_discussion_diagnostics_distinguish_prewrite_change_from_readback_mismatch(self):
        original = {"data": {"repository": {"discussion": {"id": "example", "body": "Opening"}}}}
        changed = {"data": {"repository": {"discussion": {"id": "example", "body": "Edited"}}}}
        reason, operations = self.failed_publication(original, changed)
        self.assertEqual(operations, ["query", "query"])
        self.assertEqual(reason, "Discussion changed before the update. Nothing was written. Rerun to use the latest body.")
        reason, operations = self.failed_publication(original, original, {"data": {}}, changed)
        self.assertEqual(operations, ["query", "query", "mutation", "query"])
        self.assertEqual(reason, "Discussion readback differs after the update. Inspect the discussion before retrying.")

    def test_unavailable_discussions_hide_graphql_response_details(self):
        for response, expected in (({"errors": [{"message": self.dest}]}, "GitHub rejected the ledger operation"),
                                   ({"data": {"repository": {"discussion": None}}}, "discussion unavailable")):
            with self.subTest(reason=expected):
                self.assertEqual(self.failed_publication(response), (expected, ["query"]))

    def test_invalid_google_sources_and_azure_scope_show_safe_reasons(self):
        projects = [{"projectId": self.dest, "billingEnabled": True}]
        denied = subprocess.CompletedProcess([], 1, "", self.dest)
        cases = [
            ({"CLOUD_BILLS_GCP_TABLE": self.dest, "CLOUD_BILLS_GCP_CSV": self.dest}, [],
             "select either a billing export table or a monthly CSV"),
            ({"CLOUD_BILLS_GCP_TABLE": self.dest}, [], "expected a fully qualified standard billing export table"),
            ({"CLOUD_BILLS_GCP_CSV": "example.csv"}, [], "invalid or duplicate GCP CSV month or basis"),
            ({"CLOUD_BILLS_GCP_ACCOUNT": self.dest}, [], "invalid Google Cloud billing account ID"),
            ({"CLOUD_BILLS_GCP_ACCOUNT": "AAAAAA-BBBBBB-CCCCCC"}, [projects, denied],
             "expected one visible standard export; found 0 (some projects or datasets unavailable); "
             "set CLOUD_BILLS_GCP_TABLE for an export in another project"),
        ]
        for env, responses, expected in cases:
            csv_data = io.StringIO(f"month,basis\n2026-11,{self.dest}\n")
            with self.subTest(reason=expected), patch.object(Path, "open", return_value=csv_data):
                _, err, _ = self.failed_cli(env, *responses, {"ResultsByTime": []}, {"id": self.dest})
                self.assertIn("Google Cloud: " + expected, err.splitlines())
                self.assertIn("Azure: expected distinct Azure subscription scopes", err.splitlines())

    def test_invalid_amount_currency_and_pagination_show_safe_reasons(self):
        env = {"CLOUD_BILLS_AZURE_SCOPES": "/subscriptions/" + "a" * 36}
        page = {"properties": {"columns": [{"name": n} for n in ("Currency", "BillingMonth", "PreTaxCost")],
                               "rows": [["USD", "2026-11-01", 3]], "nextLink": self.dest}}
        for amount, unit, expected in (("1", self.dest, "unexpected currency"), ("NaN", "USD", "invalid amount")):
            aws = {"ResultsByTime": [{"TimePeriod": {"Start": "2026-11-01"}, "Estimated": False,
                   "Total": {"UnblendedCost": {"Amount": amount, "Unit": unit}}}]}
            with self.subTest(reason=expected):
                _, err, _ = self.failed_cli(env, aws, page)
                self.assertIn("AWS: " + expected, err.splitlines())
                self.assertIn("Azure: unexpected Azure pagination", err.splitlines())

    def test_argument_errors_hide_program_and_destination(self):
        dest = "https://github.com/example-org/example-repo/discussions/8"
        for args in (["--dest=" + dest], [dest, dest], ["--help=" + dest]):
            err = io.StringIO()
            with patch.object(sys, "argv", ["example-private-program", *args]), contextlib.redirect_stderr(err):
                with self.assertRaises(SystemExit) as stopped:
                    bills.main()
            self.assertEqual(stopped.exception.code, 2)
            self.assertIn("usage:", err.getvalue())
            self.assertNotIn("example-private-program", err.getvalue())
            self.assertNotIn(dest, err.getvalue())

    def test_csv_failures_are_private_and_other_providers_still_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            invalid = root / "example-private-file"
            invalid.write_text("month,amount,currency,basis\n" + "x" * (csv.field_size_limit() + 1), encoding="utf-8")
            denied = PermissionError(13, "Permission denied", str(invalid))
            for case, path, opener in (("missing", root / "missing", contextlib.nullcontext()),
                                       ("directory", root, contextlib.nullcontext()),
                                       ("unreadable", invalid, patch.object(Path, "open", side_effect=denied)),
                                       ("parser", invalid, contextlib.nullcontext())):
                out, err = io.StringIO(), io.StringIO()
                with self.subTest(case=case), opener, patch.object(sys, "argv", ["bills"]), \
                     patch.dict(bills.os.environ, {"CLOUD_BILLS_GCP_CSV": str(path)}, clear=True), \
                     patch.object(bills, "months", return_value=["2026-11"]), \
                     patch.object(bills, "aws_cost", return_value={"2026-11": "USD 3.00 (CE reported)"}), \
                     patch.object(bills, "azure_cost", return_value={}), \
                     contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    bills.main()
                    self.assertIn("| — | $3.00 |", out.getvalue())
                    self.assertIn("Google Cloud", err.getvalue())
                    self.assertNotIn(str(path), out.getvalue() + err.getvalue())

    def test_terminal_errors_hide_exception_details(self):
        for error in (KeyError, RuntimeError, ValueError):
            with self.subTest(error=error.__name__):
                reason, operations = self.failed_publication(error(self.dest))
                self.assertEqual(operations, ["query"])
                self.assertEqual(reason, "Cloud bill run failed. Check the sources and discussion body before retrying.")

    def test_provider_errors_redact_external_details(self):
        detail = "example-private-detail"
        for error in (ValueError, KeyError, TypeError, ArithmeticError, OSError, csv.Error):
            out, err = io.StringIO(), io.StringIO()
            with self.subTest(error=error.__name__), patch.object(sys, "argv", ["bills"]), \
                 patch.object(bills, "months", return_value=["2026-11"]), patch.object(bills, "gcp_cost", return_value={}), \
                 patch.object(bills, "aws_cost", side_effect=error(detail)), \
                 patch.object(bills, "azure_cost", return_value={"2026-11": "USD 3.00 (pre-tax)"}), \
                 contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                bills.main()
                self.assertIn("AWS: billing data unavailable. Check source configuration and access.", err.getvalue())
                self.assertNotIn(detail, err.getvalue() + out.getvalue())
                self.assertIn("| — | — | $3.00 |", out.getvalue())


class ProviderTests(unittest.TestCase):
    def test_google_query_returns_invoice_month_totals_after_credits_by_currency(self):
        table = "example-project.bills.gcp_billing_export_v1_example"
        rows = [{"month": "202611", "net": "-1.25", "currency": "USD"},
                {"month": "202611", "net": "0", "currency": "AUD"},
                {"month": "202609", "net": "7.40", "currency": "EUR"}]
        with patch.dict(bills.os.environ, {"CLOUD_BILLS_GCP_TABLE": table}, clear=True), \
             patch.object(bills, "run_json", return_value=rows) as query:
            self.assertEqual(bills.gcp_cost("2026-09-01", "2026-12-01"), {
                "2026-11": "AUD 0.00 + USD -1.25 (invoice-month export)", "2026-09": "EUR 7.40 (invoice-month export)"})
        query.assert_called_once()
        cmd, = query.call_args.args
        self.assertEqual(cmd[:3], ["bq", "--format=json", "query"])
        self.assertIn("--parameter=start:STRING:202609", cmd)
        self.assertIn("--parameter=end:STRING:202612", cmd)
        sql = " ".join(cmd[-1].split())
        self.assertIn(f"FROM `{table}`", sql)
        self.assertIn("invoice.month >= @start AND invoice.month < @end", sql)
        self.assertIn("GROUP BY month, currency", sql)
        self.assertIn("SUM(CAST(cost AS NUMERIC) + IFNULL((SELECT SUM(CAST(c.amount AS NUMERIC)) FROM UNNEST(credits) c), 0))", sql)

    def test_aws_zero_and_estimated(self):
        result = {"ResultsByTime":[{"TimePeriod":{"Start":"2026-11-01"}, "Estimated":True,
                                   "Total":{"UnblendedCost":{"Amount":"0","Unit":"USD"}}}]}
        with patch.object(bills, "run_json", return_value=result):
            self.assertEqual(bills.aws_cost("2026-09-01","2026-12-01"), {"2026-11":"USD 0.00 (CE estimated)"})

    def test_azure_scopes_pages_currencies_and_missing_months(self):
        def page(rows, link=None):
            return {"properties":{"columns":[{"name":k} for k in ("Currency","BillingMonth","PreTaxCost")],
                                  "rows":rows,"nextLink":link}}
        env = {"CLOUD_BILLS_AZURE_SCOPES": " ".join("/subscriptions/"+c*36 for c in "ab")}
        pages = [page([["EUR","2026-11-01",Decimal("1.25")]],"https://management.azure.com/next"),
                 page([["USD","2026-11-01",2], ["USD","2026-09-01",40], ["USD","2026-10-01",3]]),
                 page([["EUR","2026-11-01",Decimal("1.75")], ["USD","2026-10-01",0]])]
        with patch.dict(bills.os.environ,env), patch.object(bills,"run_json",side_effect=pages):
            values = bills.azure_cost("2026-09-01","2026-12-01")
        self.assertEqual(values, {"2026-11": "EUR 3.00 + USD 2.00 (pre-tax)", "2026-10": "USD 3.00 (pre-tax)"})
        old = bills.render({"2026-09": ["—", "—", bills.auto("$90.00"), ""]})
        self.assertEqual(bills.merge(old, {"2026-09": [None, None, values.get("2026-09")]}), old)

    def test_empty_azure_pages_withhold_all_months_and_warn(self):
        recent = bills.months(dt.date.today())
        page = {"properties": {"columns": [{"name": n} for n in ("Currency", "BillingMonth", "PreTaxCost")],
                               "rows": [["USD", m + "-01", 40] for m in recent]}}
        continued = {"properties": {**page["properties"], "nextLink": "https://management.azure.com/next"}}
        env = {"CLOUD_BILLS_AZURE_SCOPES": " ".join("/subscriptions/" + c * 36 for c in "ab")}
        for empty in ({}, {"properties": {}}, {"properties": {"columns": [], "rows": []}}):
            for start in ([page], [page, continued]):
                err, out = io.StringIO(), io.StringIO()
                with self.subTest(continuation=len(start) == 2, empty=empty), patch.dict(bills.os.environ, env, clear=True), \
                     patch.object(sys, "argv", ["bills"]), patch.object(bills, "run_json", side_effect=[*start, empty]), \
                     patch.object(bills, "gcp_cost", return_value={m: "USD 1.00 (invoice)" for m in recent}), \
                     patch.object(bills, "aws_cost", return_value={}), \
                     contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    bills.main()
                    self.assertIn("Azure: incomplete coverage", err.getvalue())
                    for m in recent:
                        self.assertIn(f"| {m} | $1.00 (invoice) | — | — |", out.getvalue())

    def test_provider_failures_never_replace_existing_values_or_publish_all_missing(self):
        with patch.object(sys, "argv", ["bills","https://github.com/example-org/example-repo/discussions/8"]), \
             patch.object(bills,"gcp_cost",side_effect=ValueError("missing export")), \
             patch.object(bills,"aws_cost",return_value={}), patch.object(bills,"azure_cost",return_value={}), \
             patch.object(bills,"publish") as publish, contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaisesRegex(ValueError, "all provider"): bills.main()
            publish.assert_not_called()

    def test_account_discovery_selects_only_this_accounts_standard_table(self):
        account = "AAAAAA-BBBBBB-CCCCCC"
        expected = "gcp_billing_export_v1_AAAAAA_BBBBBB_CCCCCC"
        pages = [[{"projectId":"example-project","billingEnabled":True}],
                 [{"datasetReference":{"datasetId":"bills"}}],
                 [{"tableReference":{"tableId":name}} for name in ("other",expected)]]
        with patch.object(bills, "run_json", side_effect=pages):
            self.assertEqual(bills.discover_export(account), "example-project.bills."+expected)
