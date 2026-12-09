import { readFileSync } from "node:fs";
import { Schema } from "effect";
import { valid } from "semver";

const Version = Schema.String.check(Schema.makeFilter((value) => valid(value) !== null));
const Name = Schema.Literals(["@otp-router/client", "@otp-router/testing"]);

// Run in the package directory: the packed tarball must match its manifest name and version.
const manifest = Schema.decodeUnknownSync(Schema.Struct({ name: Name, version: Version }))(
  JSON.parse(readFileSync("package.json", "utf8")),
);
const tarball = `${manifest.name.slice(1).replace("/", "-")}-${manifest.version}.tgz`;
const Pack = Schema.Record(
  Schema.String,
  Schema.Struct({
    name: Name,
    version: Version,
    filename: Schema.String,
    integrity: Schema.String.check(Schema.isPattern(/^sha512-[A-Za-z0-9+/]+={0,2}$/)),
  }),
);
const path = Schema.decodeUnknownSync(Schema.NonEmptyString)(process.argv[2]);
const packed = Schema.decodeUnknownSync(Pack)(JSON.parse(readFileSync(path, "utf8")))[
  manifest.name
];
if (packed?.name !== manifest.name) {
  throw new Error("Packed package name does not match its manifest");
}
if (packed.version !== manifest.version) {
  throw new Error("Packed package version does not match its manifest");
}
if (packed.filename !== tarball) {
  throw new Error("Unexpected package tarball filename");
}
