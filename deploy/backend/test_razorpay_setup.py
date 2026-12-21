"""Offline operator-tool checks. Do not use a real key or contact Razorpay."""
import hashlib
import hmac
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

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

    def test_live_id_accepts_clipboard_formatting_and_preserves_case(self):
        key = "rzp_live_Ab3dEf"
        for pasted in [key, "  " + key + "\t", "\ufeff" + key + "\u200b",
                       "Key ID: " + key, "RAZORPAY_KEY_ID='" + key + "'", '"' + key + '"']:
            with patch.object(setup.getpass, "getpass", return_value=pasted), patch("builtins.print") as output:
                self.assertEqual(setup.read_live_id(), key)
                self.assertNotIn(key, str(output.call_args_list))

    def test_invalid_id_retries_before_secrets_without_disclosing_input(self):
        key, secret, webhook = self.values.values()
        bad = ["", "rzp_test_example", "rzp_live_***", secret, "rzp_live_", "rzp_live_a b",
               key + key, key + "rzp_live_other"]
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "runtime.env"
            file.write_bytes(self.original.encode())
            with patch.object(setup, "runtime_path", return_value=file), \
                 patch.object(setup.sys, "argv", ["setup-razorpay.py", "configure"]), \
                 patch.object(setup.sys.stdin, "isatty", return_value=True), \
                 patch.object(setup.getpass, "getpass", side_effect=bad + ["  " + key, secret, webhook, webhook]) as prompt, \
                 patch.object(setup, "request", return_value={"entity": "collection", "items": []}) as network, \
                 patch.object(setup, "install") as install, patch("builtins.print") as output:
                setup.main()
                labels = [call.args[0].split()[0] for call in prompt.call_args_list]
                self.assertEqual(labels, ["RAZORPAY_KEY_ID"] * (len(bad)+1) + [*setup.KEYS[1:], "Repeat"])
                messages = str(output.call_args_list)
                for hint in ["No Key ID", "Test Key ID", "Masked", "Missing rzp_live_", "Only the prefix",
                             "Unexpected characters", "Multiple Live Key IDs", "Live Key ID format OK"]:
                    self.assertIn(hint, messages)
                for value in [secret, webhook, key, "rzp_test_example", "rzp_live_***", "rzp_live_a b"]:
                    self.assertNotIn(value, messages)
                network.assert_called_once()
                install.assert_called_once_with(file, file.read_bytes(), setup.render(file.read_text(), self.values).encode())

    def test_double_pasted_key_never_reaches_razorpay(self):
        key, secret, _ = self.values.values()
        with patch.object(setup, "request") as network:
            with self.assertRaisesRegex(setup.SetupError, "Multiple Live Key IDs") as err:
                setup.check_key_pair(key * 2, secret)
            self.assertNotIn(key, str(err.exception))
            network.assert_not_called()

    def test_double_paste_can_be_retried_without_exposing_or_cutting_secrets(self):
        for name in setup.KEYS[1:]:
            secret = self.values[name]
            with self.subTest(name=name), patch("builtins.print") as output, \
                 patch.object(setup.getpass, "getpass", side_effect=[secret * 2, "", secret]) as prompt:
                self.assertEqual(setup.read_secret(name), secret)
                self.assertEqual(prompt.call_count, 3)
                self.assertIn("Possible double paste", str(output.call_args_list))
                self.assertNotIn(secret, str(output.call_args_list) + str(prompt.call_args_list))

    def test_intentionally_repeated_secret_is_preserved_on_confirmation(self):
        value = self.values["RAZORPAY_WEBHOOK_SECRET"] * 2
        with patch.object(setup.getpass, "getpass", side_effect=[value, "KEEP"]), patch("builtins.print"):
            self.assertEqual(setup.read_secret("RAZORPAY_WEBHOOK_SECRET"), value)

    def test_qr_denied_checks_only_payments_status_before_webhook_or_save(self):
        for qr, payments, hint in [(401, 200, "Payments API OK"), (403, 200, "Payments API OK"),
                                    (401, 401, "401 on both"), (401, 403, "Payments API HTTP 403")]:
            with self.subTest(qr=qr, payments=payments), tempfile.TemporaryDirectory() as folder:
                file = Path(folder) / "runtime.env"
                file.write_bytes(self.original.encode())
                key, secret, _ = self.values.values()
                with patch.object(setup, "runtime_path", return_value=file), \
                     patch.object(setup.sys, "argv", ["setup-razorpay.py", "configure"]), \
                     patch.object(setup.sys.stdin, "isatty", return_value=True), \
                     patch.object(setup.getpass, "getpass", side_effect=[key, secret]) as prompt, \
                     patch.object(setup.http.client, "HTTPSConnection") as client, \
                     patch.object(setup, "install") as install, patch("builtins.print") as output:
                    first, second = Mock(status=qr), Mock(status=payments)
                    conn = client.return_value
                    conn.getresponse.side_effect = [first, second]
                    with self.assertRaisesRegex(setup.SetupError, hint) as exc:
                        setup.main()
                    self.assertEqual(prompt.call_count, 2)
                    install.assert_not_called()
                    self.assertEqual(file.read_bytes(), self.original.encode())
                    self.assertEqual([c.args for c in client.call_args_list], [("api.razorpay.com",)] * 2)
                    requests = conn.request.call_args_list
                    self.assertEqual([c.args for c in requests], [
                        ("GET", "/v1/payments/qr_codes?count=1"), ("GET", "/v1/payments?count=1")])
                    self.assertEqual(requests[0].kwargs["headers"], requests[1].kwargs["headers"])
                    first.read.assert_not_called()
                    second.read.assert_not_called()
                    for value in (key, secret, requests[0].kwargs["headers"]["Authorization"]):
                        self.assertNotIn(value, str(exc.exception) + str(output.call_args_list))

    def test_obvious_secret_paste_errors_rejected_locally(self):
        with patch.object(setup, "request") as network:
            key = self.values["RAZORPAY_KEY_ID"]
            for secret in (key, 'RAZORPAY_KEY_SECRET=example', '"example"', '***', ' example '):
                with self.assertRaises(setup.SetupError):
                    setup.check_key_pair(key, secret)
            network.assert_not_called()

    def test_qr_failure_and_payments_timeout_never_save(self):
        with patch.object(setup.http.client, "HTTPSConnection") as client:
            client.return_value.getresponse.side_effect = [Mock(status=401), TimeoutError()]
            with self.assertRaisesRegex(setup.SetupError, "Payments API check unavailable"):
                setup.check_credentials(self.values)
            self.assertEqual(client.return_value.close.call_count, 2)

    def test_auth_error_identifies_gateway_without_exposing_keys(self):
        with patch.object(setup.http.client, "HTTPSConnection") as client:
            response = client.return_value.getresponse.return_value
            response.status = 401
            with self.assertRaisesRegex(setup.SetupError, "Razorpay returned HTTP 401") as exc:
                setup.check_credentials(self.values)
            for value in self.values.values():
                self.assertNotIn(value, str(exc.exception))
            response.read.assert_not_called()

    def test_abort_on_bad_id_preserves_file_and_never_calls_gateway(self):
        with patch.object(setup.getpass, "getpass", side_effect=["   ", KeyboardInterrupt]), \
             patch.object(setup, "request") as network, patch.object(setup, "install") as install, \
             patch("builtins.print"), self.assertRaises(KeyboardInterrupt):
            setup.read_live_id()
        network.assert_not_called()
        install.assert_not_called()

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
