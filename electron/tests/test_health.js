"use strict";

/** Backend-probe tests.
 *
 *     cd electron && node tests/test_health.js
 *
 * The whole value of this module is that it does **not** answer "down" to four
 * different questions. Three of the four verdicts describe a backend that is
 * running, and the one thing the launcher can do — start a backend — is wrong
 * for every one of them: the port is taken, so the second process dies, and the
 * operator is left with a button that does nothing and a window that still says
 * the backend is missing.
 *
 * The 401 row is the one worth the most here. `PCMON_AUTH_ALLOW_LOOPBACK=false`
 * is a supported setting the README documents, and under it the shell's own
 * unauthenticated probe is *expected* to be refused. If that read as "down",
 * this app would open a launcher on a perfectly healthy machine every single
 * time it started — and the fix, entering a token, is on the page it would be
 * refusing to show.
 */

const assert = require("node:assert/strict");
const health = require("../health");

const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8088"), {
  code: "ECONNREFUSED",
});

const tests = {
  "a healthy backend is up"() {
    assert.equal(health.classify({ status: 200 }).verdict, "up");
    assert.equal(health.classify({ status: 204 }).verdict, "up");
  },

  "a 401 is its own verdict, not down"() {
    // The backend is running and answering correctly. What is missing is a
    // token, and the page is the only thing that can take one.
    const result = health.classify({ status: 401 });
    assert.equal(result.verdict, "unauthorized");
    assert.match(result.detail, /token/);
  },

  "anything else that answered is an error, not down"() {
    // Something holds the port. Offering to start a second backend there would
    // produce a process that dies immediately on a port conflict.
    for (const status of [403, 404, 500, 502, 503]) {
      assert.equal(health.classify({ status }).verdict, "error", `HTTP ${status}`);
    }
    assert.match(health.classify({ status: 500 }).detail, /answered on this port/);
  },

  "only a connection that never landed is down"() {
    const result = health.classify({ error: refused });
    assert.equal(result.verdict, "down");
    assert.equal(result.detail, "nothing is listening on that port");
  },

  "the page is shown for everything except down"() {
    // The dashboard's own banners diagnose a wedged or erroring backend far
    // better than this file could, and the token gate is the only cure for a
    // 401. The launcher is for the one case where there is nothing to show.
    assert.equal(health.shouldLoadApp("up"), true);
    assert.equal(health.shouldLoadApp("unauthorized"), true);
    assert.equal(health.shouldLoadApp("error"), true);
    assert.equal(health.shouldLoadApp("down"), false);
  },

  "an error becomes a sentence, not a stack trace"() {
    // This string is the entire explanation the operator gets on the launcher.
    assert.equal(health.describeError(refused), "nothing is listening on that port");
    assert.match(
      health.describeError(Object.assign(new Error("x"), { name: "TimeoutError" })),
      /firewall|not there/,
    );
    assert.equal(
      health.describeError(Object.assign(new Error("nope"), { code: "ENOTFOUND" })),
      "that host name does not resolve",
    );
    // A `fetch` failure nests the real cause. Reading only the outer message
    // would report Node's generic "fetch failed" for every network fault.
    assert.equal(
      health.describeError(Object.assign(new Error("fetch failed"), { cause: refused })),
      "nothing is listening on that port",
    );
    assert.equal(health.describeError(new Error("something else")), "something else");
  },

  async "probe asks the right URL and sends no credential"() {
    // The shell holds no token and must not start holding one: it belongs to
    // the page, in localStorage, where the gate can ask for it and the operator
    // can clear it. A copy here would be a second place for it to go stale.
    let seen = null;
    await health.probe("http://127.0.0.1:8088/", async (url, options) => {
      seen = { url, options };
      return { status: 200 };
    });
    assert.equal(seen.url, "http://127.0.0.1:8088/api/health", "trailing slash produced //api");
    assert.equal(seen.options.cache, "no-store", "a cached answer could outlive the backend");
    const headers = Object.keys(seen.options.headers).map((k) => k.toLowerCase());
    assert.ok(!headers.includes("authorization"), "the probe carried a credential");
  },

  async "a refused connection reaches the caller as down"() {
    const result = await health.probe("http://127.0.0.1:8088", async () => {
      throw refused;
    });
    assert.equal(result.verdict, "down");
  },

  async "a 401 over the wire reaches the caller as unauthorized"() {
    const result = await health.probe("http://127.0.0.1:8088", async () => ({ status: 401 }));
    assert.equal(result.verdict, "unauthorized");
  },
};

(async () => {
  let failures = 0;
  for (const [name, fn] of Object.entries(tests).sort()) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (error) {
      failures++;
      console.log(`FAIL ${name}: ${error.message}`);
    }
  }
  const total = Object.keys(tests).length;
  console.log(`\n${total - failures}/${total} passed`);
  process.exit(failures ? 1 : 0);
})();
