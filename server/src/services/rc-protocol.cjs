// Food Agent application-v1. Keep this immutable in both installer and API.
const { createHash, createPublicKey, verify } = require("node:crypto");
const publicKey = createPublicKey({
  key: Buffer.from(
    "MCowBQYDK2VwAyEAjzkQiU34NjZr9UfcqRA26LcU712vy9KI/aXXDkKWM7Y=",
    "base64",
  ),
  format: "der",
  type: "spki",
});
const format = "food-kiosk/windows-x64/application-v1";
const baseline = "1.2.3-rc.1";
const names = [
  "main.cjs",
  "preload.cjs",
  "printer.cjs",
  "operator.cjs",
  "exit-guard.cjs",
  "exit-preload.cjs",
  "exit.html",
  "exit.js",
  "setup.cjs",
  "setup-preload.cjs",
  "setup.html",
  "setup.js",
];
const maxBytes = 512 * 1024;
function check(ok) {
  if (!ok) throw new Error("Invalid or incompatible Food RC release");
}
function exact(object, keys) {
  check(
    !!object &&
      typeof object === "object" &&
      !Array.isArray(object) &&
      Object.keys(object).length === keys.length &&
      keys.every((name) => Object.hasOwn(object, name)),
  );
}
function digest(files) {
  exact(files, names);
  const hash = createHash("sha256");
  for (const name of names) {
    const file = files[name];
    check(typeof file === "string" && file.length > 0 && !file.includes("\0"));
    hash.update(name).update("\0").update(file).update("\0");
  }
  return hash.digest("hex");
}
function nextVersion(from) {
  check(typeof from === "string" && /^1\.2\.3-rc\.[1-9]\d{0,5}$/.test(from));
  const n = Number(from.split(".").at(-1)) + 1;
  check(n < 1000000);
  return "1.2.3-rc." + n;
}
function signingData(file) {
  check(file.format === format && nextVersion(file.from) === file.version);
  check(
    typeof file.baseHash === "string" && /^[a-f0-9]{64}$/.test(file.baseHash),
  );
  check(
    typeof file.notes === "string" &&
      file.notes.trim() &&
      file.notes.length <= 400,
  );
  return Buffer.from(
    JSON.stringify([
      format,
      file.from,
      file.version,
      file.baseHash,
      digest(file.files),
      file.notes,
    ]),
  );
}
function validate(file) {
  exact(file, [
    "format",
    "from",
    "version",
    "baseHash",
    "files",
    "notes",
    "signature",
  ]);
  check(Buffer.byteLength(JSON.stringify(file)) <= maxBytes);
  check(
    typeof file.signature === "string" &&
      /^[A-Za-z0-9+/]{86}==$/.test(file.signature),
  );
  const bytes = Buffer.from(file.signature, "base64");
  check(
    bytes.toString("base64") === file.signature &&
      verify(null, signingData(file), publicKey, bytes),
  );
  return {
    from: file.from,
    version: file.version,
    baseHash: file.baseHash,
    hash: digest(file.files),
    notes: file.notes,
  };
}
module.exports = {
  names,
  format,
  baseline,
  maxBytes,
  digest,
  nextVersion,
  signingData,
  validate,
};
