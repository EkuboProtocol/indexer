import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) =>
  readFileSync(join(import.meta.dir, "..", path), "utf8");
const spec = read(".do/app.yaml");

test("never turns certificate verification off", () => {
  expect(spec).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
});

test("points PG_SSL_ROOT_CERT at a CA the image ships", () => {
  const { envs } = Bun.YAML.parse(spec) as {
    envs: { key: string; value?: string }[];
  };
  const path = envs.find((e) => e.key === "PG_SSL_ROOT_CERT")?.value;
  expect(path).toStartWith("/app/certs/");
  expect(read(path!.slice("/app/".length))).toContain(
    "-----BEGIN CERTIFICATE-----",
  );
  expect(read("Dockerfile")).toContain("COPY certs ./certs");
});
