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
import sys
import tempfile
import warnings
from pathlib import Path

HERE = Path(__file__).resolve().parent
SITE = "aaryainnovtech.com"
WEBHOOK = "/foodkiosk/api/payments/webhook"
KEYS = ("RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET")
FIELDS = ("PAYMENTS_ENABLED",) + KEYS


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


def request(host, method, path, headers, body=None):
    # Direct HTTPS to the two expected hosts. Do not follow redirects or log bodies.
    conn = http.client.HTTPSConnection(host, timeout=12)
    try:
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        if host == "api.razorpay.com" and response.status == 401:
            raise SetupError("Razorpay returned HTTP 401. Check the Live Key ID and its matching API Key Secret.")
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


def check_credentials(values):
    key, secret, webhook = (values.get(k) for k in KEYS)
    validate_live_id(key)
    for value in (secret, webhook):
        if not value or not value.isascii() or not value.isprintable() or value != value.strip() or "'" in value or "\\" in value:
            raise SetupError("Use nonempty single-line secrets without apostrophes or backslashes.")
    if webhook in (key, secret):
        raise SetupError("Use a separate webhook secret.")
    token = base64.b64encode((key + ":" + secret).encode()).decode()
    reply = request("api.razorpay.com", "GET", "/v1/payments/qr_codes?count=1",
                    {"Authorization": "Basic " + token, "Accept": "application/json"})
    if reply.get("entity") != "collection" or not isinstance(reply.get("items"), list):
        raise SetupError("Could not verify QR API read access.")


def render(contents, values):
    lines = contents.splitlines(keepends=True)
    for name in FIELDS:
        read_field(contents, name)
        line = name + "=" + ("true" if name == "PAYMENTS_ENABLED" else "'" + values[name] + "'") + "\n"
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


def verify(values):
    health = request(SITE, "GET", "/foodkiosk/api/health", {"Cache-Control": "no-cache"})
    if not (health.get("ok") and health.get("service") == "food-kiosk-api" and
            health.get("paymentsEnabled") is True and health.get("paymentMode") == "live"):
        raise SetupError("The public Food API has not reported live mode. Check deployment and proxy routing.")
    nonce = secrets.token_hex(16)
    body = json.dumps({"event": "food_kiosk.setup_check", "nonce": nonce}, separators=(",", ":")).encode()
    signature = hmac.new(values["RAZORPAY_WEBHOOK_SECRET"].encode(), body, "sha256").hexdigest()
    answer = request(SITE, "POST", WEBHOOK,
                     {"Content-Type": "application/json", "X-Razorpay-Signature": signature}, body)
    if answer.get("verified") is not True or answer.get("nonce") != nonce:
        raise SetupError("The public webhook did not confirm the signed setup check.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["configure", "verify"])
    args = parser.parse_args()
    os.umask(0o077)
    target = runtime_path()
    before = target.read_bytes()
    contents = before.decode("utf-8")
    if not read_field(contents, "DATABASE_URL") or not read_field(contents, "JWT_SECRET"):
        raise SetupError("Select the existing API runtime file, not a template.")
    print("Backend runtime file:", target)
    if args.action == "verify":
        if read_field(contents, "PAYMENTS_ENABLED") != "true":
            raise SetupError("Payments are disabled in the runtime file.")
        values = {name: read_field(contents, name) for name in KEYS}
        check_credentials(values)
        verify(values)
        print("PASS. QR API read access, live API mode and signed webhook route verified.")
        print("Confirm actual event delivery with a controlled order on the paired kiosk.")
        return
    if not sys.stdin.isatty():
        raise SetupError("Use an interactive terminal. Do not put credentials in command arguments.")
    warnings.simplefilter("error", getpass.GetPassWarning)
    print("One Live merchant account for every restaurant. No credentials go to Windows.")
    print("Webhook URL https://" + SITE + WEBHOOK)
    values = {KEYS[0]: read_live_id()}
    for name in KEYS[1:]:
        values[name] = getpass.getpass(name + " (hidden) ")
    if getpass.getpass("Repeat webhook secret (hidden) ") != values[KEYS[2]]:
        raise SetupError("Webhook secrets do not match.")
    after = render(contents, values)
    check_credentials(values)
    install(target, before, after.encode())
    print("QR API read access passed. Recreate the API container, then run verify.")


if __name__ == "__main__":
    try:
        main()
    except SetupError as err:
        sys.exit(str(err))
    except (OSError, http.client.HTTPException, ValueError, EOFError, getpass.GetPassWarning, KeyboardInterrupt):
        sys.exit("Setup stopped. Check file access, terminal, HTTPS connectivity and response format.")
