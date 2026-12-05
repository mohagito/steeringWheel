import assert from "node:assert/strict";
import http from "node:http";
import { initializeApp, deleteApp, getApps } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { createApiApp } from "../server.ts";
import {
  AuthServerController,
  InMemoryAuthCredentialStore,
  PinRateLimiter,
  hashPinWithScrypt,
  verifyPinWithScrypt,
  type AuthCredentialRecord
} from "../src/services/authServerService.ts";

const TEST_PROJECT_ID = "demo-epp-mission2-auth";
const TEST_PEPPER = "test-mission2-pepper-9f4c2a8b7e1d6035";

async function exchangeCustomTokenForIdToken(customToken: string): Promise<{ idToken: string; refreshToken: string; localId: string }> {
  const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  if (!emulatorHost) {
    throw new Error(
      "FIREBASE_AUTH_EMULATOR_HOST is not set. Run via: firebase emulators:exec --only auth --project demo-epp-mission2-auth \"npx tsx tests/authMission2.test.ts\""
    );
  }
  const url = `http://${emulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-emulator-api-key`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: customToken,
      returnSecureToken: true
    })
  });
  const data: any = await resp.json();
  if (!resp.ok || !data?.idToken) {
    throw new Error(`Failed to exchange custom token with Auth Emulator: HTTP ${resp.status} ${JSON.stringify(data)}`);
  }
  return {
    idToken: data.idToken,
    refreshToken: data.refreshToken,
    localId: data.localId
  };
}

function makeSeedRecord(params: {
  id: string;
  username: string;
  fullName: string;
  role: "admin" | "supervisor" | "operator";
  pin: string;
}): AuthCredentialRecord {
  const hashed = hashPinWithScrypt(params.pin, TEST_PEPPER);
  const now = new Date().toISOString();
  return {
    id: params.id,
    uid: params.id,
    username: params.username,
    fullName: params.fullName,
    role: params.role,
    pinHash: hashed.pinHash,
    pinSalt: hashed.pinSalt,
    hashAlgo: hashed.hashAlgo,
    disabled: false,
    createdAt: now,
    updatedAt: now
  };
}

async function runTests() {
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error(
      "SAFETY GUARD: FIREBASE_AUTH_EMULATOR_HOST must be set so tests NEVER connect to production Firebase Auth."
    );
  }

  // Ensure clean isolated Admin SDK app pointing strictly at the local Auth Emulator
  for (const app of getApps()) {
    await deleteApp(app);
  }
  const adminApp = initializeApp({ projectId: TEST_PROJECT_ID }, "mission2-auth-test");
  const adminAuth = getAdminAuth(adminApp);

  const store = new InMemoryAuthCredentialStore([
    makeSeedRecord({ id: "user_shifta", username: "shifta", fullName: "SHIFT A", role: "operator", pin: "1111" }),
    makeSeedRecord({ id: "user_shiftb", username: "shiftb", fullName: "SHIFT B", role: "operator", pin: "2222" }),
    makeSeedRecord({ id: "user_gonzalo", username: "gonzalo", fullName: "MANAGER", role: "admin", pin: "9472" }),
    makeSeedRecord({ id: "user_ratelimit", username: "ratelimit_op", fullName: "RATE TEST", role: "operator", pin: "5555" })
  ]);

  const rateLimiter = new PinRateLimiter({
    maxAttemptsPerUser: 3,
    maxAttemptsPerIp: 50,
    windowMs: 60_000,
    lockoutMs: 30_000
  });

  const authController = new AuthServerController({
    adminAuth,
    store,
    rateLimiter,
    getPepper: () => TEST_PEPPER
  });

  const app = createApiApp({ authController });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object", "Server failed to bind");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err: any) {
      failed++;
      console.error(`  [FAIL] ${name}: ${err?.message || err}`);
    }
  }

  console.log("\n=== MISSION 2 SERVER-VERIFIED AUTHENTICATION TESTS (AUTH EMULATOR) ===");

  let operatorIdToken = "";
  let adminIdToken = "";

  try {
    await test("1. scrypt PIN hashing uses unique per-user random salt and pepper", async () => {
      const h1 = hashPinWithScrypt("4829", TEST_PEPPER);
      const h2 = hashPinWithScrypt("4829", TEST_PEPPER);
      assert.notEqual(h1.pinSalt, h2.pinSalt, "Random salts must differ for identical PINs");
      assert.notEqual(h1.pinHash, h2.pinHash, "Derived scrypt hashes must differ with unique salts");
      assert.equal(h1.hashAlgo, "scrypt-v1");

      const rec: AuthCredentialRecord = {
        id: "u_hash_check",
        uid: "u_hash_check",
        username: "hashcheck",
        fullName: "Hash Check",
        role: "operator",
        pinHash: h1.pinHash,
        pinSalt: h1.pinSalt,
        hashAlgo: h1.hashAlgo,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      assert.equal(verifyPinWithScrypt("4829", rec, TEST_PEPPER), true);
      assert.equal(verifyPinWithScrypt("4828", rec, TEST_PEPPER), false);
      assert.equal(verifyPinWithScrypt("4829", rec, "wrong-pepper-value-123456"), false);
      assert.equal(verifyPinWithScrypt("4829", null, TEST_PEPPER), false);
    });

    await test("2. GET /api/auth/profiles returns sanitized public profiles with zero secrets", async () => {
      const resp = await fetch(`${baseUrl}/api/auth/profiles`);
      assert.equal(resp.status, 200);
      const data: any = await resp.json();
      assert.ok(Array.isArray(data.profiles) && data.profiles.length >= 3);
      for (const p of data.profiles) {
        assert.equal("pin" in p, false, "Plaintext pin must never appear in /api/auth/profiles");
        assert.equal("pinHash" in p, false, "pinHash must never appear in /api/auth/profiles");
        assert.equal("pinSalt" in p, false, "pinSalt must never appear in /api/auth/profiles");
        assert.ok(typeof p.id === "string" && typeof p.username === "string" && typeof p.role === "string");
      }
    });

    await test("3. Valid PIN login mints Custom Token with trusted Custom Claims and verifies session", async () => {
      const opLogin = await fetch(`${baseUrl}/api/auth/pin-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user_shifta", pin: "1111" })
      });
      assert.equal(opLogin.status, 200);
      const opData: any = await opLogin.json();
      assert.ok(typeof opData.customToken === "string" && opData.customToken.length > 20);
      assert.equal(opData.profile.role, "operator");
      assert.equal("pin" in opData.profile, false);

      const opExchanged = await exchangeCustomTokenForIdToken(opData.customToken);
      operatorIdToken = opExchanged.idToken;

      const sessionResp = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Authorization: `Bearer ${operatorIdToken}` }
      });
      assert.equal(sessionResp.status, 200);
      const sessionData: any = await sessionResp.json();
      assert.equal(sessionData.session.userId, "user_shifta");
      assert.equal(sessionData.session.role, "operator");

      // Also authenticate admin for subsequent tests
      const adminLogin = await fetch(`${baseUrl}/api/auth/pin-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "gonzalo", pin: "9472" })
      });
      assert.equal(adminLogin.status, 200);
      const adminData: any = await adminLogin.json();
      assert.equal(adminData.profile.role, "admin");
      const adminExchanged = await exchangeCustomTokenForIdToken(adminData.customToken);
      adminIdToken = adminExchanged.idToken;
    });

    await test("4. Wrong PIN and unknown account return identical generic 401 INVALID_CREDENTIALS", async () => {
      const badPinResp = await fetch(`${baseUrl}/api/auth/pin-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user_shiftb", pin: "9999" })
      });
      assert.equal(badPinResp.status, 401);
      const badPinBody: any = await badPinResp.json();

      const unknownResp = await fetch(`${baseUrl}/api/auth/pin-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "nonexistent_user", pin: "9999" })
      });
      assert.equal(unknownResp.status, 401);
      const unknownBody: any = await unknownResp.json();

      assert.equal(badPinBody.code, "INVALID_CREDENTIALS");
      assert.equal(unknownBody.code, "INVALID_CREDENTIALS");
      assert.equal(badPinBody.error, unknownBody.error);
    });

    await test("5. Repeated failed PIN attempts trigger HTTP 429 lockout with Retry-After", async () => {
      for (let i = 0; i < 3; i++) {
        const failResp = await fetch(`${baseUrl}/api/auth/pin-login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: "user_ratelimit", pin: "0000" })
        });
        assert.equal(failResp.status, 401);
      }

      const lockedResp = await fetch(`${baseUrl}/api/auth/pin-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user_ratelimit", pin: "5555" })
      });
      assert.equal(lockedResp.status, 429);
      const retryAfter = Number(lockedResp.headers.get("retry-after"));
      assert.ok(retryAfter > 0, "Retry-After header must be positive integer");
      const lockedBody: any = await lockedResp.json();
      assert.equal(lockedBody.code, "RATE_LIMITED");
    });

    await test("6. Unauthenticated calls to protected server routes are rejected with 401", async () => {
      const endpoints: Array<{ method: string; path: string; body?: any }> = [
        { method: "GET", path: "/api/auth/session" },
        { method: "POST", path: "/api/auth/users", body: { username: "x", fullName: "X", role: "operator", pin: "1234" } },
        { method: "GET", path: "/api/mesh-excel/email-health" },
        { method: "POST", path: "/api/mesh-excel/notify-recap", body: {} }
      ];
      for (const ep of endpoints) {
        const resp = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: { "Content-Type": "application/json" },
          body: ep.body ? JSON.stringify(ep.body) : undefined
        });
        assert.equal(resp.status, 401, `${ep.method} ${ep.path} must return 401 without Bearer token`);
      }
    });

    await test("7. Operator token is rejected with 403 ADMIN_REQUIRED on user management routes", async () => {
      const createResp = await fetch(`${baseUrl}/api/auth/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${operatorIdToken}`
        },
        body: JSON.stringify({ username: "rogue_admin", fullName: "Rogue", role: "admin", pin: "4321" })
      });
      assert.equal(createResp.status, 403);
      const createBody: any = await createResp.json();
      assert.equal(createBody.code, "ADMIN_REQUIRED");

      const patchResp = await fetch(`${baseUrl}/api/auth/users/user_shifta`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${operatorIdToken}`
        },
        body: JSON.stringify({ role: "admin" })
      });
      assert.equal(patchResp.status, 403);

      const deleteResp = await fetch(`${baseUrl}/api/auth/users/user_shiftb`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${operatorIdToken}` }
      });
      assert.equal(deleteResp.status, 403);
    });

    await test("8. Admin can create supervisor, rotate PIN, verify new PIN, and delete user", async () => {
      const createResp = await fetch(`${baseUrl}/api/auth/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminIdToken}`
        },
        body: JSON.stringify({
          id: "user_sup_test",
          username: "sup_qa",
          fullName: "Supervisor QA",
          role: "supervisor",
          pin: "3456"
        })
      });
      assert.equal(createResp.status, 201);
      const created: any = await createResp.json();
      assert.equal(created.profile.role, "supervisor");
      assert.equal("pin" in created.profile, false);

      // Login with initial PIN
      const login1 = await fetch(`${baseUrl}/api/auth/pin-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user_sup_test", pin: "3456" })
      });
      assert.equal(login1.status, 200);

      // Rotate PIN as admin
      const patchResp = await fetch(`${baseUrl}/api/auth/users/user_sup_test`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminIdToken}`
        },
        body: JSON.stringify({ pin: "7890", fullName: "Supervisor QA Updated" })
      });
      assert.equal(patchResp.status, 200);
      const patched: any = await patchResp.json();
      assert.equal(patched.profile.fullName, "Supervisor QA Updated");

      // Old PIN fails, new PIN succeeds
      const loginOld = await fetch(`${baseUrl}/api/auth/pin-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user_sup_test", pin: "3456" })
      });
      assert.equal(loginOld.status, 401);

      const loginNew = await fetch(`${baseUrl}/api/auth/pin-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user_sup_test", pin: "7890" })
      });
      assert.equal(loginNew.status, 200);

      // Delete user
      const delResp = await fetch(`${baseUrl}/api/auth/users/user_sup_test`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminIdToken}` }
      });
      assert.equal(delResp.status, 200);
    });

    await test("9. Primary Manager account (gonzalo) cannot be deleted or downgraded", async () => {
      const delGonzalo = await fetch(`${baseUrl}/api/auth/users/user_gonzalo`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminIdToken}` }
      });
      assert.ok([400, 403].includes(delGonzalo.status), `Expected 400 or 403, got ${delGonzalo.status}`);

      const downgradeGonzalo = await fetch(`${baseUrl}/api/auth/users/user_gonzalo`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminIdToken}`
        },
        body: JSON.stringify({ role: "operator" })
      });
      assert.ok([400, 403].includes(downgradeGonzalo.status), `Expected 400 or 403, got ${downgradeGonzalo.status}`);
    });

    await test("10. Authenticated email-health & notify-recap enforce auth, reject forbidden keys, and ignore spoofed host", async () => {
      const healthResp = await fetch(`${baseUrl}/api/mesh-excel/email-health`, {
        headers: { Authorization: `Bearer ${operatorIdToken}` }
      });
      assert.equal(healthResp.status, 200);
      const healthData: any = await healthResp.json();
      assert.equal(typeof healthData.configured, "boolean");

      const forbiddenResp = await fetch(`${baseUrl}/api/mesh-excel/notify-recap`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${operatorIdToken}`
        },
        body: JSON.stringify({
          invoiceId: "inv_test_123",
          invoiceNumber: "INV-001",
          invoiceDate: "2026-07-09",
          operatorName: "SHIFT A",
          submittedAt: new Date().toISOString(),
          attemptNumber: 1,
          expectedLines: [{ reference: "34340681C", quantity: 100 }]
        })
      });
      assert.equal(forbiddenResp.status, 400);
      const forbiddenBody: any = await forbiddenResp.json();
      assert.ok(String(forbiddenBody.error || "").includes("SECURITY_VIOLATION"));

      const validResp = await fetch(`${baseUrl}/api/mesh-excel/notify-recap`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${operatorIdToken}`,
          "x-forwarded-host": "evil.attacker.example"
        },
        body: JSON.stringify({
          invoiceId: "inv_test_456",
          invoiceNumber: "INV-002",
          invoiceDate: "2026-07-09",
          operatorName: "SHIFT A",
          submittedAt: new Date().toISOString(),
          attemptNumber: 1
        })
      });
      // Without SMTP/Resend env configured in test, returns 503 not_configured with safe openInvoiceUrl
      assert.ok([200, 503].includes(validResp.status), `Unexpected status ${validResp.status}`);
      const validBody: any = await validResp.json();
      if (validBody.openInvoiceUrl) {
        assert.equal(
          String(validBody.openInvoiceUrl).includes("evil.attacker.example"),
          false,
          "x-forwarded-host must NEVER be reflected in openInvoiceUrl"
        );
      }
    });

    await test("11. POST /api/auth/logout revokes refresh tokens and blocks replay of revoked ID token", async () => {
      // Login user_shiftb to get a fresh token specifically for revocation test
      const loginResp = await fetch(`${baseUrl}/api/auth/pin-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user_shiftb", pin: "2222" })
      });
      assert.equal(loginResp.status, 200);
      const loginBody: any = await loginResp.json();
      const exchanged = await exchangeCustomTokenForIdToken(loginBody.customToken);

      // Confirm token works before logout
      const beforeResp = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Authorization: `Bearer ${exchanged.idToken}` }
      });
      assert.equal(beforeResp.status, 200);

      // Wait >1s before revocation so tokensValidAfterTime strictly exceeds token iat (1-second JWT resolution)
      await new Promise((r) => setTimeout(r, 1100));

      // Logout revokes tokens
      const logoutResp = await fetch(`${baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${exchanged.idToken}` }
      });
      assert.equal(logoutResp.status, 200);

      // Re-issue check: verifyBearerToken uses checkRevoked: true
      const afterResp = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Authorization: `Bearer ${exchanged.idToken}` }
      });
      assert.equal(afterResp.status, 401);
      const afterBody: any = await afterResp.json();
      assert.ok(
        afterBody.code === "TOKEN_REVOKED" || afterBody.code === "INVALID_TOKEN",
        `Expected TOKEN_REVOKED or INVALID_TOKEN, got ${afterBody.code}`
      );
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await deleteApp(adminApp).catch(() => {});
  }

  console.log(`\nMISSION 2 AUTH TEST SUMMARY: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("Fatal error running Mission 2 Auth tests:", err);
  process.exit(1);
});
