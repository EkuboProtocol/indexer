import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import postgres from "postgres";
import { PG_SSL_ROOT_CERT, postgresTls } from "./pgTls";

const ROOT = join(import.meta.dir, "../..");
const SSL_REQUEST_CODE = 80877103;

describe("postgresTls", () => {
  it("leaves the connection string in charge outside production", () => {
    expect(postgresTls({})).toBeUndefined();
    expect(postgresTls({ NODE_ENV: "development" })).toBeUndefined();
  });

  it("refuses to run unverified in production", () => {
    for (const value of [undefined, "", "  "]) {
      expect(() =>
        postgresTls({ NODE_ENV: "PRODUCTION", [PG_SSL_ROOT_CERT]: value }),
      ).toThrow(`Missing ${PG_SSL_ROOT_CERT}`);
    }
  });

  it("fails on a missing CA file instead of connecting unverified", () => {
    expect(() =>
      postgresTls({ [PG_SSL_ROOT_CERT]: join(ROOT, "certs/missing.crt") }),
    ).toThrow();
  });
});

describe("production app spec", () => {
  const spec = Bun.YAML.parse(
    readFileSync(join(ROOT, ".do/app.yaml"), "utf8"),
  ) as { envs: { key: string; value?: string }[] };

  it("never turns certificate verification off", () => {
    expect(readFileSync(join(ROOT, ".do/app.yaml"), "utf8")).not.toContain(
      "NODE_TLS_REJECT_UNAUTHORIZED",
    );
  });

  it("points PG_SSL_ROOT_CERT at a CA the image ships", () => {
    const value = spec.envs.find((e) => e.key === PG_SSL_ROOT_CERT)?.value;
    expect(value).toStartWith("/app/certs/");
    const local = join(ROOT, value!.slice("/app/".length));
    expect(existsSync(local)).toBe(true);
    expect(readFileSync(join(ROOT, "Dockerfile"), "utf8")).toContain(
      "COPY certs ./certs",
    );
    expect(postgresTls({ [PG_SSL_ROOT_CERT]: local })?.ca).toContain(
      "-----BEGIN CERTIFICATE-----",
    );
  });
});

const FAKE_SERVER_MESSAGE = "fake server reached over TLS";

function fatalError(message: string): Buffer {
  const fields = Buffer.from(`SFATAL\0VFATAL\0C28000\0M${message}\0\0`, "utf8");
  const header = Buffer.alloc(5);
  header.write("E", 0);
  header.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([header, fields]);
}

/**
 * A server that accepts the Postgres SSLRequest and completes a TLS handshake
 * with the given certificate, counting the handshakes that finish, then
 * rejects the login. The point is only whether the client agreed to talk to
 * it.
 */
function fakeTlsPostgres(key: string, cert: string) {
  const state = { handshakes: 0 };
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (buf) => {
      if (buf.length < 8 || buf.readInt32BE(4) !== SSL_REQUEST_CODE) {
        socket.destroy();
        return;
      }
      socket.write("S");
      const secure = new tls.TLSSocket(socket, { isServer: true, key, cert });
      secure.on("error", () => {});
      secure.on("secure", () => {
        state.handshakes++;
      });
      // Answer the startup message with a FATAL error, so the client stops
      // instead of reconnecting.
      secure.once("data", () => secure.end(fatalError(FAKE_SERVER_MESSAGE)));
    });
  });
  return { server, state };
}

/** Runs openssl with space-separated arguments (none of them contain spaces). */
function openssl(dir: string, args: string) {
  const result = Bun.spawnSync(["openssl", ...args.split(" ")], { cwd: dir });
  if (result.exitCode !== 0) {
    throw new Error(`openssl ${args} failed: ${result.stderr.toString()}`);
  }
}

/** A throwaway CA, and a leaf it signs for the given subjectAltName. */
function makeCa(dir: string, name: string) {
  openssl(
    dir,
    `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ${name}.key -out ${name}.crt -days 1 -subj /CN=${name}`,
  );
  return join(dir, `${name}.crt`);
}

function makeLeaf(dir: string, ca: string, name: string, san: string) {
  writeFileSync(join(dir, `${name}.ext`), `subjectAltName=${san}\n`);
  openssl(
    dir,
    `req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ${name}.key -out ${name}.csr -subj /CN=${name}`,
  );
  openssl(
    dir,
    `x509 -req -in ${name}.csr -CA ${ca}.crt -CAkey ${ca}.key -CAcreateserial -out ${name}.crt -days 1 -extfile ${name}.ext`,
  );
  return {
    key: readFileSync(join(dir, `${name}.key`), "utf8"),
    cert: readFileSync(join(dir, `${name}.crt`), "utf8"),
  };
}

describe("database connections verify the server certificate", () => {
  let dir: string;
  let trustedCa: string;
  let otherCa: string;
  const servers: net.Server[] = [];
  const ports: Record<"good" | "wrongHost", number> = { good: 0, wrongHost: 0 };
  const states: Record<"good" | "wrongHost", { handshakes: number }> = {
    good: { handshakes: 0 },
    wrongHost: { handshakes: 0 },
  };

  async function listen(kind: "good" | "wrongHost", key: string, cert: string) {
    const { server, state } = fakeTlsPostgres(key, cert);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    servers.push(server);
    ports[kind] = (server.address() as net.AddressInfo).port;
    states[kind] = state;
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "pg-tls-"));
    trustedCa = makeCa(dir, "trusted-ca");
    otherCa = makeCa(dir, "other-ca");
    const good = makeLeaf(dir, "trusted-ca", "good", "IP:127.0.0.1");
    const wrongHost = makeLeaf(
      dir,
      "trusted-ca",
      "wrong-host",
      "DNS:db.example",
    );
    await listen("good", good.key, good.cert);
    await listen("wrongHost", wrongHost.key, wrongHost.cert);
  });

  afterAll(() => {
    for (const server of servers) server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // `sslmode=require` is what the DigitalOcean connection strings carry; the
  // TLS options must override it.
  const url = (port: number) =>
    `postgres://user:pass@127.0.0.1:${port}/db?sslmode=require`;

  async function viaPostgresJs(port: number, ca: string) {
    const sql = postgres(url(port), {
      ssl: postgresTls({ [PG_SSL_ROOT_CERT]: ca }),
      max: 1,
      connect_timeout: 5,
      onnotice: () => {},
    });
    try {
      await sql`SELECT 1`;
      return "connected";
    } catch (error) {
      return String((error as Error).message ?? error);
    } finally {
      await sql.end({ timeout: 0 });
    }
  }

  async function viaBunSql(port: number, ca: string) {
    const sql = new SQL(url(port), {
      tls: postgresTls({ [PG_SSL_ROOT_CERT]: ca }),
      max: 1,
      connectionTimeout: 5,
    });
    try {
      await sql`SELECT 1`;
      return "connected";
    } catch (error) {
      return String((error as Error).message ?? error);
    } finally {
      await sql.close({ timeout: 0 });
    }
  }

  for (const [client, connect] of [
    ["postgres.js", viaPostgresJs],
    ["Bun SQL", viaBunSql],
  ] as const) {
    it(`${client} rejects a server signed by another CA`, async () => {
      const before = states.good.handshakes;
      const message = await connect(ports.good, otherCa);
      expect(message).not.toBe("connected");
      expect(message).toMatch(/certificate|verify|self.signed/i);
      expect(states.good.handshakes).toBe(before);
    });

    it(`${client} rejects a certificate for another host`, async () => {
      const before = states.wrongHost.handshakes;
      const message = await connect(ports.wrongHost, trustedCa);
      expect(message).not.toBe("connected");
      expect(message).toMatch(/altname|host|IP|match/i);
      expect(states.wrongHost.handshakes).toBe(before);
    });

    it(`${client} completes the handshake with the trusted CA`, async () => {
      const before = states.good.handshakes;
      const message = await connect(ports.good, trustedCa);
      expect(message).toContain(FAKE_SERVER_MESSAGE);
      expect(states.good.handshakes).toBe(before + 1);
    });
  }
});
