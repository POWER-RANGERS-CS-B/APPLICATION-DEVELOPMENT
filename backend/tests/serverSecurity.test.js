const test = require("node:test");
const assert = require("node:assert/strict");
const app = require("../server");
const authModel = require("../models/authModel");
const auditService = require("../services/auditService");
const bcrypt = require("bcryptjs");

async function withServer(run) {
  const server = app.listen(0);
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("API responses include security headers and do not expose backend environment files", async () => {
  await withServer(async (baseUrl) => {
    const configResponse = await fetch(`${baseUrl}/api/auth/google/client-id`);
    assert.equal(configResponse.headers.get("x-powered-by"), null);
    assert.equal(configResponse.headers.get("x-content-type-options"), "nosniff");

    const envResponse = await fetch(`${baseUrl}/backend/.env`);
    assert.notEqual(envResponse.status, 200);
  });
});

test("cross-origin requests are denied unless explicitly allowlisted", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/auth/google/client-id`, {
      headers: { Origin: "https://untrusted.example" },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  });
});

test("synthetic customer signup and login succeed without touching the database", async () => {
  const password = "SyntheticTestPassword!123";
  const testUser = {
    id: 987654,
    full_name: "Synthetic Rate Limit Test",
    email: "rate-limit-test@gmail.com",
    contact_number: "+639171234567",
    role: "customer",
    auth_version: 0,
    password_hash: await bcrypt.hash(password, 4),
  };
  const originals = {
    createCustomer: authModel.createCustomer,
    findByEmail: authModel.findByEmail,
    recordAudit: auditService.record,
    trustProxy: app.get("trust proxy"),
  };

  authModel.createCustomer = async () => testUser;
  authModel.findByEmail = async () => testUser;
  auditService.record = async () => true;
  app.set("trust proxy", 1);

  try {
    await withServer(async (baseUrl) => {
      const headers = {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.40",
      };
      const signupResponse = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          full_name: testUser.full_name,
          email: testUser.email,
          contact_number: testUser.contact_number,
          password,
          confirm_password: password,
        }),
      });
      assert.equal(signupResponse.status, 201);
      assert.ok((await signupResponse.json()).token);

      const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers,
        body: JSON.stringify({ email: testUser.email, password }),
      });
      assert.equal(loginResponse.status, 200);
      assert.ok((await loginResponse.json()).token);
    });
  } finally {
    authModel.createCustomer = originals.createCustomer;
    authModel.findByEmail = originals.findByEmail;
    auditService.record = originals.recordAudit;
    app.set("trust proxy", originals.trustProxy);
  }
});

test("authentication endpoints are rate limited", async () => {
  await withServer(async (baseUrl) => {
    const statuses = [];
    let lastResponse;
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await fetch(`${baseUrl}/api/auth/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      lastResponse = response;
      statuses.push(response.status);
    }

    assert.equal(statuses.filter((status) => status === 429).length, 1);
    assert.equal(statuses[statuses.length - 1], 429);

    const retryAfter = Number(lastResponse.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 15 * 60);
  });
});

test("Render proxy mode separates rate-limit buckets by forwarded client IP", {
  skip: process.env.RENDER?.toLowerCase() !== "true",
}, async () => {
  assert.equal(app.get("trust proxy"), 1);

  await withServer(async (baseUrl) => {
    let response;
    for (let attempt = 0; attempt < 11; attempt += 1) {
      response = await fetch(`${baseUrl}/api/auth/google`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "198.51.100.41",
        },
        body: JSON.stringify({}),
      });
    }
    assert.equal(response.status, 429);

    response = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.42",
      },
      body: JSON.stringify({}),
    });
    assert.notEqual(response.status, 429);
  });
});

test("the global API limit returns its configured message and a retry delay", async () => {
  const originalTrustProxy = app.get("trust proxy");
  app.set("trust proxy", 1);

  try {
    await withServer(async (baseUrl) => {
      const statuses = [];
      let response;
      for (let attempt = 0; attempt < 301; attempt += 1) {
        response = await fetch(`${baseUrl}/api/auth/google/client-id`, {
          headers: { "X-Forwarded-For": "198.51.100.43" },
        });
        statuses.push(response.status);
      }

      assert.equal(statuses.length, 301);
      assert.ok(statuses.slice(0, 300).every((status) => status !== 429));
      assert.equal(statuses[300], 429);
      assert.deepEqual(await response.json(), {
        message: "Too many requests. Please try again later.",
      });
      const retryAfter = Number(response.headers.get("retry-after"));
      assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 15 * 60);
    });
  } finally {
    app.set("trust proxy", originalTrustProxy);
  }
});
