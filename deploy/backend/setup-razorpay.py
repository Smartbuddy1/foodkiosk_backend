#!/usr/bin/env python3
"""Run only on the Food backend EC2. No real orders or debits are created."""
import argparse
import base64
import getpass
import hmac
import http.client
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import warnings
from pathlib import Path

HERE = Path(__file__).resolve().parent
SITE = "aaryainnovtech.com"
WEBHOOK = "/foodkiosk/api/payments/webhook"
KEYS = ("RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET")
FIELDS = ("PAYMENTS_ENABLED",) + KEYS
QR_LIST = "/v1/payments/qr_codes"
COUNT_HINT = "QR response mentions the count parameter."


class SetupError(Exception):
    pass


def read_field(contents, name):
    matches = re.findall(r"(?m)^[ \t]*(?:export[ \t]+)?" + name + r"[ \t]*=(.*)$", contents)
    if len(matches) > 1:
        raise SetupError("Duplicate setting for " + name)
    if not matches:
        return None
    value = matches[0].strip()
    if value.startswith(("'", '"')):
        if len(value) < 2 or value[-1] != value[0]:
            raise SetupError("Use a one-line value without a trailing comment for " + name)
        return value[1:-1]
    return re.split(r"\s+#", value, maxsplit=1)[0].rstrip()


def runtime_path():
    conf = HERE / ".env"
    configured = read_field(conf.read_text(), "FOOD_RUNTIME_ENV_FILE") if conf.exists() else None
    override = os.environ.get("FOOD_RUNTIME_ENV_FILE")
    if override and override != configured:
        raise SetupError("Set the explicit runtime path in deploy/backend/.env before running setup.")
    name = configured or "runtime.env"
    if "$" in name or name.startswith("~"):
        raise SetupError("Use a literal runtime file path in deploy/backend/.env.")
    target = HERE / name
    if target.is_symlink() or not target.is_file() or target.samefile(__file__):
        raise SetupError("Use the existing regular API runtime file. Check FOOD_RUNTIME_ENV_FILE.")
    return target.resolve()


def qr_bad_request_hint(response):
    # Only report fixed labels. Error descriptions can echo input or include
    # account details. Unreadable errors must not prevent the status check.
    try:
        payload = json.loads(response.read(8192))
    except (ValueError, TypeError, RecursionError, OSError, http.client.HTTPException):
        return ""
    error = payload.get("error") if isinstance(payload, dict) else None
    if not isinstance(error, dict):
        return ""
    detail = " ".join(error[k] for k in ("description", "reason")
                      if isinstance(error.get(k), str)).lower().replace("_", " ")
    if "authentication" in detail or ("invalid" in detail and ("api key" in detail or "api secret" in detail)):
        return "QR response mentions authentication."
    if "url was not found" in detail or "id provided does not exist" in detail:
        return "QR response reports a missing route or ID."
    if "kyc" in detail or ("not activated" in detail and "qr" not in detail):
        return "QR response mentions account activation or KYC."
    if any(term in detail for term in ("not enabled", "not activated", "not allowed", "not authorised",
                                       "not authorized", "access denied", "permission", "disabled")):
        return "QR response indicates an access or feature restriction."
    if error.get("field") == "count" or re.search(r"\bcount\b", detail):
        return COUNT_HINT
    if "trouble completing" in detail or error.get("code") == "SERVER_ERROR":
        return "QR response reports a service error. Retry later."
    return ""


def qr_denial(status, headers, hint=""):
    # Compare endpoint access with the same pair. Never read a payment body,
    # follow redirects, or persist credentials after a failed QR check.
    qr_status = f"QR API HTTP {status}."
    if hint:
        qr_status += " " + hint
    conn = http.client.HTTPSConnection("api.razorpay.com", timeout=12)
    try:
        conn.request("GET", "/v1/payments?count=1", headers=headers)
        payments = conn.getresponse().status
    except (OSError, http.client.HTTPException):
        return SetupError(f"{qr_status} Payments API check unavailable. No changes saved.")
    finally:
        conn.close()
    if payments == 200:
        return SetupError(f"Payments API OK (HTTP 200). {qr_status} "
                          "Ask Razorpay Support to check GET /v1/payments/qr_codes and Live UPI QR "
                          "access for this merchant. No changes saved.")
    if status == payments == 401:
        return SetupError("Razorpay returned HTTP 401 on both Payments and QR APIs. "
                          "Use the active Live Key ID and API Key Secret from the same key download. "
                          "Check merchant access restrictions if the pair is correct. No changes saved.")
    advice = ("Check the active Live Key ID and its API secret." if payments == 401 else
              "Check Live merchant activation and API access with Razorpay.")
    return SetupError(f"Payments API HTTP {payments}. {qr_status} {advice} No changes saved.")


def request(host, method, path, headers, body=None):
    # Direct HTTPS to the two expected hosts. Do not follow redirects or log bodies.
    conn = http.client.HTTPSConnection(host, timeout=12)
    try:
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        if host == "api.razorpay.com" and response.status in (400, 401, 403, 404):
            hint = qr_bad_request_hint(response) if response.status == 400 else ""
            # Razorpay also documents GET without the optional count filter.
            if hint == COUNT_HINT and method == "GET" and path == QR_LIST + "?count=1":
                print("Retrying the QR list once without the optional count parameter.")
                return request(host, method, QR_LIST, headers)
            raise qr_denial(response.status, headers, hint)
        if not 200 <= response.status < 300:
            raise SetupError(f"{host} returned HTTP {response.status}. Check the keys, QR access and API rollout.")
        payload = json.loads(response.read(256 * 1024))
        if not isinstance(payload, dict):
            raise SetupError("Unexpected service response.")
        return payload
    finally:
        conn.close()


def validate_live_id(key):
    if not key:
        raise SetupError("No Key ID received. Paste the Live Key ID at this prompt before pressing Enter.")
    if key.lower().startswith("rzp_test_"):
        raise SetupError("Test Key ID detected. Select Live mode in Dashboard > Account & Settings > API Keys.")
    if any(marker in key for marker in ("*", "•", "…", "...")):
        raise SetupError("Masked or truncated Key ID. Copy the full Live Key ID from API Keys.")
    if not key.startswith("rzp_live_"):
        raise SetupError("Missing rzp_live_ prefix. Copy the Key ID field, not a secret or Merchant ID.")
    if key.count("rzp_live_") > 1:
        raise SetupError("Multiple Live Key IDs detected. Paste the Key ID once and press Enter.")
    if key == "rzp_live_":
        raise SetupError("Only the prefix was received. Paste the complete Live Key ID.")
    if not re.fullmatch(r"rzp_live_[A-Za-z0-9_-]+", key):
        raise SetupError("Unexpected characters in the Key ID. Copy one ID without spaces or other fields.")


def read_live_id():
    # Normalize only the outer clipboard formatting of the ID. Never echo the
    # input, which may be a secret pasted into the wrong field.
    while True:
        raw = getpass.getpass("RAZORPAY_KEY_ID (hidden) ")
        key = re.sub(r"^[\s\ufeff\u200b]+|[\s\ufeff\u200b]+$", "", raw)
        key = re.sub(r"^(?:RAZORPAY_KEY_ID|KEY[ _]ID)\s*[:=]\s*", "", key, flags=re.I)
        if len(key) >= 2 and key[0] in ("'", '"') and key[-1] == key[0]:
            key = key[1:-1].strip()
        try:
            validate_live_id(key)
        except SetupError as err:
            print(str(err))
            continue
        print("Live Key ID format OK. Enter the matching API Key Secret next.")
        return key


def read_secret(name):
    while True:
        value = getpass.getpass(f"{name} (hidden) ")
        half = len(value) // 2
        if not value or value[:half] != value[half:]:
            return value
        # A deliberately repeated value is possible. Never shorten a credential.
        print(f"Possible double paste in {name}. Press Enter to re-enter it.")
        if getpass.getpass("To keep the entire value as entered, type KEEP (hidden) ") == "KEEP":
            return value


def validate_secret(name, value):
    if not value:
        raise SetupError(f"{name} was empty. Paste the value at its own prompt.")
    if (not value.isascii() or not value.isprintable() or value != value.strip()
            or "'" in value or "\\" in value):
        raise SetupError(f"{name} must be one line without outer spaces, apostrophes or backslashes.")


def selected_flow(contents):
    flow = read_field(contents, "RAZORPAY_FLOW")
    if flow is None:
        return "direct_qr"
    if flow not in ("direct_qr", "checkout_qr"):
        raise SetupError("RAZORPAY_FLOW must be direct_qr or checkout_qr.")
    return flow


def check_checkout_access(headers):
    # Read status only. Never create a live order or print customer details.
    for endpoint in ("orders", "payments"):
        conn = http.client.HTTPSConnection("api.razorpay.com", timeout=12)
        try:
            conn.request("GET", f"/v1/{endpoint}?count=1", headers=headers)
            status = conn.getresponse().status
        finally:
            conn.close()
        if status != 200:
            raise SetupError(f"Live {endpoint.title()} API HTTP {status}. Check merchant access. No changes saved.")
    print("Orders and Payments API access OK. Confirm the desktop UPI QR on a paired kiosk.")


def check_key_pair(key, secret, flow="direct_qr"):
    validate_live_id(key)
    validate_secret("RAZORPAY_KEY_SECRET", secret)
    if secret.startswith(("rzp_live_", "rzp_test_", "RAZORPAY_KEY_SECRET=", '"')) or "***" in secret:
        raise SetupError("Enter the original unmasked API Key Secret only. Omit quotes and field labels.")
    token = base64.b64encode((key + ":" + secret).encode()).decode()
    headers = {"Authorization": "Basic " + token, "Accept": "application/json"}
    if flow == "checkout_qr":
        return check_checkout_access(headers)
    reply = request("api.razorpay.com", "GET", QR_LIST + "?count=1", headers)
    if reply.get("entity") != "collection" or not isinstance(reply.get("items"), list):
        raise SetupError("Could not verify QR API read access.")


def check_webhook_secret(key, secret, webhook):
    validate_secret("RAZORPAY_WEBHOOK_SECRET", webhook)
    if webhook in (key, secret):
        raise SetupError("Use a separate webhook secret.")


def check_credentials(values, flow="direct_qr"):
    key, secret, webhook = (values.get(k) for k in KEYS)
    check_webhook_secret(key, secret, webhook)
    check_key_pair(key, secret, flow)


def render(contents, values, flow=None):
    lines = contents.splitlines(keepends=True)
    fields = {"PAYMENTS_ENABLED": "true", **{k: "'" + values[k] + "'" for k in KEYS}}
    if flow is not None:
        fields["RAZORPAY_FLOW"] = flow
    for name, literal in fields.items():
        read_field(contents, name)
        line = name + "=" + literal + "\n"
        for i, current in enumerate(lines):
            if re.match(r"^[ \t]*(?:export[ \t]+)?" + name + r"[ \t]*=", current):
                lines[i] = line
                break
        else:
            if lines and not lines[-1].endswith("\n"):
                lines[-1] += "\n"
            lines.append(line)
    return "".join(lines)


def install(target, before, after):
    if target.read_bytes() != before:
        raise SetupError("Runtime file changed during setup. Retry with the current file.")
    if before == after:
        print("Configuration already matches.")
        return
    backup_dir = Path.home() / ".local/state/food-kiosk"
    backup_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=backup_dir, prefix="runtime-before-", delete=False) as backup:
        backup.write(before)
        backup.flush()
        os.fsync(backup.fileno())
    print("Protected rollback copy:", backup.name)
    original = target.stat()
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".env.food-", delete=False) as tmp:
        temp = Path(tmp.name)
        try:
            if hasattr(os, "fchown") and os.geteuid() == 0:
                os.fchown(tmp.fileno(), original.st_uid, original.st_gid)
            tmp.write(after)
            tmp.flush()
            os.fsync(tmp.fileno())
            tmp.close()
            os.replace(temp, target)
        finally:
            if temp.exists():
                temp.unlink()


def edit_runtime(target, before, contents):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise SetupError("Open a private interactive terminal to edit the backend environment.")
    nano = shutil.which("nano")
    if not nano:
        raise SetupError("Install nano on the backend EC2, then run edit again.")

    # Work on the full environment in a private editor buffer. Only a saved
    # change replaces the single Compose runtime file. Exit without saving to cancel.
    missing = [k for k in FIELDS if not re.search(r"(?m)^[ \t]*(?:export[ \t]+)?" + k + r"[ \t]*=", contents)]
    if missing:
        # Existing deployments with credentials and no flag default to enabled.
        default = "true" if all(read_field(contents, k) for k in KEYS) else "false"
        contents = contents.rstrip("\r\n") + "\n\n# Razorpay for the installed Food kiosk\n"
        for name in missing:
            contents += name + "=" + (default if name == "PAYMENTS_ENABLED" else "") + "\n"
    initial = contents.encode()
    with tempfile.TemporaryDirectory(prefix=".food-edit-", dir=Path.home()) as folder:
        buffer = Path(folder) / "runtime.env"
        buffer.write_bytes(initial)
        print("Private editor shows all backend secrets. Save with Ctrl+O, Enter, Ctrl+X.", flush=True)
        if subprocess.run([nano, "-I", "-R", "-w", str(buffer)]).returncode:
            raise SetupError("Editor stopped. The backend environment is unchanged.")
        edited = buffer.read_bytes()
    if edited == initial:
        print("No edits saved. The backend environment is unchanged.")
        return
    updated = edited.decode("utf-8")
    for name in ("DATABASE_URL", "JWT_SECRET"):
        if not read_field(updated, name):
            raise SetupError("Missing " + name + ". The backend environment is unchanged.")
    flow = selected_flow(updated)
    flag = read_field(updated, "PAYMENTS_ENABLED")
    keys = {k: read_field(updated, k) for k in KEYS}
    if flag not in ("true", "false"):
        raise SetupError("Keep a single PAYMENTS_ENABLED=true or PAYMENTS_ENABLED=false line.")
    if flag == "true":
        if read_field(contents, "PAYMENTS_ENABLED") != "true":
            raise SetupError("Keep PAYMENTS_ENABLED=false during setup. Run enable after saving the keys.")
        if flow != selected_flow(contents) or any(keys[k] != read_field(contents, k) for k in KEYS):
            # A later restart must never load unverified replacement keys in live mode.
            return enable_from_runtime(target, before, updated)
    install(target, before, edited)
    print("Saved the backend environment. Run python3 setup-razorpay.py enable to check and enable payments.")


def review_saved_paste(name, value):
    # The operator compares lengths with their original. Never print a key or
    # try alternate values at the gateway. Only an explicit choice can shorten it.
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise SetupError("Review repeated values in a private interactive terminal.")
    half = len(value) // 2
    print(f"{name} has two identical halves. Compare with your original.")
    print(f"1 = keep one copy ({half} characters). 2 = keep the full value ({len(value)} characters).")
    choice = input("Type 1 or 2 only. Press Enter to cancel. Never paste a key here. ").strip()
    if choice == "1":
        return value[:half]
    if choice == "2":
        return value
    raise SetupError("Review cancelled. No changes saved.")


def enable_from_runtime(target, before, contents, review_paste=False, flow=None):
    values = {name: read_field(contents, name) for name in KEYS}
    other_secrets = {read_field(contents, k) for k in ("DATABASE_URL", "JWT_SECRET", "REDIS_URL")}
    for name, value in values.items():
        if not value:
            raise SetupError(f"Fill {name} in the backend runtime file, then retry enable.")
        half = len(value) // 2
        if value[:half] == value[half:]:
            if not review_paste:
                raise SetupError(f"Possible double paste in {name}. Check the file or run "
                                 "python3 setup-razorpay.py enable --review-paste.")
            values[name] = review_saved_paste(name, value)
        if value in other_secrets or values[name] in other_secrets:
            raise SetupError(f"Use a separate Razorpay value for {name}.")
    after = render(contents, values, flow).encode()
    mode = flow or selected_flow(contents)
    print(f"Checking Live API access for {mode} with the saved backend credentials.")
    check_credentials(values, mode)
    install(target, before, after)
    print(f"PAYMENTS_ENABLED=true saved for {mode}. Recreate the API container, then run verify.")


def verify(values, flow="direct_qr"):
    health = request(SITE, "GET", "/foodkiosk/api/health", {"Cache-Control": "no-cache"})
    if not (health.get("ok") and health.get("service") == "food-kiosk-api" and
            health.get("paymentsEnabled") is True and health.get("paymentMode") == "live"):
        raise SetupError("The public Food API has not reported live mode. Check deployment and proxy routing.")
    if health.get("paymentFlow", "direct_qr") != flow:
        raise SetupError("The public API is using a different payment flow. Check the backend deployment.")
    nonce = secrets.token_hex(16)
    body = json.dumps({"event": "food_kiosk.setup_check", "nonce": nonce}, separators=(",", ":")).encode()
    signature = hmac.new(values["RAZORPAY_WEBHOOK_SECRET"].encode(), body, "sha256").hexdigest()
    answer = request(SITE, "POST", WEBHOOK,
                     {"Content-Type": "application/json", "X-Razorpay-Signature": signature}, body)
    if answer.get("verified") is not True or answer.get("nonce") != nonce:
        raise SetupError("The public webhook did not confirm the signed setup check.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["edit", "enable", "configure", "verify"],
                        help="edit the full backend env, enable from saved values, configure with hidden prompts, or verify")
    parser.add_argument("--review-paste", action="store_true",
                        help="with enable, review identical halves by length without displaying any secrets")
    parser.add_argument("--flow", choices=["direct_qr", "checkout_qr"],
                        help="with enable, use direct QR Codes or kiosk-side Standard Checkout UPI QR")
    args = parser.parse_args()
    if args.flow and args.action != "enable":
        parser.error("--flow is only available with enable")
    if args.review_paste and args.action != "enable":
        parser.error("--review-paste is only available with enable")
    os.umask(0o077)
    target = runtime_path()
    before = target.read_bytes()
    contents = before.decode("utf-8")
    if not read_field(contents, "DATABASE_URL") or not read_field(contents, "JWT_SECRET"):
        raise SetupError("Select the existing API runtime file, not a template.")
    print("Backend runtime file:", target)
    if args.action == "edit":
        return edit_runtime(target, before, contents)
    if args.action == "enable":
        return enable_from_runtime(target, before, contents, review_paste=args.review_paste, flow=args.flow)
    if args.action == "verify":
        if read_field(contents, "PAYMENTS_ENABLED") != "true":
            raise SetupError("Payments are disabled in the runtime file.")
        values = {name: read_field(contents, name) for name in KEYS}
        flow = selected_flow(contents)
        check_credentials(values, flow)
        verify(values, flow)
        print(f"PASS. {flow} API access, live API mode and signed webhook route verified.")
        print("Confirm actual event delivery with a controlled order on the paired kiosk.")
        return
    if not sys.stdin.isatty():
        raise SetupError("Use an interactive terminal. Do not put credentials in command arguments.")
    warnings.simplefilter("error", getpass.GetPassWarning)
    flow = selected_flow(contents)
    print("One Live merchant account for every restaurant. No secrets go to Windows.")
    print("Webhook URL https://" + SITE + WEBHOOK)
    print("Paste once per prompt and press Enter. Hidden input shows no characters or dots.")
    key = read_live_id()
    secret = read_secret("RAZORPAY_KEY_SECRET")
    print(f"Checking Live API access for {flow}.")
    check_key_pair(key, secret, flow)
    print("API read access passed. Enter your separate webhook secret.")
    webhook = read_secret("RAZORPAY_WEBHOOK_SECRET")
    check_webhook_secret(key, secret, webhook)
    if getpass.getpass("Repeat webhook secret (hidden) ") != webhook:
        raise SetupError("Webhook secrets do not match.")
    after = render(contents, dict(zip(KEYS, (key, secret, webhook)))).encode()
    install(target, before, after)
    print("Configuration saved. Recreate the API container, then run verify.")


if __name__ == "__main__":
    try:
        main()
    except SetupError as err:
        sys.exit(str(err))
    except (OSError, http.client.HTTPException, ValueError, EOFError, getpass.GetPassWarning, KeyboardInterrupt):
        sys.exit("Setup stopped. Check file access, terminal, HTTPS connectivity and response format.")
