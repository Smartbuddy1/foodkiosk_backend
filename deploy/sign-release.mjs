// Run on the release workstation after publishing the signed Windows build.
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const [, , file, version] = process.argv;
if (!file || !/^\d+\.\d+\.\d+$/.test(version))
  throw new Error("Usage: node deploy/sign-release.mjs private.pem x.y.z");
const key = createPrivateKey(readFileSync(file));
if (key.asymmetricKeyType !== "ed25519")
  throw new Error("Use an Ed25519 signing key");
const signature = sign(
  null,
  Buffer.from("food-kiosk:" + version),
  key,
).toString("base64");
writeFileSync(
  "food-" + version + ".foodrelease",
  JSON.stringify({ version, signature }),
  { flag: "wx" },
);
console.log(
  "FOOD_RELEASE_PUBLIC_KEY=" +
    createPublicKey(key)
      .export({ type: "spki", format: "der" })
      .toString("base64"),
);
