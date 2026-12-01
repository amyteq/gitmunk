import datetime as dt
import sys
import unittest
from pathlib import Path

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
        self.assertIn("AUD 12 (invoice)", new)
        self.assertIn(bills.auto("USD 6"), new)
        self.assertIn("September statement", new)
        self.assertIn("AUD 0.00", new)
        self.assertNotIn("AUD 10", new)
        self.assertTrue(new.startswith("Introduction\n") and new.endswith("\nOther prose\n"))
        self.assertLess(new.index("2026-11"), new.index("2026-08"))
        self.assertEqual(new, bills.merge(new, data))

    def test_broken_regions_refused(self):
        for body in [bills.START, bills.END, bills.render({}) * 2,
                     bills.render({}).replace(bills.END, "| prose |\n"+bills.END)]:
            with self.assertRaises(ValueError): bills.merge(body, {})

    def test_destination_scope(self):
        self.assertEqual(bills.destination("https://github.com/example-org/example-repo/discussions/8#discussion-123"),
                         ("example-org", "example-repo", 8))
        for url in ["https://example.invalid/a/b/discussions/8", "https://github.com/a/b/discussions/8#discussioncomment-1"]:
            with self.assertRaises(ValueError): bills.destination(url)

from unittest.mock import patch
from decimal import Decimal
import contextlib
import io

class ProviderTests(unittest.TestCase):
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
                 page([["USD","2026-11-01",2]]), page([["EUR","2026-11-01",Decimal("1.75")]])]
        with patch.dict(bills.os.environ,env), patch.object(bills,"run_json",side_effect=pages):
            self.assertEqual(bills.azure_cost("2026-09-01","2026-12-01"),{"2026-11":"EUR 3.00 + USD 2.00 (pre-tax)"})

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
