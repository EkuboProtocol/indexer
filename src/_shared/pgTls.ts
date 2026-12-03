import { readFileSync } from "node:fs";
import { isProduction } from "../config";

/**
 * Path to the PEM CA certificate that signs the Postgres server's certificate.
 * Production points it at the DigitalOcean cluster CA shipped in the image
 * (`certs/`, set in `.do/app.yaml`).
 */
export const PG_SSL_ROOT_CERT = "PG_SSL_ROOT_CERT";

export interface PostgresTls {
  ca: string;
  rejectUnauthorized: true;
}

/**
 * TLS options that make a Postgres client verify the server's certificate
 * chain against `PG_SSL_ROOT_CERT` and its host name against the connection
 * host, the same as libpq's `sslmode=verify-full`. Pass the result as `ssl`
 * to `postgres()` or as `tls` to Bun's `SQL`; both take precedence over the
 * connection string's `sslmode`.
 *
 * This matters because the DigitalOcean connection strings say
 * `sslmode=require`, which encrypts without checking who answered: a spoofed
 * server could ask for the password in cleartext.
 *
 * Unset outside production returns `undefined`, leaving the connection
 * string in charge, so local databases without TLS keep working. Unset in
 * production throws, so a spec that loses the variable stops the worker
 * instead of silently connecting unverified.
 */
export function postgresTls(
  env: NodeJS.ProcessEnv = process.env,
): PostgresTls | undefined {
  const path = env[PG_SSL_ROOT_CERT]?.trim();
  if (!path) {
    if (isProduction(env)) {
      throw new Error(
        `Missing ${PG_SSL_ROOT_CERT}: in production the database certificate must be verified against the cluster CA`,
      );
    }
    return undefined;
  }
  return { ca: readFileSync(path, "utf8"), rejectUnauthorized: true };
}
