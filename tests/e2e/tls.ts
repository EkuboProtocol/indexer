/** PostgreSQL servers that complete a TLS handshake and then refuse the login. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

const REFUSAL = "reached the server over TLS";

function fatalError(message: string): Buffer {
  const fields = Buffer.from(`SFATAL\0VFATAL\0C28000\0M${message}\0\0`);
  const header = Buffer.alloc(5);
  header.write("E", 0);
  header.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([header, fields]);
}

async function serve(key: string, cert: string) {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      // The client asked for TLS first; "S" accepts.
      socket.write("S");
      const secure = new tls.TLSSocket(socket, { isServer: true, key, cert });
      secure.on("error", () => {});
      secure.once("data", () => secure.end(fatalError(REFUSAL)));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as net.AddressInfo;
  // DigitalOcean's connection strings carry `sslmode=require`, which alone
  // would accept any certificate.
  const url = `postgres://user:pass@127.0.0.1:${port}/db?sslmode=require`;
  return { url, close: () => server.close() };
}

/** Runs openssl with arguments that contain no spaces. */
function openssl(dir: string, args: string) {
  const run = Bun.spawnSync(["openssl", ...args.split(" ")], { cwd: dir });
  if (run.exitCode !== 0) throw new Error(String(run.stderr));
}

const NEW_KEY = "-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes";

function authority(dir: string, name: string): string {
  openssl(
    dir,
    `req -x509 ${NEW_KEY} -keyout ${name}.key -out ${name}.crt -days 1 -subj /CN=${name}`,
  );
  return join(dir, `${name}.crt`);
}

function certificate(dir: string, ca: string, name: string, host: string) {
  writeFileSync(join(dir, `${name}.ext`), `subjectAltName=${host}\n`);
  openssl(
    dir,
    `req ${NEW_KEY} -keyout ${name}.key -out ${name}.csr -subj /CN=${name}`,
  );
  openssl(
    dir,
    `x509 -req -in ${name}.csr -CA ${ca}.crt -CAkey ${ca}.key -CAcreateserial -out ${name}.crt -days 1 -extfile ${name}.ext`,
  );
  const read = (extension: string) =>
    readFileSync(join(dir, `${name}.${extension}`), "utf8");
  return [read("key"), read("crt")] as const;
}

/**
 * Checks that `connect` reaches only a server whose certificate the given CA
 * signed for the address in the URL. It gets the URL and the CA file and
 * returns what the client printed.
 */
export async function checkCertificates(
  connect: (url: string, ca: string) => Promise<string>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pg-tls-"));
  const trusted = authority(dir, "trusted");
  const other = authority(dir, "other");
  const good = await serve(
    ...certificate(dir, "trusted", "good", "IP:127.0.0.1"),
  );
  const wrongHost = await serve(
    ...certificate(dir, "trusted", "wrong", "DNS:db.example"),
  );
  try {
    const cases = [
      ["the trusted CA", good.url, trusted, true],
      ["another CA", good.url, other, false],
      ["another host", wrongHost.url, trusted, false],
    ] as const;
    for (const [name, url, ca, expected] of cases) {
      const output = await connect(url, ca);
      if (output.includes(REFUSAL) !== expected)
        throw new Error(
          `A certificate for ${name} was ${expected ? "refused" : "accepted"}: ${output}`,
        );
    }
  } finally {
    good.close();
    wrongHost.close();
    rmSync(dir, { recursive: true });
  }
}
