"""Offline operator-tool checks. Do not use a real key or contact Razorpay."""
import hashlib
import hmac
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("setup", Path(__file__).with_name("setup-razorpay.py"))
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.values = dict(zip(setup.KEYS, ["rzp_live_fixture", "fixtureOnly", "another$fixture#secret"]))
        self.original = ("DATABASE_URL=unchanged\nJWT_SECRET=unchanged\n# keep me\n"
                         "PAYMENTS_ENABLED=false\nRAZORPAY_KEY_ID=\n")

    def test_private_runtime_and_rollback(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            inner = home / "deployment"
            inner.mkdir()
            file = home / "private.env"
            before = self.original.encode()
            file.write_bytes(before)
            (inner / ".env").write_text("FOOD_RUNTIME_ENV_FILE=" + str(file))
            with patch.object(setup, "HERE", inner), patch.object(Path, "home", return_value=home), \
                 patch.dict(setup.os.environ, {"FOOD_RUNTIME_ENV_FILE": ""}):
                self.assertEqual(setup.runtime_path(), file.resolve())
                updated = setup.render(self.original, self.values)
                self.assertEqual(setup.render(updated, self.values), updated)
                setup.install(file, before, updated.encode())
                self.assertEqual(next((home / ".local/state/food-kiosk").glob("runtime-before-*")).read_bytes(), before)
                self.assertTrue(file.read_text().startswith("DATABASE_URL=unchanged\nJWT_SECRET=unchanged\n# keep me\n"))
                self.assertEqual(setup.read_field(updated, "PAYMENTS_ENABLED"), "true")
                for name, expected in self.values.items():
                    self.assertEqual(setup.read_field(updated, name), expected)
                with self.assertRaises(setup.SetupError):
                    setup.install(file, before, b"refuse-overwrite")

    def test_invalid_credentials_never_go_to_network(self):
        with patch.object(setup, "request") as request:
            for fields in [{"RAZORPAY_KEY_ID": "rzp_test_notlive"}, {"RAZORPAY_KEY_SECRET": ""},
                           {"RAZORPAY_WEBHOOK_SECRET": "fixtureOnly"}, {"RAZORPAY_WEBHOOK_SECRET": "x\ny"}]:
                with self.assertRaises(setup.SetupError):
                    setup.check_credentials({**self.values, **fields})
            request.assert_not_called()

    def test_check_is_read_only_and_webhook_receives_no_credentials(self):
        def reply(host, method, path, headers, body=None):
            if host == "api.razorpay.com":
                self.assertEqual((method, path), ("GET", "/v1/payments/qr_codes?count=1"))
                self.assertIn("Authorization", headers)
                return {"entity": "collection", "items": []}
            self.assertNotIn("Authorization", headers)
            if method == "GET":
                return {"ok": True, "service": "food-kiosk-api", "paymentsEnabled": True, "paymentMode": "live"}
            self.assertEqual((host, path), ("aaryainnovtech.com", "/foodkiosk/api/payments/webhook"))
            payload = json.loads(body)
            self.assertEqual(payload["event"], "food_kiosk.setup_check")
            self.assertEqual(set(payload), {"event", "nonce"})
            self.assertEqual(headers["X-Razorpay-Signature"], hmac.new(
                self.values["RAZORPAY_WEBHOOK_SECRET"].encode(), body, hashlib.sha256).hexdigest())
            return {"verified": True, "nonce": payload["nonce"]}

        with patch.object(setup, "request", side_effect=reply) as request:
            setup.check_credentials(self.values)
            setup.verify(self.values)
            self.assertEqual(request.call_count, 3)

    def test_stale_api_cannot_pass_verification(self):
        with patch.object(setup, "request", return_value={"ok": True, "paymentsEnabled": False}):
            with self.assertRaises(setup.SetupError):
                setup.verify(self.values)


if __name__ == "__main__":
    unittest.main()
