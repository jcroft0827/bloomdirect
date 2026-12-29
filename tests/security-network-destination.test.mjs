import test from "node:test";
import assert from "node:assert/strict";

import { isBlockedNetworkAddress } from "../src/lib/security-network-destination.ts";

const blockedAddresses = [
  "0.0.0.1",
  "10.0.0.1",
  "100.64.0.1",
  "127.0.0.1",
  "169.254.169.254",
  "172.16.0.1",
  "192.168.1.10",
  "198.18.0.1",
  "192.0.2.1",
  "198.51.100.1",
  "203.0.113.1",
  "224.0.0.1",
  "240.0.0.1",
  "::",
  "::1",
  "fc00::1",
  "fe80::1",
  "ff00::1",
  "2001:db8::1",
];

const publicAddresses = [
  "1.1.1.1",
  "8.8.8.8",
  "9.9.9.9",
  "2606:4700:4700::1111",
  "2001:4860:4860::8888",
];

test("blocks private, loopback, link-local, documentation, multicast and reserved destinations", () => {
  for (const address of blockedAddresses) {
    assert.equal(
      isBlockedNetworkAddress(address),
      true,
      `${address} should be blocked`,
    );
  }
});

test("allows representative public IP addresses", () => {
  for (const address of publicAddresses) {
    assert.equal(
      isBlockedNetworkAddress(address),
      false,
      `${address} should be allowed`,
    );
  }
});

test("fails closed for malformed/non-IP input", () => {
  assert.equal(isBlockedNetworkAddress("not-an-ip"), true);
  assert.equal(isBlockedNetworkAddress(""), true);
});

// These tests never send to outside hosts. DNS and TLS requests are mocked,
// except for a local development HTTP server used to verify redirect handling.
import http from "node:http";
import https from "node:https";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import {
  resolveSafeOutboundDestination,
  postSafeWebhook,
  pinnedTlsOptions,
  isLocalNetworkDevelopment,
} from "../src/lib/security-network-destination.ts";

async function withEnvironment(env, fn) {
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const publicDns = [{ address: "2606:4700:4700::1111", family: 6 }, { address: "8.8.8.8", family: 4 }];
const webhookBody = '{"event":"order.created"}';
const webhookHeaders = {
  "Content-Type": "application/json",
  "X-Webhook-Signature": "fixture-signature",
  "X-Webhook-Delivery-Id": "fixture-delivery",
};

test("blocks additional IPv6 transition, reserved, mapped and scoped addresses", () => {
  for (const address of [
    "192.88.99.1", "::ffff:8.8.8.8", "64:ff9b::808:808",
    "2002:7f00:1::", "2001:0::1", "3fff::1", "fec0::1", "fe80::1%eth0",
  ]) {
    assert.equal(isBlockedNetworkAddress(address), true, address);
  }
});

test("resolves all DNS answers once and chooses only a validated address", async () => {
  await withEnvironment({ NODE_ENV: "production", VERCEL_ENV: "production" }, async () => {
    let calls = 0;
    const pinned = await resolveSafeOutboundDestination("Receiver.Example.COM.", {
      lookupHost: async host => {
        calls++;
        assert.equal(host, "receiver.example.com");
        return publicDns;
      },
    });
    assert.deepEqual(pinned, { hostname: "receiver.example.com", address: "8.8.8.8", family: 4 });
    assert.equal(calls, 1);
  });
});

test("rejects mixed DNS results, malformed answers, local hostnames and private literals", async () => {
  await withEnvironment({ NODE_ENV: "production", VERCEL_ENV: "production" }, async () => {
    for (const results of [
      [...publicDns, { address: "127.0.0.1", family: 4 }],
      [...publicDns, { address: "fe80::1", family: 6 }],
      [{ address: "8.8.8.8", family: 6 }],
      [{ address: "invalid", family: 4 }],
      [],
    ]) {
      await assert.rejects(resolveSafeOutboundDestination("receiver.example.com", {
        lookupHost: async () => results,
      }), /private or reserved/);
    }
    for (const host of ["localhost", "host.internal", "127.0.0.1", "[::1]", "169.254.169.254"]) {
      await assert.rejects(resolveSafeOutboundDestination(host, {
        lookupHost: async () => publicDns,
      }), /private|local/);
    }
    await assert.rejects(resolveSafeOutboundDestination("user@host.example.com"), /invalid/);
  });
});

test("DNS timeout fails closed without connecting", async () => {
  await withEnvironment({ NODE_ENV: "production" }, async () => {
    await assert.rejects(resolveSafeOutboundDestination("receiver.example.com", {
      timeoutMs: 15,
      lookupHost: () => new Promise(() => {}),
    }), /could not be resolved/);
  });
});

test("only explicit local development preserves the local-network exception", async () => {
  for (const env of [
    { NODE_ENV: "production", VERCEL_ENV: "preview" },
    { NODE_ENV: "development", VERCEL_ENV: "preview" },
    { NODE_ENV: "test", VERCEL_ENV: undefined },
  ]) {
    await withEnvironment(env, async () => {
      assert.equal(isLocalNetworkDevelopment(), false);
      await assert.rejects(resolveSafeOutboundDestination("127.0.0.1", {
        allowPrivateInDevelopment: true,
      }), /private or reserved/);
      await assert.rejects(postSafeWebhook("http://127.0.0.1:12345/", {
        headers: webhookHeaders, body: webhookBody,
      }), /HTTPS/);
    });
  }
  await withEnvironment({ NODE_ENV: "development", VERCEL_ENV: undefined }, async () => {
    assert.equal(isLocalNetworkDevelopment(), true);
    assert.equal((await resolveSafeOutboundDestination("127.0.0.1", {
      allowPrivateInDevelopment: true,
    })).address, "127.0.0.1");
  });
});

test("TLS validation preserves the intended hostname, not the pinned address", () => {
  const tls = pinnedTlsOptions({ hostname: "receiver.example.com", address: "8.8.8.8", family: 4 });
  assert.equal(tls.servername, "receiver.example.com");
  assert.equal(tls.rejectUnauthorized, true);
  assert.equal(tls.checkServerIdentity("8.8.8.8", {
    subjectaltname: "DNS:receiver.example.com",
  }), undefined);
  assert.ok(tls.checkServerIdentity("8.8.8.8", {
    subjectaltname: "DNS:other.example.com",
  }) instanceof Error);
  const ip = pinnedTlsOptions({ hostname: "8.8.8.8", address: "8.8.8.8", family: 4 });
  assert.equal(ip.servername, undefined);
  assert.equal(ip.checkServerIdentity("other.example.com", {
    subjectaltname: "IP Address:8.8.8.8",
  }), undefined);
});

test("production webhook dials the checked IP with original HTTPS identity, path and signed body", async t => {
  await withEnvironment({ NODE_ENV: "production", VERCEL_ENV: "production" }, async () => {
    let resolutions = 0;
    const calls = [];
    t.mock.method(https, "request", (options, callback) => {
      const request = new EventEmitter();
      request.end = body => {
        calls.push({ options, body });
        const response = new EventEmitter();
        response.statusCode = 204;
        response.destroy = () => {};
        queueMicrotask(() => callback(response));
      };
      request.destroy = error => request.emit("error", error);
      return request;
    });
    const result = await postSafeWebhook("https://receiver.example.com:8443/hook?a=1", {
      headers: webhookHeaders, body: webhookBody,
    }, 1000, { lookupHost: async () => { resolutions++; return publicDns; } });
    assert.deepEqual(result, { ok: true, status: 204 });
    assert.equal(resolutions, 1);
    assert.equal(calls.length, 1);
    const { options, body } = calls[0];
    assert.equal(options.hostname, "8.8.8.8");
    assert.equal(options.servername, "receiver.example.com");
    assert.equal(options.port, "8443");
    assert.equal(options.path, "/hook?a=1");
    assert.equal(options.method, "POST");
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.headers.Host, "receiver.example.com:8443");
    assert.equal(options.headers["X-Webhook-Signature"], "fixture-signature");
    assert.equal(options.headers["Content-Length"], Buffer.byteLength(webhookBody));
    assert.equal(body, webhookBody);
    await assert.rejects(postSafeWebhook("https://receiver.example.com/hook", {
      headers: webhookHeaders, body: webhookBody,
    }, 1000, { lookupHost: async () => [...publicDns, { address: "127.0.0.1", family: 4 }] }), /private or reserved/);
    await assert.rejects(postSafeWebhook("https://user:pass@receiver.example.com/hook", {
      headers: webhookHeaders, body: webhookBody,
    }), /credentials/);
    assert.equal(calls.length, 1);
  });
});

test("local HTTP delivery accepts a success but never follows redirects", async () => {
  await withEnvironment({ NODE_ENV: "development", VERCEL_ENV: undefined }, async () => {
    const received = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        received.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() });
        if (req.url === "/redirect") {
          res.writeHead(307, { Location: "/should-not-be-called" }).end();
        } else {
          res.writeHead(204).end();
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const { port } = server.address();
      const options = { headers: webhookHeaders, body: webhookBody };
      const lookupHost = async () => [{ address: "127.0.0.1", family: 4 }];
      const base = `http://webhook.local:${port}`;
      assert.deepEqual(await postSafeWebhook(base + "/success?x=1", options, 1000, { lookupHost }), { ok: true, status: 204 });
      assert.deepEqual(await postSafeWebhook(base + "/redirect", options, 1000, { lookupHost }), { ok: false, status: 307 });
      assert.deepEqual(received.map(item => item.url), ["/success?x=1", "/redirect"]);
      assert.equal(received[0].headers.host, `webhook.local:${port}`);
      assert.equal(received[0].headers["x-webhook-signature"], "fixture-signature");
      assert.equal(received[0].method, "POST");
      assert.equal(received[0].body, webhookBody);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
});

test("both initial and retry webhook paths use only the pinned transport", () => {
  for (const path of [
    "../src/lib/send-webhook-event.ts",
    "../src/app/api/internal/webhooks/retry/route.ts",
  ]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(source, /await postSafeWebhook\(/);
    assert.doesNotMatch(source, /\bfetch\s*\(|postWithTimeout\(/);
  }
});

test("webhook request timeout destroys the pinned request instead of starting another", async t => {
  await withEnvironment({ NODE_ENV: "production", VERCEL_ENV: "production" }, async () => {
    let calls = 0;
    let destroys = 0;
    t.mock.method(https, "request", () => {
      calls++;
      const request = new EventEmitter();
      request.end = () => {};
      request.destroy = error => { destroys++; request.emit("error", error); };
      return request;
    });
    await assert.rejects(postSafeWebhook("https://receiver.example.com", {
      headers: webhookHeaders, body: webhookBody,
    }, 20, { lookupHost: async () => publicDns }), /timed out/);
    assert.equal(calls, 1);
    assert.equal(destroys, 1);
  });
});

test("IPv6-only public destinations are pinned without a second lookup", async () => {
  await withEnvironment({ NODE_ENV: "production", VERCEL_ENV: "production" }, async () => {
    const result = await resolveSafeOutboundDestination("receiver.example.com", {
      lookupHost: async () => [{ address: "2606:4700:4700::1111", family: 6 }],
    });
    assert.equal(result.address, "2606:4700:4700::1111");
    assert.equal(result.family, 6);
    const literal = await resolveSafeOutboundDestination("[2606:4700:4700::1111]", {
      lookupHost: async () => { throw new Error("IP literal should not resolve DNS"); },
    });
    assert.equal(literal.address, result.address);
  });
});
