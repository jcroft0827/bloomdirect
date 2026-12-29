import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Execute the real POS entry points with mocked DNS/transport clients. No
// network, real credentials, uploads or provider packages are needed.
const security = new URL("../src/lib/security-network-destination.ts", import.meta.url).href;
const mock = source => "data:text/javascript," + encodeURIComponent(source);
const dns = mock(`
  export async function lookup(hostname, options) {
    const state = globalThis.__bloomPosTransportMock;
    state.resolutions.push({ hostname, options });
    return state.answers;
  }
`);
const sftp = mock(`
  export default class SftpClient {
    async connect(options) { globalThis.__bloomPosTransportMock.calls.push({ kind: "sftp-connect", options }); }
    async exists() { return true; }
    async list() { return []; }
    async put(payload, destination) { globalThis.__bloomPosTransportMock.calls.push({ kind: "sftp-put", payload: payload.toString(), destination }); }
    async end() {}
  }
`);
const ftp = mock(`
  export class Client {
    constructor(timeout, options) {
      this.ftp = {};
      globalThis.__bloomPosTransportMock.calls.push({kind: "ftp-construct", timeout, options});
    }
    async access(options) { globalThis.__bloomPosTransportMock.calls.push({kind: "ftp-access", options}); }
    async cd(folder) { globalThis.__bloomPosTransportMock.calls.push({kind: "ftp-cd", folder}); }
    async uploadFrom(stream, filename) {
      const parts = [];
      for await (const part of stream) parts.push(part);
      globalThis.__bloomPosTransportMock.calls.push({kind: "ftp-upload", filename, payload: parts.join("")});
    }
    close() {}
  }
`);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/lib/security-network-destination") {
      return nextResolve(security, context);
    }
    if (specifier === "node:dns/promises" && context.parentURL === security) {
      return { url: dns, shortCircuit: true };
    }
    if (specifier === "ssh2-sftp-client") return { url: sftp, shortCircuit: true };
    if (specifier === "basic-ftp") return { url: ftp, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { testPosTransportConnection, sendPosPayload } = await import("../src/lib/bloom-websites/pos/transport/sendPosPayload.ts");

function fixture(protocol) {
  return {
    protocol, host: "pos.example.com",
    port: protocol === "sftp" ? 22 : protocol === "ftps" ? 990 : 21,
    folder: "/incoming", username: "local-fixture", password: "not-a-real-password",
  };
}

async function withMock(answers, fn) {
  const oldNodeEnv = process.env.NODE_ENV;
  const oldVercelEnv = process.env.VERCEL_ENV;
  process.env.NODE_ENV = "production";
  process.env.VERCEL_ENV = "production";
  const state = { answers, resolutions: [], calls: [] };
  globalThis.__bloomPosTransportMock = state;
  try {
    return await fn(state);
  } finally {
    delete globalThis.__bloomPosTransportMock;
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv;
    if (oldVercelEnv === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = oldVercelEnv;
  }
}

const answers = [
  { address: "2606:4700:4700::1111", family: 6 },
  { address: "8.8.8.8", family: 4 },
];
for (const protocol of ["sftp", "ftp", "ftps"]) {
  test(`${protocol} connection test and upload both use pinned address, with unchanged payload`, async () => {
    await withMock(answers, async state => {
      const config = fixture(protocol);
      const result = await testPosTransportConnection(config);
      assert.equal(result.success, true);
      const upload = await sendPosPayload({ config, filename: "fixture.xml", payload: "<fixture />" });
      assert.equal(upload.remotePath, "/incoming/fixture.xml");
      assert.equal(state.resolutions.length, 2, "one resolution per operation");
      assert.ok(state.resolutions.every(call => call.hostname === config.host));
      if (protocol === "sftp") {
        const connections = state.calls.filter(call => call.kind === "sftp-connect");
        assert.equal(connections.length, 2);
        assert.ok(connections.every(call => call.options.host === "8.8.8.8" && call.options.port === 22));
        assert.equal(state.calls.find(call => call.kind === "sftp-put").payload, "<fixture />");
        assert.equal(state.calls.find(call => call.kind === "sftp-put").destination, "/incoming/fixture.xml");
      } else {
        const constructors = state.calls.filter(call => call.kind === "ftp-construct");
        assert.equal(constructors.length, 2);
        assert.ok(constructors.every(call => call.options.allowSeparateTransferHost === false));
        const connections = state.calls.filter(call => call.kind === "ftp-access");
        assert.equal(connections.length, 2);
        assert.ok(connections.every(call => call.options.host === "8.8.8.8" && call.options.port === config.port));
        if (protocol === "ftps") {
          assert.ok(connections.every(call => call.options.secure === "implicit"));
          for (const { options: { secureOptions } } of connections) {
            assert.equal(secureOptions.rejectUnauthorized, true);
            assert.equal(secureOptions.servername, "pos.example.com");
            assert.equal(secureOptions.checkServerIdentity("8.8.8.8", { subjectaltname: "DNS:pos.example.com" }), undefined);
            assert.ok(secureOptions.checkServerIdentity("8.8.8.8", { subjectaltname: "DNS:wrong.example.com" }) instanceof Error);
          }
        } else {
          assert.ok(connections.every(call => call.options.secure === false));
        }
        assert.equal(state.calls.find(call => call.kind === "ftp-upload").payload, "<fixture />");
      }
    });
  });
  test(`${protocol} does not create a transport when any DNS answer is private`, async () => {
    await withMock([...answers, { address: "127.0.0.1", family: 4 }], async state => {
      const config = fixture(protocol);
      await assert.rejects(testPosTransportConnection(config), /private or reserved/);
      await assert.rejects(sendPosPayload({ config, filename: "fixture.xml", payload: "<fixture />" }), /private or reserved/);
      assert.equal(state.calls.length, 0);
    });
  });
}
test("explicit FTPS retains TLS on the pinned endpoint", async () => {
  await withMock(answers, async state => {
    const config = { ...fixture("ftps"), port: 21 };
    await testPosTransportConnection(config);
    const { options } = state.calls.find(call => call.kind === "ftp-access");
    assert.equal(options.secure, true);
    assert.equal(options.secureOptions.servername, config.host);
    assert.equal(options.secureOptions.rejectUnauthorized, true);
  });
});
test.after(() => hooks.deregister());
