import { hasStudioAccess } from "../shared/subscriptionAccess.js";
import { lookupAppleTransaction, appleTransactionHosts } from "./apple-transaction-lookup.js";
import { renewReviewerAccess } from "./reviewer-access.js";
import { latestAppleSubscription, assertAppleAccountBinding } from "./apple-subscription-status.js";
import { handleGooglePlayBilling } from "./google-play-billing.js";
import { readMasterFreeAccess } from './master-free-access.js';
import { handleStripeBilling, stripeConfig } from "./stripe-billing.js";
import { ensureBundledMigrations } from "./migrations.js";
import { handleSocialAuth } from "./social-auth.js";
import { handleDesktopAuth } from "./desktop-auth.js";
import { requestPasswordReset, resetPassword } from "./password-recovery.js";
import { issueDirectorIceServers } from "./director-turn.js";

const SESSION_COOKIE = "sp_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PASSWORD_ITERATIONS = 100000;
const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const NATIVE_APP_ORIGINS = new Set([
  "capacitor://localhost",
  "ionic://localhost",
  "http://localhost",
  "https://localhost"
]);

function requestOrigin(request) {
  return String(request.headers.get("Origin") || "").trim();
}

function isNativeAppRequest(request) {
  const platform = String(
    request.headers.get("X-Urban-Director-Platform") || ""
  ).toLowerCase();
  return (
    (platform === "ios" || platform === "android") &&
    NATIVE_APP_ORIGINS.has(requestOrigin(request))
  );
}

function bearerToken(request) {
  const authorization = String(request.headers.get("Authorization") || "");
  return authorization.toLowerCase().startsWith("bearer ")
    ? authorization.slice(7).trim()
    : "";
}

function corsHeadersFor(request) {
  const origin = requestOrigin(request);
  if (!NATIVE_APP_ORIGINS.has(origin)) return {};

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Urban-Director-Platform",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Vary": "Origin"
  };
}

function withCors(response, request) {
  const cors = corsHeadersFor(request);
  if (!Object.keys(cors).length) return response;

  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(cors)) headers.set(key, value);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function normalizeEmail(value = "") {
  return String(value).trim().toLowerCase();
}

function parseCookies(request) {
  const result = {};
  const header = request.headers.get("Cookie") || "";

  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) result[key] = value;
  }

  return result;
}

function bytesToHex(bytes) {
  return [...bytes]
    .map(value => value.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex) {
  const clean = String(hex || "");
  const bytes = new Uint8Array(clean.length / 2);

  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  }

  return bytes;
}

function randomToken(size = 32) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

async function hashPassword(password, saltHex = null) {
  const salt = saltHex
    ? hexToBytes(saltHex)
    : crypto.getRandomValues(new Uint8Array(16));

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations: PASSWORD_ITERATIONS
    },
    keyMaterial,
    256
  );

  return {
    salt: bytesToHex(salt),
    hash: bytesToHex(new Uint8Array(bits))
  };
}

async function verifyPassword(password, salt, expectedHash) {
  const result = await hashPassword(password, salt);
  return result.hash === expectedHash;
}

function cookieForSession(token) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax"
  ].join("; ");
}

function clearSessionCookie() {
  return [
    `${SESSION_COOKIE}=`,
    "Path=/",
    "Max-Age=0",
    "HttpOnly",
    "Secure",
    "SameSite=Lax"
  ].join("; ");
}

function publicUser(row) {
  if (!row) return null;

  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name || "",
    role: row.role || "user",
    status: row.status || "active",
    marketingOptIn: Boolean(row.marketing_opt_in),
    plan: row.plan || "free",
    accessStatus: row.access_status || "active",
    billingSource: row.entitlement_source || row.source || "",
    freeAccessVerificationRequired: Boolean(row.free_access_verification_required),
    entitlementExpiresAt: row.entitlement_expires_at
      ? Number(row.entitlement_expires_at)
      : null,
    createdAt: row.created_at || null,
    lastLoginAt: row.last_login_at || null
  };
}

export async function getCurrentUser(request, env) {
  if (!env.DB) return null;

  const token =
    bearerToken(request) ||
    parseCookies(request)[SESSION_COOKIE];
  if (!token) return null;

  const sessionId = await sha256(token);
  const now = Date.now();

  const row = await env.DB.prepare(
    `SELECT
      u.id,
      s.created_at AS session_created_at,
      u.email,
      u.display_name,
      u.role,
      u.status,
      u.marketing_opt_in,
      u.created_at,
      u.last_login_at,
      COALESCE(up.plan, 'free') AS plan,
      COALESCE(up.access_status, 'active') AS access_status,
      COALESCE(up.source, '') AS entitlement_source,
      up.expires_at AS entitlement_expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN user_products up
      ON up.user_id = u.id
      AND up.product_id = 'product_scenepilot'
    WHERE s.id = ?
      AND s.expires_at > ?
    LIMIT 1`
  ).bind(sessionId, now).first();

  if (!row) return null;
  if (row.status !== "active") return null;

  if (
    (row.entitlement_source === "stripe" || row.entitlement_source === "apple" || row.entitlement_source === "google" ||
      row.entitlement_source === "app-review") &&
    Number(row.entitlement_expires_at || 0) > 0 &&
    Number(row.entitlement_expires_at) <= now &&
    row.access_status === "active"
  ) {
    await env.DB.prepare(
      `UPDATE user_products
       SET plan = 'free', access_status = 'suspended'
       WHERE user_id = ?
         AND product_id = 'product_scenepilot'
         AND source IN ('stripe','apple','google','app-review')`
    ).bind(row.id).run();

    row.plan = "free";
    row.access_status = "suspended";
  }

  const grant = await readMasterFreeAccess(env.DB, row.email, 'scenepilot', now);
  if (grant) {
    const proof = await env.DB.prepare(`SELECT verified_at FROM director_email_access_proofs
      WHERE user_id=? AND (session_id=? OR (session_id='password-recovery' AND verified_at <= ?)) LIMIT 1`)
      .bind(row.id, sessionId, Number(row.session_created_at)).first();
    if (proof) {
      row.plan = 'pro'; row.access_status = 'active'; row.entitlement_source = 'master-comp';
      row.entitlement_expires_at = grant.expires_at;
    } else row.free_access_verification_required = true;
  }
  return publicUser(row);
}

async function createSession(env, userId, request) {
  const token = randomToken(32);
  const sessionId = await sha256(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;

  await env.DB.prepare(
    `INSERT INTO sessions (
      id, user_id, expires_at, created_at, user_agent
    ) VALUES (?, ?, ?, ?, ?)`
  ).bind(
    sessionId,
    userId,
    expiresAt,
    now,
    request.headers.get("User-Agent") || ""
  ).run();

  return token;
}

async function requireAdmin(request, env) {
  const user = await getCurrentUser(request, env);

  if (
    !user ||
    user.accessStatus !== "active" ||
    (user.role !== "owner" && user.role !== "admin")
  ) {
    return { user: null, response: json({ error: "Admin access required." }, 403) };
  }

  return { user, response: null };
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function verifyTurnstile(request, env, token, expectedAction) {
  if (isNativeAppRequest(request)) return null;

  const secret = String(env.TURNSTILE_SECRET_KEY || "").trim();

  if (!secret) {
    return json({
      error: "Cloudflare Turnstile is not configured for Urban Director Studio yet."
    }, 503);
  }

  const responseToken = String(token || "").trim();

  if (!responseToken) {
    return json({
      error: "Complete the Cloudflare security check before continuing."
    }, 400);
  }

  try {
    const form = new FormData();
    form.set("secret", secret);
    form.set("response", responseToken);

    const remoteIp =
      request.headers.get("CF-Connecting-IP");

    if (remoteIp) {
      form.set("remoteip", remoteIp);
    }

    const verification = await fetch(
      TURNSTILE_VERIFY_URL,
      {
        method: "POST",
        body: form
      }
    );

    if (!verification.ok) {
      console.error(
        "Urban Director Studio Turnstile HTTP error",
        verification.status
      );

      return json({
        error: "Security verification is temporarily unavailable."
      }, 503);
    }

    const result = await verification.json();
    const hostname = String(result?.hostname || "").trim().toLowerCase();
    const action = String(result?.action || "").trim();
    const requestHostname = new URL(request.url).hostname.toLowerCase();
    let publicHostname = "";

    try {
      publicHostname = new URL(
        String(env.ICA_AUTH_PUBLIC_ORIGIN || "https://scenepilot.ryanedavis.workers.dev")
      ).hostname.toLowerCase();
    } catch {}

    const allowedHostnames = new Set(
      [requestHostname, publicHostname].filter(Boolean)
    );
    const hostnameValid = Boolean(
      hostname && allowedHostnames.has(hostname)
    );
    const actionValid = Boolean(
      expectedAction && action === expectedAction
    );

    if (!result.success || !hostnameValid || !actionValid) {
      console.warn(
        "Urban Director Studio Turnstile verification failed",
        {
          errors: result["error-codes"] || [],
          hostname,
          action,
          hostnameValid,
          actionValid
        }
      );

      return json({
        error: "Security verification failed. Please try again."
      }, 403);
    }

    return null;
  } catch (error) {
    console.error(
      "Urban Director Studio Turnstile verification error",
      error
    );

    return json({
      error: "Security verification is temporarily unavailable."
    }, 503);
  }
}

async function ensureScenePilotProduct(env) {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO products (
      id, slug, name, status, created_at
    ) VALUES (
      'product_scenepilot',
      'scenepilot',
      'Urban Director Studio',
      'active',
      ?
    )`
  ).bind(Date.now()).run();

  await env.DB.prepare(
    "UPDATE products SET name = ? WHERE id = 'product_scenepilot'"
  ).bind("Urban Director Studio").run();
}


function appleBillingConfig(env) {
  const bundleId = String(
    env.APP_STORE_BUNDLE_ID || "com.icomputeranything.scenepilot"
  ).trim();
  const productId = String(
    env.APP_STORE_SUBSCRIPTION_PRODUCT_ID ||
    "com.icomputeranything.scenepilot.pro.monthly"
  ).trim();
  const issuerId = String(env.APP_STORE_ISSUER_ID || "").trim();
  const keyId = String(env.APP_STORE_KEY_ID || "").trim();
  const privateKey = String(env.APP_STORE_PRIVATE_KEY || "")
    .replace(/\\n/g, "\n")
    .trim();

  return {
    bundleId,
    productId,
    issuerId,
    keyId,
    privateKey,
    ready: Boolean(bundleId && productId && issuerId && keyId && privateKey)
  };
}

function base64UrlEncodeBytes(bytes) {
  return bytesToBase64(bytes)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlEncodeText(value) {
  return base64UrlEncodeBytes(
    new TextEncoder().encode(String(value || ""))
  );
}

function base64UrlDecodeBytes(value) {
  const normalized = String(value || "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const padded =
    normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return base64ToBytes(padded);
}

function decodeAppleJwsPayload(jws) {
  const parts = String(jws || "").split(".");
  if (parts.length !== 3) return null;

  try {
    return JSON.parse(
      new TextDecoder().decode(base64UrlDecodeBytes(parts[1]))
    );
  } catch {
    return null;
  }
}

function applePrivateKeyBytes(pem) {
  const base64 = String(pem || "")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  return base64ToBytes(base64);
}

async function appleServerJwt(env) {
  const config = appleBillingConfig(env);
  if (!config.ready) {
    throw new Error(
      "Apple server billing verification is not configured yet."
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const header = {
    alg: "ES256",
    kid: config.keyId,
    typ: "JWT"
  };
  const payload = {
    iss: config.issuerId,
    iat: now,
    exp: now + 300,
    aud: "appstoreconnect-v1",
    bid: config.bundleId
  };

  const signingInput =
    `${base64UrlEncodeText(JSON.stringify(header))}.` +
    base64UrlEncodeText(JSON.stringify(payload));

  const key = await crypto.subtle.importKey(
    "pkcs8",
    applePrivateKeyBytes(config.privateKey),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput)
  );

  return `${signingInput}.${base64UrlEncodeBytes(
    new Uint8Array(signature)
  )}`;
}

async function appleTransactionInfo(env, transactionId) {
  const token = await appleServerJwt(env);
  const id = encodeURIComponent(String(transactionId || "").trim());

  if (!id) {
    throw new Error("Apple transaction ID is required.");
  }

  const hosts = appleTransactionHosts(env.APP_STORE_TRANSACTION_ENVIRONMENT);

  const host = await lookupAppleTransaction({token,id,hosts});
  const latest = await latestAppleSubscription({
    base: host.base, token, transactionId: id,
    initial: decodeAppleJwsPayload(host.data.signedTransactionInfo),
    productId: appleBillingConfig(env).productId, bundleId: appleBillingConfig(env).bundleId,
    decode: decodeAppleJwsPayload
  });
  return { environment: host.environment, ...latest };
}

function validateAppleTransaction(env, result, expectedUserId = "") {
  const config = appleBillingConfig(env);
  const payload = result?.payload;

  if (!payload) {
    throw new Error("Apple returned invalid signed transaction data.");
  }

  if (String(payload.bundleId || "") !== config.bundleId) {
    throw new Error("Apple transaction belongs to a different app.");
  }

  if (String(payload.productId || "") !== config.productId) {
    throw new Error("Apple transaction is not Urban Director Studio Pro.");
  }

  const transactionId = String(payload.transactionId || "").trim();
  const originalTransactionId =
    String(payload.originalTransactionId || "").trim();

  if (!transactionId || !originalTransactionId) {
    throw new Error("Apple transaction identifiers are incomplete.");
  }

  const appAccountToken =
    String(payload.appAccountToken || "").trim().toLowerCase();

  if (
    expectedUserId &&
    appAccountToken &&
    appAccountToken !== String(expectedUserId).toLowerCase()
  ) {
    throw new Error(
      "This Apple subscription is linked to a different Urban Director Studio account."
    );
  }

  const purchaseDate = Number(payload.purchaseDate || 0);
  const expiresAt = Number(payload.expiresDate || 0);
  const revokedAt = Number(payload.revocationDate || 0);
  const active =
    !revokedAt &&
    Number.isFinite(expiresAt) &&
    expiresAt > Date.now();

  return {
    active,
    productId: config.productId,
    transactionId,
    originalTransactionId,
    appAccountToken,
    purchaseDate:
      Number.isFinite(purchaseDate) && purchaseDate > 0
        ? purchaseDate
        : null,
    expiresAt:
      Number.isFinite(expiresAt) && expiresAt > 0
        ? expiresAt
        : null,
    environment:
      String(payload.environment || result.environment || ""),
    revokedAt:
      Number.isFinite(revokedAt) && revokedAt > 0
        ? revokedAt
        : null
  };
}

async function ensureAppleSubscriptionSchema(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS apple_subscriptions (
      user_id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      original_transaction_id TEXT NOT NULL UNIQUE,
      latest_transaction_id TEXT NOT NULL,
      app_account_token TEXT,
      environment TEXT NOT NULL DEFAULT '',
      purchase_date INTEGER,
      expires_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      last_verified_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`
  ).run();

  await env.DB.prepare(
    `CREATE INDEX IF NOT EXISTS apple_subscriptions_original_transaction_idx
     ON apple_subscriptions(original_transaction_id)`
  ).run();

  await env.DB.prepare(
    `CREATE INDEX IF NOT EXISTS apple_subscriptions_latest_transaction_idx
     ON apple_subscriptions(latest_transaction_id)`
  ).run();
}

async function applyAppleEntitlement(env, user, verified) {
  await ensureAppleSubscriptionSchema(env);

  const existingLink = await env.DB.prepare(
    `SELECT user_id
     FROM apple_subscriptions
     WHERE original_transaction_id = ?
     LIMIT 1`
  ).bind(verified.originalTransactionId).first();

  assertAppleAccountBinding(verified, user.id, existingLink?.user_id);

  const now = Date.now();
  const status = verified.active ? "active" : "expired";

  await env.DB.prepare(
    `INSERT INTO apple_subscriptions (
      user_id,
      product_id,
      original_transaction_id,
      latest_transaction_id,
      app_account_token,
      environment,
      purchase_date,
      expires_at,
      status,
      last_verified_at,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      product_id = excluded.product_id,
      original_transaction_id = excluded.original_transaction_id,
      latest_transaction_id = excluded.latest_transaction_id,
      app_account_token = excluded.app_account_token,
      environment = excluded.environment,
      purchase_date = excluded.purchase_date,
      expires_at = excluded.expires_at,
      status = excluded.status,
      last_verified_at = excluded.last_verified_at,
      updated_at = excluded.updated_at`
  ).bind(
    user.id,
    verified.productId,
    verified.originalTransactionId,
    verified.transactionId,
    verified.appAccountToken || null,
    verified.environment || "",
    verified.purchaseDate,
    verified.expiresAt,
    status,
    now,
    now,
    now
  ).run();

  if (user.role !== "owner" && user.role !== "admin") {
    await env.DB.prepare(
      `INSERT INTO user_products (
        user_id,
        product_id,
        plan,
        access_status,
        source,
        created_at,
        expires_at
      ) VALUES (?, 'product_scenepilot', ?, ?, 'apple', ?, ?)
      ON CONFLICT(user_id, product_id) DO UPDATE SET
        plan = excluded.plan,
        access_status = excluded.access_status,
        source = 'apple',
        expires_at = excluded.expires_at`
    ).bind(
      user.id,
      verified.active ? "pro" : "free",
      verified.active ? "active" : "suspended",
      now,
      verified.expiresAt
    ).run();
  }

  return {
    active: verified.active,
    productId: verified.productId,
    transactionId: verified.transactionId,
    originalTransactionId: verified.originalTransactionId,
    environment: verified.environment,
    purchaseDate: verified.purchaseDate,
    expiresAt: verified.expiresAt
  };
}

async function handleAppleBillingStatus(request, env) {
  const user = await getCurrentUser(request, env);
  if (!user) {
    return json({ error: "Sign in to view subscription status." }, 401);
  }

  await ensureAppleSubscriptionSchema(env);
  const row = await env.DB.prepare(
    `SELECT
      product_id,
      original_transaction_id,
      latest_transaction_id,
      environment,
      purchase_date,
      expires_at,
      status,
      last_verified_at
     FROM apple_subscriptions
     WHERE user_id = ?
     LIMIT 1`
  ).bind(user.id).first();

  const config = appleBillingConfig(env);

  return json({
    configured: config.ready,
    productId: config.productId,
    subscription: row
      ? {
          productId: row.product_id,
          originalTransactionId: row.original_transaction_id,
          latestTransactionId: row.latest_transaction_id,
          environment: row.environment,
          purchaseDate: row.purchase_date,
          expiresAt: row.expires_at,
          status: row.status,
          lastVerifiedAt: row.last_verified_at
        }
      : null,
    user
  });
}

async function handleAppleBillingSync(request, env) {
  const user = await getCurrentUser(request, env);
  if (!user) {
    return json({ error: "Sign in before purchasing Urban Director Studio Pro." }, 401);
  }

  const macStoreRequest = request.headers.get("X-Urban-Director-Platform") === "macos" && request.headers.get("Origin") === new URL(request.url).origin;
  if (!isNativeAppRequest(request) && !macStoreRequest) {
    return json({
      error: "Apple purchase verification must start from the Apple app."
    }, 403);
  }

  const config = appleBillingConfig(env);
  if (!config.ready) {
    return json({
      error: "Apple billing verification is not configured on the server yet.",
      code: "apple_billing_not_configured"
    }, 503);
  }

  const body = await readJson(request);
  const transactionId = String(body.transactionId || "").trim();
  if (!/^\d{4,40}$/.test(transactionId)) {
    return json({ error: "Enter a valid Apple transaction ID." }, 400);
  }

  try {
    const result = await appleTransactionInfo(env, transactionId);
    const verified = validateAppleTransaction(env, result, user.id);
    const entitlement = await applyAppleEntitlement(env, user, verified);
    const refreshedUser = await getCurrentUser(request, env);

    return json({
      ok: true,
      entitlement,
      user: refreshedUser
    });
  } catch (error) {
    console.warn(JSON.stringify({ event: "apple-purchase-verification-failed", reason: error instanceof Error ? error.message : "Unknown verification failure" }));
    return json({
      error:
        error instanceof Error
          ? error.message
          : String(error)
    }, 400);
  }
}

async function handleAppleBillingRefresh(request, env) {
  const user = await getCurrentUser(request, env);
  if (!user) {
    return json({ error: "Sign in to refresh subscription status." }, 401);
  }

  const config = appleBillingConfig(env);
  if (!config.ready) {
    return json({
      error: "Apple billing verification is not configured on the server yet.",
      code: "apple_billing_not_configured"
    }, 503);
  }

  await ensureAppleSubscriptionSchema(env);
  const row = await env.DB.prepare(
    `SELECT latest_transaction_id
     FROM apple_subscriptions
     WHERE user_id = ?
     LIMIT 1`
  ).bind(user.id).first();

  if (!row?.latest_transaction_id) {
    return json({
      ok: true,
      entitlement: null,
      user
    });
  }

  try {
    const result = await appleTransactionInfo(
      env,
      row.latest_transaction_id
    );
    const verified = validateAppleTransaction(env, result, user.id);
    const entitlement = await applyAppleEntitlement(env, user, verified);
    const refreshedUser = await getCurrentUser(request, env);

    return json({
      ok: true,
      entitlement,
      user: refreshedUser
    });
  } catch (error) {
    return json({
      error:
        error instanceof Error
          ? error.message
          : String(error)
    }, 400);
  }
}

async function handleAppleServerNotification(request, env) {
  const config = appleBillingConfig(env);
  if (!config.ready) {
    return json({
      error: "Apple billing verification is not configured."
    }, 503);
  }

  const body = await readJson(request);
  const notification = decodeAppleJwsPayload(body.signedPayload);
  const signedTransactionInfo =
    notification?.data?.signedTransactionInfo;

  if (!signedTransactionInfo) {
    return json({ ok: true, ignored: true });
  }

  const hintedTransaction =
    decodeAppleJwsPayload(signedTransactionInfo);
  const transactionId = String(
    hintedTransaction?.transactionId ||
    hintedTransaction?.originalTransactionId ||
    ""
  ).trim();

  if (!transactionId) {
    return json({ ok: true, ignored: true });
  }

  try {
    const result = await appleTransactionInfo(env, transactionId);
    const verified = validateAppleTransaction(env, result);

    await ensureAppleSubscriptionSchema(env);
    const linked = await env.DB.prepare(
      `SELECT u.id, u.email, u.display_name, u.role, u.status,
              u.marketing_opt_in, u.created_at, u.last_login_at,
              COALESCE(up.plan, 'free') AS plan,
              COALESCE(up.access_status, 'active') AS access_status,
              COALESCE(up.source, '') AS entitlement_source,
              up.expires_at AS entitlement_expires_at
       FROM apple_subscriptions a
       JOIN users u ON u.id = a.user_id
       LEFT JOIN user_products up
         ON up.user_id = u.id
         AND up.product_id = 'product_scenepilot'
       WHERE a.original_transaction_id = ?
       LIMIT 1`
    ).bind(verified.originalTransactionId).first();

    if (!linked) {
      return json({ ok: true, ignored: true });
    }

    await applyAppleEntitlement(
      env,
      publicUser(linked),
      verified
    );

    return json({ ok: true });
  } catch (error) {
    console.error(
      "Urban Director Studio Apple notification verification failed",
      error
    );
    return json({
      error: "Apple notification could not be verified."
    }, 400);
  }
}

async function handleRegister(request, env) {
  if (!env.DB) {
    return json({ error: "ICA D1 database is not bound to Urban Director Studio yet." }, 503);
  }

  const body = await readJson(request);

  const turnstileError = await verifyTurnstile(
    request,
    env,
    body.turnstileToken,
    "register"
  );

  if (turnstileError) return turnstileError;

  const email = normalizeEmail(body.email);
  const displayName = String(body.displayName || "").trim().slice(0, 100);
  const password = String(body.password || "");
  const marketingOptIn = body.marketingOptIn ? 1 : 0;

  if (body.termsAccepted !== true) {
    return json({ error: "Agree to the Urban Director Studio Terms, Privacy Policy, and Acceptable Use Policy before creating an account." }, 400);
  }

  if (!displayName) {
    return json({ error: "Enter your name." }, 400);
  }

  if (!/^\S+@\S+\.\S+$/.test(email)) {
    return json({ error: "Enter a valid email address." }, 400);
  }

  if (password.length < 8) {
    return json({ error: "Password must be at least 8 characters." }, 400);
  }

  await ensureScenePilotProduct(env);

  const existing = await env.DB.prepare(
    "SELECT id FROM users WHERE email = ? LIMIT 1"
  ).bind(email).first();

  if (existing) {
    return json({ error: "An account already exists for that email." }, 409);
  }

  const countRow = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM users"
  ).first();

  const isFirstUser = Number(countRow?.count || 0) === 0;
  const role = isFirstUser ? "owner" : "user";
  const plan = isFirstUser ? "pro" : "free";
  const accessStatus = isFirstUser ? "active" : "pending";
  const id = crypto.randomUUID();
  const now = Date.now();
  const passwordData = await hashPassword(password);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (
        id, email, display_name, password_hash, password_salt,
        role, status, marketing_opt_in, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    ).bind(
      id,
      email,
      displayName,
      passwordData.hash,
      passwordData.salt,
      role,
      marketingOptIn,
      now
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO user_products (
        user_id, product_id, plan, access_status, source, created_at
      ) VALUES (?, 'product_scenepilot', ?, ?, ?, ?)`
    ).bind(
      id,
      plan,
      accessStatus,
      isFirstUser ? "owner-bootstrap" : "signup",
      now
    )
  ]);

  const token = await createSession(env, id, request);

  const user = await getCurrentUser(
    new Request(request.url, {
      headers: {
        Cookie: `${SESSION_COOKIE}=${token}`
      }
    }),
    env
  );

  return json(
    {
      user,
      firstOwner: isFirstUser,
      pendingApproval: !isFirstUser,
      message: isFirstUser
        ? "Account created."
        : "Account created. Urban Director Studio access is waiting for administrator approval.",
      ...(isNativeAppRequest(request) ? { sessionToken: token } : {})
    },
    201,
    { "Set-Cookie": cookieForSession(token) }
  );
}

async function handleLogin(request, env) {
  if (!env.DB) {
    return json({ error: "ICA D1 database is not bound to Urban Director Studio yet." }, 503);
  }

  const body = await readJson(request);

  const turnstileError = await verifyTurnstile(
    request,
    env,
    body.turnstileToken,
    "login"
  );

  if (turnstileError) return turnstileError;

  const email = normalizeEmail(body.email);
  const password = String(body.password || "");

  const row = await env.DB.prepare(
    `SELECT
      id,
      email,
      password_hash,
      password_salt,
      status
    FROM users
    WHERE email = ?
    LIMIT 1`
  ).bind(email).first();

  if (!row || !(await verifyPassword(password, row.password_salt, row.password_hash))) {
    return json({ error: "Email or password is incorrect." }, 401);
  }

  if (row.status !== "active") {
    return json({ error: "This account is not active." }, 403);
  }

  const now = Date.now();

  await env.DB.prepare(
    "UPDATE users SET last_login_at = ? WHERE id = ?"
  ).bind(now, row.id).run();

  await env.DB.prepare(
    "DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?"
  ).bind(row.id, now).run();

  const token = await createSession(env, row.id, request);

  const user = await getCurrentUser(
    new Request(request.url, {
      headers: {
        Cookie: `${SESSION_COOKIE}=${token}`
      }
    }),
    env
  );

  return json(
    {
      user,
      accessMessage:
        user?.accessStatus === "pending"
          ? "Your Urban Director Studio access is waiting for approval."
          : user?.accessStatus === "suspended"
            ? "Urban Director Studio access is suspended for this account."
            : "",
      ...(isNativeAppRequest(request) ? { sessionToken: token } : {})
    },
    200,
    { "Set-Cookie": cookieForSession(token) }
  );
}

async function handleLogout(request, env) {
  const token =
    bearerToken(request) ||
    parseCookies(request)[SESSION_COOKIE];

  if (env.DB && token) {
    const sessionId = await sha256(token);
    await env.DB.prepare(
      "DELETE FROM sessions WHERE id = ?"
    ).bind(sessionId).run();
  }

  return json(
    { ok: true },
    200,
    { "Set-Cookie": clearSessionCookie() }
  );
}

async function handleMe(request, env) {
  if (!env.DB) {
    return json({ error: "ICA D1 database is not bound to Urban Director Studio yet." }, 503);
  }

  const user = await getCurrentUser(request, env);

  if (!user) {
    return json({ user: null }, 401);
  }

  return json({ user });
}

async function handleDeleteAccount(request, env) {
  if (!env.DB) {
    return json({ error: "Urban Director Studio database is unavailable." }, 503);
  }

  const user = await getCurrentUser(request, env);
  if (!user) {
    return json({ error: "Sign in before deleting your account." }, 401);
  }

  const body = await readJson(request);
  if (String(body.confirm || "") !== "DELETE") {
    return json({ error: "Type DELETE to confirm permanent account deletion." }, 400);
  }

  await ensureSignalTicketSchema(env);
  await ensureDcLiveSubmissionSchema(env);

  const userId = user.id;

  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM scenepilot_realtime_publications
       WHERE network_id IN (
         SELECT id FROM scenepilot_networks WHERE created_by = ?
       )`
    ).bind(userId),
    env.DB.prepare(
      `DELETE FROM scenepilot_broadcast_events
       WHERE network_id IN (
         SELECT id FROM scenepilot_networks WHERE created_by = ?
       )`
    ).bind(userId),
    env.DB.prepare(
      `DELETE FROM scenepilot_broadcast_destinations
       WHERE network_id IN (
         SELECT id FROM scenepilot_networks WHERE created_by = ?
       )`
    ).bind(userId),
    env.DB.prepare(
      `DELETE FROM dc_live_submission_tokens
       WHERE user_id = ?
          OR network_id IN (
            SELECT id FROM scenepilot_networks WHERE created_by = ?
          )`
    ).bind(userId, userId),
    env.DB.prepare(
      `DELETE FROM scenepilot_signal_tickets
       WHERE user_id = ?
          OR network_id IN (
            SELECT id FROM scenepilot_networks WHERE created_by = ?
          )`
    ).bind(userId, userId),
    env.DB.prepare(
      `DELETE FROM scenepilot_network_members
       WHERE network_id IN (
         SELECT id FROM scenepilot_networks WHERE created_by = ?
       )`
    ).bind(userId),
    env.DB.prepare(
      "DELETE FROM scenepilot_network_members WHERE user_id = ?"
    ).bind(userId),
    env.DB.prepare(
      "DELETE FROM scenepilot_networks WHERE created_by = ?"
    ).bind(userId),
    env.DB.prepare(
      "UPDATE email_campaigns SET created_by = NULL WHERE created_by = ?"
    ).bind(userId),
    env.DB.prepare(
      "DELETE FROM user_products WHERE user_id = ?"
    ).bind(userId),
    env.DB.prepare(
      "DELETE FROM sessions WHERE user_id = ?"
    ).bind(userId),
    env.DB.prepare(
      "DELETE FROM users WHERE id = ?"
    ).bind(userId)
  ]);

  return json(
    { ok: true, deleted: true },
    200,
    { "Set-Cookie": clearSessionCookie() }
  );
}

async function ensureDcLiveSubmissionSchema(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS dc_live_submission_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      network_id TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES scenepilot_networks(id) ON DELETE SET NULL
    )`
  ).run();

  await env.DB.prepare(
    `CREATE INDEX IF NOT EXISTS dc_live_submission_tokens_expiry_idx
     ON dc_live_submission_tokens(expires_at)`
  ).run();
}

export async function handleDcLiveSubmissionTicket(request, env) {
  const auth = await requireScenePilotNetworkMember(request, env);
  if (auth.response) return auth.response;

  if (auth.user?.role !== "owner") {
    return json({ error: "DC Live publishing is reserved for the ICA owner." }, 403);
  }
  await ensureDcLiveSubmissionSchema(env);

  const token = randomToken(32);
  const tokenHash = await sha256(token);
  const now = Date.now();
  const expiresAt = now + 6 * 60 * 60 * 1000;

  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM dc_live_submission_tokens WHERE expires_at <= ?"
    ).bind(now),
    env.DB.prepare(
      `INSERT INTO dc_live_submission_tokens (
        token_hash, user_id, network_id, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?)`
    ).bind(tokenHash, auth.user.id, auth.network.id, expiresAt, now)
  ]);

  return json({
    token,
    expiresAt,
    creator: {
      id: auth.user.id,
      email: auth.user.email,
      displayName: auth.user.displayName || "",
      role: auth.user.role || "user"
    },
    network: {
      id: auth.network.id,
      name: auth.network.name
    }
  }, 201);
}

export async function handleDcLiveVerifyTicket(request, env) {
  await ensureDcLiveSubmissionSchema(env);
  const authorization = String(request.headers.get("Authorization") || "");
  const token = authorization.toLowerCase().startsWith("bearer ")
    ? authorization.slice(7).trim()
    : "";

  if (!token) {
    return json({ valid: false, error: "Submission ticket required." }, 401);
  }

  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT
      t.user_id,
      t.network_id,
      t.expires_at,
      u.email,
      u.display_name,
      u.role,
      u.status,
      COALESCE(up.access_status, 'active') AS access_status,
      n.name AS network_name
    FROM dc_live_submission_tokens t
    JOIN users u ON u.id = t.user_id
    LEFT JOIN user_products up
      ON up.user_id = u.id
      AND up.product_id = 'product_scenepilot'
    LEFT JOIN scenepilot_networks n ON n.id = t.network_id
    WHERE t.token_hash = ?
      AND t.expires_at > ?
    LIMIT 1`
  ).bind(tokenHash, Date.now()).first();

  if (
    !row ||
    row.status !== "active" ||
    row.access_status !== "active" ||
    row.role !== "owner"
  ) {
    return json({ valid: false, error: "Submission ticket is invalid or expired." }, 401);
  }

  return json({
    valid: true,
    expiresAt: row.expires_at,
    creator: {
      id: row.user_id,
      email: row.email,
      displayName: row.display_name || "",
      role: row.role || "user"
    },
    network: {
      id: row.network_id || "",
      name: row.network_name || "Urban Director Studio Network"
    }
  });
}

async function handleAdminUsers(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth.response) return auth.response;

  const result = await env.DB.prepare(
    `SELECT
      u.id,
      u.email,
      u.display_name,
      u.role,
      u.status,
      u.marketing_opt_in,
      u.created_at,
      u.last_login_at,
      COALESCE(up.plan, 'free') AS plan,
      COALESCE(up.access_status, 'active') AS access_status
    FROM users u
    LEFT JOIN user_products up
      ON up.user_id = u.id
      AND up.product_id = 'product_scenepilot'
    ORDER BY u.created_at DESC`
  ).all();

  return json({
    users: (result.results || []).map(publicUser)
  });
}

async function handleAdminAccess(request, env, userId) {
  const auth = await requireAdmin(request, env);
  if (auth.response) return auth.response;

  const body = await readJson(request);
  const allowedPlans = new Set(["beta", "free", "ambassador", "pro"]);
  const allowedAccess = new Set(["pending", "active", "suspended"]);
  const allowedRoles = new Set(["user", "admin"]);

  const plan = allowedPlans.has(body.plan) ? body.plan : "free";
  const accessStatus = allowedAccess.has(body.accessStatus) ? body.accessStatus : "pending";
  const role = allowedRoles.has(body.role) ? body.role : "user";
  const now = Date.now();

  if (auth.user.id === userId) {
    await env.DB.prepare(
      `INSERT INTO user_products (
        user_id, product_id, plan, access_status, source, created_at
      ) VALUES (?, 'product_scenepilot', ?, ?, 'admin', ?)
      ON CONFLICT(user_id, product_id)
      DO UPDATE SET
        plan = excluded.plan,
        access_status = excluded.access_status`
    ).bind(userId, plan, accessStatus, now).run();

    return json({ ok: true });
  }

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE users SET role = ? WHERE id = ? AND role != 'owner'"
    ).bind(role, userId),
    env.DB.prepare(
      `INSERT INTO user_products (
        user_id, product_id, plan, access_status, source, created_at
      ) VALUES (?, 'product_scenepilot', ?, ?, 'admin', ?)
      ON CONFLICT(user_id, product_id)
      DO UPDATE SET
        plan = excluded.plan,
        access_status = excluded.access_status`
    ).bind(userId, plan, accessStatus, now)
  ]);

  return json({ ok: true });
}

async function handleReleaseReadiness(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth.response) return auth.response;

  const checks = [];
  const add = (id, ok, detail, blocking = true) => {
    checks.push({ id, ok: Boolean(ok), detail, blocking });
  };

  let databaseReady = false;
  try {
    await env.DB.prepare("SELECT 1 AS ok").first();
    await ensureAppleSubscriptionSchema(env);
    await ensureCameraInviteSchema(env);
    await ensureRealtimeViewerSchema(env);
    databaseReady = true;
  } catch (error) {
    add("database", false, error instanceof Error ? error.message : String(error));
  }

  if (databaseReady) {
    add("database", true, "D1 is reachable and release tables are available.");
  }

  const stripe = stripeConfig(env);
  add("stripe-web-billing", stripe.ready, stripe.ready ? "Stripe checkout, webhooks and monthly price are configured." : "Stripe secret, monthly Price ID and webhook signing secret are required for web subscriptions.", true);

  const apple = appleBillingConfig(env);
  add(
    "apple-billing",
    apple.ready,
    apple.ready
      ? "App Store Server API credentials are configured."
      : "App Store Server API credentials are still required in Cloudflare.",
    true
  );

  const realtime = realtimeConfig(env);
  add(
    "realtime",
    realtime.ready,
    realtime.ready
      ? `Cloudflare Realtime is configured with a ${realtime.viewerLimit}-viewer low-latency ceiling.`
      : "Cloudflare Realtime credentials are not fully configured.",
    true
  );

  add(
    "turnstile",
    Boolean(String(env.TURNSTILE_SECRET_KEY || "").trim()),
    String(env.TURNSTILE_SECRET_KEY || "").trim()
      ? "Turnstile server verification is configured."
      : "Turnstile secret is missing.",
    true
  );

  add(
    "broadcast-encryption",
    Boolean(String(env.BROADCAST_CONFIG_KEY || "").trim()),
    String(env.BROADCAST_CONFIG_KEY || "").trim()
      ? "Broadcast destination credentials are encrypted with a server secret."
      : "Broadcast destination encryption secret is missing.",
    true
  );

  const encoderBase = String(env.ENCODER_API_URL || "").trim().replace(/\/+$/, "");
  let encoderOk = false;
  let encoderDetail = encoderBase
    ? "Encoder health check did not respond."
    : "Encoder API URL is not configured.";

  if (encoderBase) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const response = await fetch(`${encoderBase}/health`, {
        headers: String(env.ENCODER_API_TOKEN || "").trim()
          ? { Authorization: `Bearer ${String(env.ENCODER_API_TOKEN).trim()}` }
          : {},
        signal: controller.signal
      });
      clearTimeout(timeout);
      const data = await response.json().catch(() => ({}));
      encoderOk = Boolean(response.ok && data?.ok);
      encoderDetail = encoderOk
        ? `Encoder online; ${Number(data.activeJobs || 0)} active job(s).`
        : `Encoder health returned HTTP ${response.status}.`;
    } catch (error) {
      encoderDetail =
        error instanceof Error ? error.message : String(error);
    }
  }

  add("encoder", encoderOk, encoderDetail, true);

  let reviewReady = false;
  if (databaseReady) {
    try {
      const row = await env.DB.prepare(
        `SELECT up.access_status, up.expires_at
         FROM users u
         JOIN user_products up ON up.user_id = u.id
         WHERE u.email = ?
           AND up.product_id = 'product_scenepilot'
         LIMIT 1`
      ).bind("appreview@icomputeranything.com").first();
      reviewReady = Boolean(
        row?.access_status === "active" &&
        Number(row?.expires_at || 0) > Date.now()
      );
    } catch {}
  }

  add(
    "app-review-account",
    reviewReady,
    reviewReady
      ? "Temporary Apple App Review Pro account is active."
      : "Generate the Apple App Review login from Admin before submission.",
    false
  );

  const blockers = checks.filter(check => check.blocking && !check.ok);

  return json({
    ok: blockers.length === 0,
    ready: blockers.length === 0,
    checkedAt: Date.now(),
    blockers: blockers.map(check => check.id),
    checks
  });
}
async function handleAppReviewAccount(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth.response) return auth.response;

  const email = "appreview@icomputeranything.com";
  const displayName = "Apple App Review";
  const password = `UDS-${randomToken(10)}-A7!`;
  const passwordData = await hashPassword(password);
  const now = Date.now();
  const expiresAt = now + 45 * 24 * 60 * 60 * 1000;

  await ensureScenePilotProduct(env);

  const existing = await env.DB.prepare(
    "SELECT id FROM users WHERE email = ? LIMIT 1"
  ).bind(email).first();

  const userId = existing?.id || crypto.randomUUID();

  if (existing?.id) {
    await env.DB.prepare(
      `UPDATE users
       SET display_name = ?,
           password_hash = ?,
           password_salt = ?,
           role = 'user',
           status = 'active'
       WHERE id = ?`
    ).bind(
      displayName,
      passwordData.hash,
      passwordData.salt,
      userId
    ).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO users (
        id,
        email,
        display_name,
        password_hash,
        password_salt,
        role,
        status,
        marketing_opt_in,
        created_at
      ) VALUES (?, ?, ?, ?, ?, 'user', 'active', 0, ?)`
    ).bind(
      userId,
      email,
      displayName,
      passwordData.hash,
      passwordData.salt,
      now
    ).run();
  }

  await env.DB.prepare(
    `INSERT INTO user_products (
      user_id,
      product_id,
      plan,
      access_status,
      source,
      created_at,
      expires_at
    ) VALUES (?, 'product_scenepilot', 'pro', 'active', 'app-review', ?, ?)
    ON CONFLICT(user_id, product_id) DO UPDATE SET
      plan = 'pro',
      access_status = 'active',
      source = 'app-review',
      expires_at = excluded.expires_at`
  ).bind(userId, now, expiresAt).run();

  await env.DB.prepare(
    "DELETE FROM sessions WHERE user_id = ?"
  ).bind(userId).run();

  const network = await ensureUserScenePilotNetwork(env, {
    id: userId,
    email,
    displayName,
    role: "user"
  });

  return json({
    ok: true,
    reviewAccount: {
      email,
      password,
      expiresAt,
      networkId: network?.id || null,
      networkName: network?.name || null
    },
    note:
      "The password is shown only now. Regenerate this review account if you need a new password."
  });
}

async function handleCampaigns(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth.response) return auth.response;

  if (request.method === "GET") {
    const result = await env.DB.prepare(
      `SELECT id, subject, body_text, status, created_at, sent_at
       FROM email_campaigns
       ORDER BY created_at DESC
       LIMIT 50`
    ).all();

    return json({
      campaigns: (result.results || []).map(row => ({
        id: row.id,
        subject: row.subject,
        bodyText: row.body_text,
        status: row.status,
        createdAt: row.created_at,
        sentAt: row.sent_at
      }))
    });
  }

  const body = await readJson(request);
  const subject = String(body.subject || "").trim().slice(0, 180);
  const bodyText = String(body.bodyText || "").trim().slice(0, 20000);

  if (!subject || !bodyText) {
    return json({ error: "Campaign subject and message are required." }, 400);
  }

  const id = crypto.randomUUID();
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO email_campaigns (
      id, subject, body_text, status, created_by, created_at
    ) VALUES (?, ?, ?, 'draft', ?, ?)`
  ).bind(
    id,
    subject,
    bodyText,
    auth.user.id,
    now
  ).run();

  return json({
    campaign: {
      id,
      subject,
      bodyText,
      status: "draft",
      createdAt: now
    }
  }, 201);
}

export class ScenePilotRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map();
    this.cameras = new Map();
    this.activeDirectorId = null;
    this.liveSlots = [];
    this.audienceMessages = [];
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Urban Director Studio WebSocket endpoint", { status: 426 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    server.accept();

    const session = {
      id: crypto.randomUUID(),
      ws: server,
      role: null,
      isGuest: request.headers.get("X-ScenePilot-Guest") === "1",
      canDirect: request.headers.get("X-ScenePilot-Can-Direct") === "1",
      userId: request.headers.get("X-ScenePilot-User-Id") || null,
      displayName: request.headers.get("X-ScenePilot-Display-Name") || "",
      lastSeenAt: Date.now()
    };

    this.sessions.set(session.id, session);

    server.addEventListener("message", event => {
      this.handleMessage(session, event.data);
    });

    server.addEventListener("close", () => {
      this.removeSession(session);
    });

    server.addEventListener("error", () => {
      this.removeSession(session);
    });

    this.send(session, "session:ready", {
      socketId: session.id
    });

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  send(session, event, payload) {
    if (!session?.ws) return;

    try {
      session.ws.send(JSON.stringify({ event, payload }));
    } catch {}
  }

  getActiveDirector() {
    if (!this.activeDirectorId) return null;

    const director = this.sessions.get(this.activeDirectorId) || null;

    if (!director) {
      this.activeDirectorId = null;
      return null;
    }

    // Mobile browsers suspend JS when Safari/iPad is backgrounded. The socket
    // may remain open while heartbeats pause; evicting the entire session after
    // 15 seconds orphaned a connected Director permanently. Retire only its
    // lease, keep the session registered, and let the client reclaim the room.
    if (Date.now() - director.lastSeenAt > 90000) {
      this.activeDirectorId = null;
      director.role = "standby";
      this.send(director, "director:available", {
        reason: "lease_expired",
        message: "Director session paused. Reconnecting your production room."
      });
      return null;
    }

    return director;
  }

  pruneCameraSessions(now = Date.now()) {
    for (const session of [...this.sessions.values()]) {
      if (session.role !== "camera") continue;
      const closed = typeof session.ws?.readyState === "number" && session.ws.readyState >= 2;
      const expired = Number.isFinite(session.lastSeenAt) && now - session.lastSeenAt > 45000;
      if (!closed && !expired) continue;
      this.removeSession(session);
      try { session.ws?.close?.(1000, "Camera session expired; reconnect to rejoin"); } catch {}
    }
  }

  assignSlot(_requestedSlot, sessionId) {
    const allowed = [1, 2, 3, 4, 5, 6, 7, 8, 9];

    const used = new Set(
      [...this.cameras.values()]
        .filter(camera => camera.socketId !== sessionId)
        .map(camera => Number(camera.slotId))
        .filter(Number.isFinite)
    );

    return allowed.find(slot => !used.has(slot)) || null;
  }

  resetProductionSession() {
    // Reclaiming Director must not renumber physical inputs beneath Program.
    this.liveSlots = [];
    for (const camera of this.cameras.values()) {
      const cameraSession = this.sessions.get(camera.socketId);
      if (!cameraSession) continue;
      this.send(cameraSession, "camera:registered", { slotId: camera.slotId, directorAvailable: true });
      this.send(cameraSession, "program:update", { liveSlots: [] });
    }
  }

  sendChatMessage(session, payload) {
    const text = String(payload.text || "").trim().slice(0, 500);
    if (!text) return;

    const now = Date.now();

    if (session.role === "camera") {
      const director = this.getActiveDirector();

      if (!director) {
        this.send(session, "chat:error", {
          error: "Director is not connected."
        });
        return;
      }

      const camera = this.cameras.get(session.id);

      const message = {
        id: crypto.randomUUID(),
        text,
        ts: now,
        fromRole: "camera",
        fromId: session.id,
        fromName: camera?.name || "CAMERA",
        cameraId: session.id,
        slotId: camera?.slotId || null
      };

      this.send(director, "chat:message", message);
      this.send(session, "chat:message", message);
      return;
    }

    if (
      session.role === "director" &&
      this.activeDirectorId === session.id
    ) {
      const targetId = payload.target || null;

      const message = {
        id: crypto.randomUUID(),
        text,
        ts: now,
        fromRole: "director",
        fromId: session.id,
        fromName: session.displayName || "DIRECTOR",
        cameraId: targetId,
        target: targetId || "all"
      };

      if (targetId) {
        const target = this.sessions.get(targetId);
        if (target?.role === "camera") {
          this.send(target, "chat:message", message);
        }
      } else {
        for (const candidate of this.sessions.values()) {
          if (candidate.role === "camera") {
            this.send(candidate, "chat:message", message);
          }
        }
      }

      this.send(session, "chat:message", message);
    }
  }

  handleMessage(session, raw) {
    // A delayed message from an expired socket cannot resurrect a ghost source.
    if (!this.sessions.has(session.id)) return;
    let message;

    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }

    const event = message?.event;
    const payload = message?.payload || {};

    session.lastSeenAt = Date.now();
    this.pruneCameraSessions();

    if (event === "session:heartbeat") {
      // Acknowledged heartbeats let Safari clients detect half-open sockets
      // that otherwise look CONNECTED despite losing all room messages.
      this.send(session, "session:pong", { ts: Date.now() });
      // A resumed Director can reclaim after an old lease expires.
      this.getActiveDirector();
      return;
    }

    // Separate private audio signaling; never route these tracks into Program.
    if (["guest-talk:offer","guest-talk:answer","guest-talk:ice","guest-talk:end"].includes(event)) {
      const target=this.sessions.get(payload.target);
      if(!target)return;
      const isDirector=session.role==="director" && this.activeDirectorId===session.id;
      const isWaitingGuest=c=>c?.isGuest && c.role==="guest-waiting";
      const outgoing=isDirector && isWaitingGuest(target);
      const incoming=isWaitingGuest(session) && target.id===this.activeDirectorId && target.role==="director";
      if(!outgoing&&!incoming)return;
      if(event==="guest-talk:offer"&&!outgoing)return;
      if(event==="guest-talk:answer"&&!incoming)return;
      this.send(target,event,{from:session.id,description:payload.description,candidate:payload.candidate});
      return;
    }
        // Public guest credentials never grant operator or director privileges.
    if (session.isGuest) {
      if (event === "audience:join" && !session.role) {
        if ([...this.sessions.values()].filter(s=>s.isGuest).length > 200) { session.ws.close(1008,"Room full"); return; }
        session.role = "audience";
        session.guestName = String(payload.name || "Viewer").trim().slice(0,60) || "Viewer";
        this.send(session,"audience:ready",{id:session.id,messages:this.audienceMessages}); return;
      }
      if (event === "audience:chat" && ["audience","guest-waiting","camera"].includes(session.role)) {
        if (Date.now()-(session.lastAudienceMessage||0)<2000) return;
        const body=String(payload.text||"").trim().slice(0,500); if(!body)return;
        session.lastAudienceMessage=Date.now();
        this.publishAudienceMessage({id:crypto.randomUUID(),senderId:session.id,name:session.guestName,text:body,source:"Urban Director",at:Date.now()}); return;
      }
      if (event === "guest:join" && (!session.role || session.role === "audience")) {
        if ([...this.sessions.values()].filter(s => s.role === "guest-waiting").length >= 24) {
          this.send(session, "guest:status", { status: "full" }); session.ws.close(1008, "Lobby full"); return;
        }
        session.role = "guest-waiting";
        session.guestName = String(payload.name || "Guest").trim().slice(0, 60) || "Guest";
        session.guestMode = payload.mode === "audio" ? "audio" : "video";
        this.send(session, "guest:status", { status: "waiting" });
        this.sendGuestList();
        return;
      }
      if (session.role !== "camera" || !["webrtc:answer", "webrtc:ice", "camera:request-offer"].includes(event)) return;
    }
    if (["audience:list","audience:invite","audience:chat","audience:remove"].includes(event)) {
      if(session.role!=="director" || this.activeDirectorId!==session.id)return;
      if(event==="audience:list")this.send(session,"audience:history",this.audienceMessages);
      if(event==="audience:invite"){const viewer=this.sessions.get(payload.id);if(viewer?.isGuest && viewer.role==="audience")this.send(viewer,"audience:invited",{});}
      if(event==="audience:chat"){const body=String(payload.text||"").trim().slice(0,500);if(body)this.publishAudienceMessage({id:crypto.randomUUID(),name:"Director",text:body,source:"Urban Director",at:Date.now()});}
      if(event==="audience:remove"){this.audienceMessages=this.audienceMessages.filter(m=>m.id!==payload.id);this.broadcastAudience("audience:history",this.audienceMessages);}
      return;
    }
    if (event === "guest:list" || event === "guest:admit" || event === "guest:disconnect") {
      if (session.role !== "director" || this.activeDirectorId !== session.id) return;
      const guest = this.sessions.get(payload.id);
      if (event === "guest:admit" && guest?.isGuest && guest.role === "guest-waiting") {
        const slotId = this.assignSlot(null, guest.id);
        if (!slotId) { this.send(session, "guest:error", {message:"All camera slots are occupied."}); return; }
        this.send(guest,"guest-talk:end",{from:session.id});
        guest.role = "camera";
        const camera = { socketId: guest.id, name: guest.guestName, slotId, connected: true, guest: true, guestMode: guest.guestMode };
        this.cameras.set(guest.id, camera);
        this.send(guest, "guest:status", {status:"admitted"});
        this.send(session, "camera:joined", camera);
      }
      if (event === "guest:disconnect" && guest?.isGuest) {
        this.send(guest, "guest:status", {status:"ended"});
        this.removeSession(guest);
        try { guest.ws.close(1000, "Guest disconnected"); } catch {}
      }
      this.sendGuestList();
      return;
    }

    if (event === "director:join") {
      if (!session.canDirect || session.role === "camera") {
        this.send(session, "director:denied", {
          reason: "auth_required",
          message: "A signed-in Urban Director Studio account is required for Director mode."
        });
        return;
      }

      const currentDirector = this.getActiveDirector();

      if (currentDirector && currentDirector.id !== session.id) {
        // A second tab/device belonging to the SAME signed-in account may
        // take over an abandoned foreground session. Never let a different
        // user's connection steal the production.
        if (currentDirector.userId && session.userId &&
            currentDirector.userId === session.userId) {
          currentDirector.role = "standby";
          this.send(currentDirector, "director:denied", {
            reason: "director_replaced",
            message: "Director control moved to your other open device."
          });
          this.activeDirectorId = null;
        } else {
          session.role = "standby";
          this.send(session, "director:denied", {
            reason: "director_in_use",
            message: "This production already has an active Director."
          });
          return;
        }
      }

      const alreadyActive = currentDirector?.id === session.id;
      session.role = "director";
      this.activeDirectorId = session.id;

      // Reclaiming the same Director after Safari resumes is idempotent:
      // don't rename sources or reset Program on every tab focus.
      if (!alreadyActive) this.resetProductionSession();

      console.log(JSON.stringify({ event: "director-link", stage: "director-joined", cameras: this.cameras.size }));
      this.send(session, "director:granted", {
        socketId: session.id
      });
      this.sendGuestList();

      this.send(
        session,
        "room:cameras",
        [...this.cameras.values()]
      );

      for (const candidate of this.sessions.values()) {
        if (candidate.role === "camera") {
          this.send(candidate, "intercom:director", {
            directorId: session.id
          });
        }
      }

      return;
    }

    if (event === "director:focus") {
      if (
        session.role === "director" &&
        this.activeDirectorId === session.id
      ) {
        this.send(
          session,
          "room:cameras",
          [...this.cameras.values()]
        );
      }

      return;
    }

    if (event === "camera:join") {
      if (session.role === "director") {
        return;
      }

      let recoverySlot = null;
      const clientId = String(payload.clientId || session.cameraClientId || "");
      if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(clientId)) {
        // The random recovery ID is never broadcast, and is scoped to this
        // already-authenticated company/room. Shared invite tokens are NOT IDs.
        for (const prior of [...this.sessions.values()]) {
          if (prior.id === session.id || prior.role !== "camera" || prior.cameraClientId !== clientId) continue;
          recoverySlot = this.cameras.get(prior.id)?.slotId || null;
          this.send(prior, "camera:replaced", { message: "This camera was opened in another window. Reconnect here only if you want to move it back." });
          this.removeSession(prior);
          try { prior.ws?.close?.(1000, "Camera reconnected in another session"); } catch {}
        }
        session.cameraClientId = clientId;
      }

      const priorSlot = this.cameras.get(session.id)?.slotId || recoverySlot;
      const slotFree = priorSlot && ![...this.cameras.values()].some(camera => camera.socketId !== session.id && camera.slotId === priorSlot);
      const slotId = slotFree ? priorSlot : this.assignSlot(payload.slotId, session.id);

      if (!slotId) {
        session.role = "waiting-camera";
        this.send(session, "camera:rejected", { reason: "room_full", message: "All nine camera slots are in use. Disconnect a camera before joining another." });
        return;
      }
      session.role = "camera";

      const camera = {
        socketId: session.id,
        name: `USER ${String(slotId).padStart(2, "0")}`,
        connected: true,
        slotId,
        battery: null,
        charging: null,
        network: null,
        telemetryConsent: false,
        telemetrySupport: null
      };

      this.cameras.set(session.id, camera);

      const director = this.getActiveDirector();

      if (director) {
        this.send(director, "camera:joined", camera);
      }

      console.log(JSON.stringify({ event: "director-link", stage: "camera-joined", directorAvailable: Boolean(director) }));
      this.send(session, "camera:registered", {
        slotId,
        directorAvailable: Boolean(director)
      });

      this.send(session, "intercom:director", {
        directorId: director?.id || null
      });

      if (this.liveSlots.length) {
        this.send(session, "program:update", {
          liveSlots: this.liveSlots
        });
      }

      return;
    }

    if (event === "camera:request-offer") {
      // A camera with a working signaling socket may still have no WebRTC
      // media connection. Let it ask the active Director to re-offer, without
      // letting the camera address arbitrary sessions or flood the Director.
      if (session.role !== "camera" || !this.cameras.has(session.id)) return;
      const now = Date.now();
      if (now - (session.lastCameraReofferAt || 0) < 5000) return;
      session.lastCameraReofferAt = now;

      const director = this.getActiveDirector();
      if (director) {
        this.send(director, "camera:reoffer-requested", {
          socketId: session.id
        });
      }
      return;
    }

    if (event === "camera:telemetry") {
      if (session.role !== "camera") return;

      const camera = this.cameras.get(session.id);
      if (!camera) return;

      camera.telemetryConsent = payload.telemetryConsent === true;
      camera.telemetrySupport =
        payload.support && typeof payload.support === "object"
          ? {
              battery: Boolean(payload.support.battery),
              network: Boolean(payload.support.network)
            }
          : null;

      camera.battery =
        camera.telemetryConsent && Number.isFinite(payload.battery)
          ? Math.max(0, Math.min(100, Number(payload.battery)))
          : null;
      camera.charging =
        camera.telemetryConsent && typeof payload.charging === "boolean"
          ? payload.charging
          : null;
      camera.network =
        camera.telemetryConsent &&
        payload.network &&
        typeof payload.network === "object"
          ? {
              bars: Number.isFinite(payload.network.bars)
                ? Math.max(1, Math.min(4, Number(payload.network.bars)))
                : null,
              downlink: Number.isFinite(payload.network.downlink)
                ? Number(payload.network.downlink)
                : null,
              rtt: Number.isFinite(payload.network.rtt)
                ? Number(payload.network.rtt)
                : null,
              effectiveType: payload.network.effectiveType
                ? String(payload.network.effectiveType).slice(0, 20)
                : null
            }
          : null;

      const director = this.getActiveDirector();
      if (director) {
        this.send(director, "camera:telemetry", {
          socketId: session.id,
          battery: camera.battery,
          charging: camera.charging,
          network: camera.network,
          telemetryConsent: camera.telemetryConsent,
          support: camera.telemetrySupport
        });
      }

      return;
    }

    if (event === "chat:send") {
      this.sendChatMessage(session, payload);
      return;
    }

    if (event === "camera:control") {
      if (
        session.role !== "director" ||
        this.activeDirectorId !== session.id
      ) {
        return;
      }

      const target = this.sessions.get(payload.target);
      if (!target || target.role !== "camera") return;
      if (payload.command !== "zoom" && payload.command !== "torch") return;

      if (payload.command === "zoom") {
        this.send(target, "camera:control", {
          command: "zoom",
          action: payload.action === "start" ? "start" : "stop",
          direction: Number(payload.direction) < 0 ? -1 : 1
        });
        return;
      }

      this.send(target, "camera:control", {
        command: "torch",
        enabled: Boolean(payload.enabled)
      });

      return;
    }

    if (event === "intercom:ptt") {
      const active = payload.active === true;

      if (
        session.role === "director" &&
        this.activeDirectorId === session.id
      ) {
        const targetId = payload.target || null;
        const outgoing = {
          from: session.id,
          fromRole: "director",
          active
        };

        if (targetId) {
          const target = this.sessions.get(targetId);
          if (target?.role === "camera") {
            this.send(target, "intercom:ptt", outgoing);
          }
        } else {
          for (const candidate of this.sessions.values()) {
            if (candidate.role === "camera") {
              this.send(candidate, "intercom:ptt", outgoing);
            }
          }
        }

        return;
      }

      if (session.role === "camera") {
        const director = this.getActiveDirector();
        if (!director) return;

        const camera = this.cameras.get(session.id);

        this.send(director, "intercom:ptt", {
          from: session.id,
          fromRole: "camera",
          active,
          slotId: camera?.slotId || null
        });
      }

      return;
    }

    if (
      event === "intercom:offer" ||
      event === "intercom:answer" ||
      event === "intercom:ice"
    ) {
      const target = this.sessions.get(payload.target);
      if (!target) return;

      const directorToCamera =
        session.role === "director" &&
        this.activeDirectorId === session.id &&
        target.role === "camera";

      const cameraToDirector =
        session.role === "camera" &&
        target.id === this.activeDirectorId &&
        target.role === "director";

      if (!directorToCamera && !cameraToDirector) return;

      const forwarded = {
        ...payload,
        from: session.id
      };

      delete forwarded.target;

      this.send(target, event, forwarded);
      return;
    }

    if (
      event === "program:update" &&
      session.role === "director" &&
      this.activeDirectorId === session.id
    ) {
      this.liveSlots = Array.isArray(payload.liveSlots)
        ? [...new Set(payload.liveSlots.map(Number).filter(slot => Number.isInteger(slot) && slot >= 1 && slot <= 9))]
        : [];

      for (const candidate of this.sessions.values()) {
        if (candidate.role === "camera") {
          this.send(candidate, "program:update", {
            liveSlots: this.liveSlots
          });
        }
      }

      return;
    }

    if (
      event === "webrtc:offer" ||
      event === "webrtc:answer" ||
      event === "webrtc:ice"
    ) {
      const target = this.sessions.get(payload.target);
      if (!target) return;

      // Camera SDP and ICE must only travel between the active Director and
      // one of its registered camera sessions in this production room.
      const fromDirector =
        session.role === "director" &&
        this.activeDirectorId === session.id &&
        target.role === "camera" &&
        this.cameras.has(target.id);
      const fromCamera =
        session.role === "camera" &&
        this.cameras.has(session.id) &&
        target.id === this.activeDirectorId &&
        target.role === "director";
      if (!fromDirector && !fromCamera) return;

      const forwarded = {
        ...payload,
        from: session.id
      };

      delete forwarded.target;

      if (event !== "webrtc:ice") console.log(JSON.stringify({ event: "director-link", stage: event, fromRole: session.role }));
      this.send(target, event, forwarded);
    }
  }

  broadcastAudience(event,payload) {
    for(const s of this.sessions.values())if(s.id===this.activeDirectorId || (s.isGuest && s.role))this.send(s,event,payload);
  }
  publishAudienceMessage(message) {
    this.audienceMessages=[...this.audienceMessages,message].slice(-100);
    this.broadcastAudience("audience:message",message);
  }
  sendGuestList() {
    this.send(this.getActiveDirector(), "guest:list", [...this.sessions.values()].filter(s => s.isGuest && ["guest-waiting","camera"].includes(s.role)).map(s => ({id:s.id,name:s.guestName,mode:s.guestMode,status:s.role === "camera" ? "admitted" : "waiting"})));
  }

  removeSession(session) {
    if (!this.sessions.has(session.id)) return;

    this.sessions.delete(session.id);
    if (session.isGuest) this.sendGuestList();

    if (session.role === "camera") {
      const removedSlot = this.cameras.get(session.id)?.slotId;
      this.cameras.delete(session.id);
      if (this.liveSlots.includes(removedSlot)) {
        this.liveSlots = this.liveSlots.filter(slot => slot !== removedSlot);
        for (const cameraSession of this.sessions.values()) {
          if (cameraSession.role === "camera") this.send(cameraSession, "program:update", { liveSlots: this.liveSlots });
        }
      }

      for (const candidate of this.sessions.values()) {
        if (candidate.role === "director") {
          this.send(candidate, "camera:left", {
            socketId: session.id
          });
        }
      }
    }

    if (this.activeDirectorId === session.id) {
      this.activeDirectorId = null;

      for (const candidate of this.sessions.values()) {
        if (candidate.role === "camera") {
          this.send(candidate, "intercom:director", {
            directorId: null
          });
        }

        if (candidate.role === "standby") {
          this.send(candidate, "director:available", {
            message: "The Director position is available. Refresh to claim it."
          });
        }
      }
    }
  }
}


function slugifyNetwork(value = "") {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50) || "network";
}

async function ensureScenePilotNetworkSchema(env) {
  if (!env.DB) {
    throw new Error("Urban Director Studio database is unavailable.");
  }

  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS scenepilot_networks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        join_token TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'active',
        created_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
      )`
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS scenepilot_network_members (
        network_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (network_id, user_id),
        FOREIGN KEY (network_id) REFERENCES scenepilot_networks(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )`
    ),
    env.DB.prepare(
      `CREATE INDEX IF NOT EXISTS idx_scenepilot_network_members_user
       ON scenepilot_network_members(user_id)`
    ),
    env.DB.prepare(
      `CREATE INDEX IF NOT EXISTS idx_scenepilot_networks_status
       ON scenepilot_networks(status)`
    )
  ]);
}

async function getUserScenePilotNetwork(env, userId) {
  await ensureScenePilotNetworkSchema(env);
  return env.DB.prepare(
    `SELECT
      n.id,
      n.name,
      n.slug,
      n.join_token,
      n.status,
      m.role AS member_role
    FROM scenepilot_network_members m
    JOIN scenepilot_networks n ON n.id = m.network_id
    WHERE m.user_id = ?
      AND n.status = 'active'
    ORDER BY m.created_at ASC
    LIMIT 1`
  ).bind(userId).first();
}

async function ensureUserScenePilotNetwork(env, user) {
  let network = await getUserScenePilotNetwork(env, user.id);
  if (network) return network;

  const now = Date.now();
  const id = crypto.randomUUID();
  const baseName =
    user.role === "owner"
      ? "ICA Owner Network"
      : `${user.displayName || user.email || "Urban Director Studio"} Network`;
  const slug = `${slugifyNetwork(baseName)}-${id.slice(0, 6)}`;
  const joinToken = randomToken(24);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO scenepilot_networks (
        id, name, slug, join_token, status, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`
    ).bind(id, baseName, slug, joinToken, user.id, now, now),
    env.DB.prepare(
      `INSERT INTO scenepilot_network_members (
        network_id, user_id, role, created_at
      ) VALUES (?, ?, 'owner', ?)`
    ).bind(id, user.id, now)
  ]);

  return getUserScenePilotNetwork(env, user.id);
}

async function ensureSignalTicketSchema(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS scenepilot_signal_tickets (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      network_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES scenepilot_networks(id) ON DELETE CASCADE
    )`
  ).run();

  await env.DB.prepare(
    `CREATE INDEX IF NOT EXISTS scenepilot_signal_tickets_expiry_idx
     ON scenepilot_signal_tickets(expires_at)`
  ).run();
}

async function createSignalTicket(env, userId, networkId, verifiedComp = false) {
  await ensureSignalTicketSchema(env);

  const token = randomToken(24);
  const tokenHash = await sha256(token);
  const now = Date.now();
  const expiresAt = now + 12 * 60 * 60 * 1000;

  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM scenepilot_signal_tickets WHERE expires_at <= ?"
    ).bind(now),
    env.DB.prepare(
      `INSERT INTO scenepilot_signal_tickets (
        token_hash, user_id, network_id, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?)`
    ).bind(tokenHash, userId, networkId, expiresAt, now)
  ]);

  if (verifiedComp) await env.DB.prepare("INSERT OR REPLACE INTO director_email_access_proofs (user_id,session_id,verified_at) VALUES (?,?,?)").bind(userId, tokenHash, now).run();
  return { token, expiresAt };
}

export async function userFromSignalTicket(env, networkId, token, cameraOnly = false) {
  if (!networkId || !token) return null;

  await ensureSignalTicketSchema(env);

  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT
      u.id,
      u.email,
      u.display_name,
      u.role,
      u.status,
      u.marketing_opt_in,
      u.created_at,
      u.last_login_at,
      COALESCE(up.plan, 'free') AS plan,
      COALESCE(up.access_status, 'active') AS access_status,
      COALESCE(up.source, '') AS entitlement_source,
      up.expires_at AS entitlement_expires_at
    FROM scenepilot_signal_tickets t
    JOIN users u ON u.id = t.user_id
    ${cameraOnly ? "" : `JOIN scenepilot_network_members m
      ON m.user_id = u.id
      AND m.network_id = t.network_id`}
    LEFT JOIN user_products up
      ON up.user_id = u.id
      AND up.product_id = 'product_scenepilot'
    WHERE t.token_hash = ?
      AND t.network_id = ?
      AND t.expires_at > ?
      AND u.status = 'active'
    LIMIT 1`
  ).bind(tokenHash, networkId, Date.now()).first();

  if (!row) return null;
  const grant = await readMasterFreeAccess(env.DB, row.email, 'scenepilot');
  const proof = grant ? await env.DB.prepare('SELECT verified_at FROM director_email_access_proofs WHERE user_id=? AND session_id=? LIMIT 1').bind(row.id, tokenHash).first() : null;
  if (grant && proof) {
    // Tickets are minted only from an authenticated, entitled account; re-check the grant on use.
    row.plan = 'pro'; row.access_status = 'active'; row.entitlement_source = 'master-comp'; row.entitlement_expires_at = grant.expires_at;
  }
  return publicUser(row);
}

async function handleNetwork(request, env) {
  if (!env.DB) {
    return json({ error: "Urban Director Studio database is unavailable." }, 503);
  }

  const user = await getCurrentUser(request, env);
  if (!hasStudioAccess(user)) {
    return json({ error: "Urban Director Studio account access required." }, 401);
  }

  const network = await ensureUserScenePilotNetwork(env, user);
  const signalTicket = await createSignalTicket(env, user.id, network.id, user.billingSource === "master-comp");

  return json({
    network: {
      id: network.id,
      name: network.name,
      slug: network.slug,
      memberRole: network.member_role,
      signalTicket: signalTicket.token,
      signalTicketExpiresAt: signalTicket.expiresAt
    }
  });
}

async function userCanAccessNetwork(env, userId, networkId) {
  if (!userId || !networkId) return false;

  const row = await env.DB.prepare(
    `SELECT 1 AS ok
     FROM scenepilot_network_members m
     JOIN scenepilot_networks n ON n.id = m.network_id
     WHERE m.user_id = ?
       AND m.network_id = ?
       AND n.status = 'active'
     LIMIT 1`
  ).bind(userId, networkId).first();

  return Boolean(row);
}

async function ensureCameraInviteSchema(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS scenepilot_camera_invites (
      token_hash TEXT PRIMARY KEY,
      network_id TEXT NOT NULL,
      room_code TEXT NOT NULL,
      created_by TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (network_id) REFERENCES scenepilot_networks(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
    )`
  ).run();

  await env.DB.prepare(
    `CREATE INDEX IF NOT EXISTS scenepilot_camera_invites_expiry_idx
     ON scenepilot_camera_invites(expires_at)`
  ).run();
}

async function createCameraInvite(env, userId, networkId, roomCode, guest = false) {
  await ensureCameraInviteSchema(env);

  const token = (guest ? "guest_" : "") + randomToken(24);
  const tokenHash = await sha256(token);
  const now = Date.now();
  const expiresAt = now + (guest ? 2 : 8) * 60 * 60 * 1000;

  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM scenepilot_camera_invites WHERE expires_at <= ?"
    ).bind(now),
    env.DB.prepare(
      `INSERT INTO scenepilot_camera_invites (
        token_hash, network_id, room_code, created_by, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(tokenHash, networkId, roomCode, userId, expiresAt, now)
  ]);

  return { token, expiresAt };
}

async function validCameraJoinToken(
  env,
  networkId,
  roomCode,
  joinToken, guest = false
) {
  if (!networkId || !roomCode || !joinToken || joinToken.startsWith("guest_") !== guest) return false;

  await ensureCameraInviteSchema(env);
  const tokenHash = await sha256(joinToken);

  const row = await env.DB.prepare(
    `SELECT 1 AS ok
     FROM scenepilot_camera_invites i
     JOIN scenepilot_networks n ON n.id = i.network_id
     WHERE i.token_hash = ?
       AND i.network_id = ?
       AND i.room_code = ?
       AND i.expires_at > ?
       AND n.status = 'active'
     LIMIT 1`
  ).bind(
    tokenHash,
    networkId,
    roomCode,
    Date.now()
  ).first();

  return Boolean(row);
}

async function handleCameraAccess(request, env) {
  const user = await getCurrentUser(request, env);
  if (!user) return json({ error: "Sign in to use Urban Director Studio." }, 401);
  if (!hasStudioAccess(user)) return json({ error: "An active Urban Director Studio subscription is required." }, 403);
  const body = await readJson(request);
  const networkId = String(body.network || "").trim();
  if (!await validCameraJoinToken(env, networkId, String(body.room || ""), String(body.join || ""))) {
    return json({ error: "This camera invite is invalid or expired." }, 403);
  }
  const ticket = await createSignalTicket(env, user.id, networkId, user.billingSource === "master-comp");
  return json({ ticket: ticket.token, expiresAt: ticket.expiresAt });
}

async function handleDirectorMediaIce(request, env) {
  if (!env.DB) return json({ error: "Director network database is unavailable." }, 503);
  const body = await readJson(request);
  const networkId = String(body.network || "").trim();
  const room = String(body.room || "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(networkId) || !/^[A-Za-z0-9_-]{1,80}$/.test(room)) {
    return json({ error: "A valid Director network and room are required." }, 400);
  }
  // Directors need an entitled network account. Cameras also need paid access
  // and a scoped invite; an invite alone never grants app access.
  const user = await getCurrentUser(request, env);
  const member = Boolean(
    hasStudioAccess(user) &&
    await userCanAccessNetwork(env, user.id, networkId)
  );
  const camera = !member && (hasStudioAccess(user) || env.ALLOW_LEGACY_CAMERA_INVITES === "true") && await validCameraJoinToken(
    env, networkId, room, String(body.join || "")
  );
  const guest = await validCameraJoinToken(env, networkId, room, String(body.join || ""), true);
  if (!member && !camera && !guest) {
    return json({ error: "This production camera session is not authorized." }, 403);
  }
  try {
    return json(await issueDirectorIceServers(env));
  } catch (error) {
    console.error("Urban Director Studio relay unavailable", error?.message || "unknown");
    return json({ error: "Media relay is unavailable. Check Director TURN configuration or service health." }, 503);
  }
}

async function handleCameraInvite(request, env) {
  const auth = await requireScenePilotNetworkMember(request, env);
  if (auth.response) return auth.response;

  const body = await readJson(request);
  const guest = new URL(request.url).pathname === "/api/guest/invite";
  const roomCode = String(body.room || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 80);

  if (!roomCode) {
    return json({ error: "A production room is required." }, 400);
  }

  const invite = await createCameraInvite(
    env,
    auth.user.id,
    auth.network.id,
    roomCode, guest
  );

  return json({
    invite: {
      token: invite.token,
      expiresAt: invite.expiresAt,
      networkId: auth.network.id,
      networkName: auth.network.name,
      room: roomCode
    }
  }, 201);
}


const BROADCAST_DESTINATION_IDS = new Set([
  "facebook",
  "instagram",
  "youtube",
  "twitch",
  "tiktok",
  "self",
  "custom"
]);

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function broadcastCryptoKey(secret) {
  const raw = new TextEncoder().encode(String(secret || ""));
  const digest = await crypto.subtle.digest("SHA-256", raw);
  return crypto.subtle.importKey(
    "raw",
    digest,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptBroadcastSecret(value, secret) {
  const key = await broadcastCryptoKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(String(value || ""));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext
  );

  return `${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(encrypted))}`;
}

async function decryptBroadcastSecret(value, secret) {
  const [ivPart, cipherPart] = String(value || "").split(".");
  if (!ivPart || !cipherPart) return "";

  const key = await broadcastCryptoKey(secret);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(ivPart) },
    key,
    base64ToBytes(cipherPart)
  );

  return new TextDecoder().decode(decrypted);
}

async function requireScenePilotNetworkMember(request, env) {
  const user = await getCurrentUser(request, env);

  if (!hasStudioAccess(user)) {
    return {
      user: null,
      network: null,
      response: json({ error: "Urban Director Studio account access required." }, 401)
    };
  }

  let network = null;
  try {
    network = await ensureUserScenePilotNetwork(env, user);
  } catch (error) {
    console.error("Urban Director Studio network provisioning failed", error);
    return {
      user,
      network: null,
      response: json({ error: "Urban Director Studio network could not be prepared." }, 503)
    };
  }

  if (!network) {
    return {
      user,
      network: null,
      response: json({ error: "Urban Director Studio network could not be prepared." }, 503)
    };
  }

  return { user, network, response: null };
}

async function handleBroadcastDestinations(request, env) {
  const auth = await requireScenePilotNetworkMember(request, env);
  if (auth.response) return auth.response;

  if (request.method === "GET") {
    // Configuration is not connectivity. Check the encoder before displaying ONLINE.
    let encoderOnline = false;
    const encoderBase = String(env.ENCODER_API_URL || "").trim().replace(new RegExp("/+$"), "");
    if (encoderBase) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      try {
        const res = await fetch(`${encoderBase}/health`, {
          headers: String(env.ENCODER_API_TOKEN || "").trim()
            ? { Authorization: `Bearer ${String(env.ENCODER_API_TOKEN).trim()}` }
            : {},
          signal: controller.signal
        });
        const health = await res.json().catch(() => ({}));
        encoderOnline = Boolean(res.ok && health.ok);
      } catch {
        encoderOnline = false;
      } finally {
        clearTimeout(timeout);
      }
    }
    const result = await env.DB.prepare(
      `SELECT
        destination_id,
        label,
        rtmp_url,
        stream_key_ciphertext,
        status,
        updated_at
       FROM scenepilot_broadcast_destinations
       WHERE network_id = ?
       ORDER BY destination_id ASC`
    ).bind(auth.network.id).all();

    const destinations = (result.results || []).map(row => ({
      id: row.destination_id,
      label: row.label || "",
      url: row.rtmp_url || "",
      configured: Boolean(row.rtmp_url && row.stream_key_ciphertext),
      status: row.status || "configured",
      updatedAt: row.updated_at || null
    }));

    if (!destinations.some(item => item.id === "self")) {
      destinations.push({
        id: "self",
        label: "Urban Director Studio Self-Hosted",
        url: "",
        configured: encoderOnline,
        status: "configured",
        updatedAt: null
      });
    }

    return json({
      network: {
        id: auth.network.id,
        name: auth.network.name
      },
      encoderConnected: encoderOnline,
      destinations
    });
  }

  const body = await readJson(request);
  const destinationId = String(body.destinationId || "").trim().toLowerCase();
  const label = String(body.label || "").trim().slice(0, 120);
  const url = String(body.url || "").trim().slice(0, 1000);
  const streamKey = String(body.streamKey || "").trim();

  if (!BROADCAST_DESTINATION_IDS.has(destinationId)) {
    return json({ error: "Unsupported broadcast destination." }, 400);
  }

  if (!url) {
    return json({ error: "Enter the RTMP / RTMPS URL." }, 400);
  }

  if (!/^rtmps?:\/\//i.test(url)) {
    return json({ error: "Broadcast URL must begin with rtmp:// or rtmps://." }, 400);
  }

  const existing = await env.DB.prepare(
    `SELECT stream_key_ciphertext
     FROM scenepilot_broadcast_destinations
     WHERE network_id = ? AND destination_id = ?
     LIMIT 1`
  ).bind(auth.network.id, destinationId).first();

  let ciphertext = existing?.stream_key_ciphertext || null;

  if (streamKey) {
    const encryptionSecret = String(env.BROADCAST_CONFIG_KEY || "").trim();
    if (!encryptionSecret) {
      return json({
        error: "Broadcast credential encryption is not configured yet."
      }, 503);
    }
    ciphertext = await encryptBroadcastSecret(streamKey, encryptionSecret);
  }

  if (!ciphertext) {
    return json({ error: "Enter a stream key for this destination." }, 400);
  }

  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO scenepilot_broadcast_destinations (
      network_id,
      destination_id,
      label,
      rtmp_url,
      stream_key_ciphertext,
      status,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, 'configured', ?, ?)
    ON CONFLICT(network_id, destination_id) DO UPDATE SET
      label = excluded.label,
      rtmp_url = excluded.rtmp_url,
      stream_key_ciphertext = excluded.stream_key_ciphertext,
      status = 'configured',
      updated_at = excluded.updated_at`
  ).bind(
    auth.network.id,
    destinationId,
    label,
    url,
    ciphertext,
    now,
    now
  ).run();

  return json({
    ok: true,
    destination: {
      id: destinationId,
      label,
      url,
      configured: true,
      status: "configured",
      updatedAt: now
    }
  });
}

async function loadBroadcastTargets(env, networkId, destinationIds) {
  if (!destinationIds.length) return [];

  const encryptionSecret = String(env.BROADCAST_CONFIG_KEY || "").trim();
  if (!encryptionSecret) {
    throw new Error("Broadcast credential encryption is not configured.");
  }

  const placeholders = destinationIds.map(() => "?").join(",");
  const result = await env.DB.prepare(
    `SELECT destination_id, label, rtmp_url, stream_key_ciphertext
     FROM scenepilot_broadcast_destinations
     WHERE network_id = ?
       AND destination_id IN (${placeholders})`
  ).bind(networkId, ...destinationIds).all();

  const rows = result.results || [];
  const byId = new Map(rows.map(row => [row.destination_id, row]));
  const targets = [];

  for (const id of destinationIds) {
    if (id === "self") {
      targets.push({
        id: "self",
        label: "Urban Director Studio Self-Hosted",
        url: "",
        streamKey: ""
      });
      continue;
    }

    const row = byId.get(id);
    if (!row?.rtmp_url || !row?.stream_key_ciphertext) {
      throw new Error(`${id} is not configured for this Urban Director Studio network.`);
    }

    targets.push({
      id,
      label: row.label || "",
      url: row.rtmp_url,
      streamKey: await decryptBroadcastSecret(
        row.stream_key_ciphertext,
        encryptionSecret
      )
    });
  }

  return targets;
}

async function callEncoder(env, path, payload = {}, method = "POST") {
  const baseUrl = String(env.ENCODER_API_URL || "").trim().replace(/\/+$/, "");
  const token = String(env.ENCODER_API_TOKEN || "").trim();

  if (!baseUrl) {
    return {
      ok: false,
      pending: true,
      status: 503,
      data: {
        error: "Urban Director Studio encoder backend is not connected yet."
      }
    };
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    ...(method === "POST" ? { body: JSON.stringify(payload) } : {})
  });

  const data = await response.json().catch(() => ({}));

  return {
    ok: response.ok,
    pending: false,
    status: response.status,
    data
  };
}

function streamingLimitConfig(env) {
  const includedRaw = Number(env.STREAM_INCLUDED_MINUTES || 1500);
  const sessionRaw = Number(env.STREAM_MAX_SESSION_MINUTES || 240);

  return {
    includedMinutes: Number.isFinite(includedRaw)
      ? Math.max(60, Math.min(100000, Math.floor(includedRaw)))
      : 1500,
    maxSessionMinutes: Number.isFinite(sessionRaw)
      ? Math.max(15, Math.min(1440, Math.floor(sessionRaw)))
      : 240
  };
}

function utcBillingWindow(now = Date.now()) {
  const date = new Date(now);
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const resetAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return { start, resetAt, source: "calendar" };
}

async function billingWindowForNetwork(env, networkId, now = Date.now()) {
  const calendar = utcBillingWindow(now);
  try {
    const row = await env.DB.prepare(`SELECT s.period_start, s.expires_at FROM director_stripe_subscriptions s JOIN scenepilot_networks n ON n.created_by=s.user_id WHERE n.id=? AND s.status IN ('active','trialing') AND s.expires_at>? ORDER BY s.expires_at DESC LIMIT 1`).bind(networkId, now).first();
    if (row && row.period_start <= now && row.expires_at > now) return { start: Number(row.period_start), resetAt: Number(row.expires_at), source: "stripe" };
  } catch { /* Older schemas use the calendar window until migration finishes. */ }

  try {
    const row = await env.DB.prepare(
      `SELECT
        a.purchase_date,
        a.expires_at,
        a.status
       FROM scenepilot_networks n
       JOIN apple_subscriptions a ON a.user_id = n.created_by
       WHERE n.id = ?
       LIMIT 1`
    ).bind(networkId).first();

    const start = Number(row?.purchase_date || 0);
    const resetAt = Number(row?.expires_at || 0);

    if (
      row?.status === "active" &&
      Number.isFinite(start) &&
      Number.isFinite(resetAt) &&
      start > 0 &&
      resetAt > now &&
      start <= now &&
      resetAt > start
    ) {
      return {
        start,
        resetAt,
        source: "apple"
      };
    }
  } catch {
    // Apple subscription schema may not exist yet during first deploy.
  }

  return calendar;
}

async function getStreamingAllowance(env, networkId, now = Date.now()) {
  const { includedMinutes, maxSessionMinutes } = streamingLimitConfig(env);
  const { start, resetAt, source: billingWindowSource } =
    await billingWindowForNetwork(env, networkId, now);

  const previous = await env.DB.prepare(
    `SELECT action, created_at
     FROM scenepilot_broadcast_events
     WHERE network_id = ?
       AND status = 'accepted'
       AND created_at < ?
     ORDER BY created_at DESC
     LIMIT 1`
  ).bind(networkId, start).first();

  const rows = await env.DB.prepare(
    `SELECT action, created_at
     FROM scenepilot_broadcast_events
     WHERE network_id = ?
       AND status = 'accepted'
       AND created_at >= ?
       AND created_at <= ?
     ORDER BY created_at ASC`
  ).bind(networkId, start, now).all();

  let activeStart = previous?.action === "start" ? start : null;
  let usedMs = 0;
  const maxSessionMs = maxSessionMinutes * 60 * 1000;

  for (const row of rows.results || []) {
    const createdAt = Number(row?.created_at);
    if (!Number.isFinite(createdAt)) continue;
    const timestamp = Math.max(start, Math.min(now, createdAt));

    if (row.action === "start") {
      if (activeStart !== null) {
        usedMs += Math.min(maxSessionMs, Math.max(0, timestamp - activeStart));
      }
      activeStart = timestamp;
      continue;
    }

    if (row.action === "stop" && activeStart !== null) {
      usedMs += Math.min(maxSessionMs, Math.max(0, timestamp - activeStart));
      activeStart = null;
    }
  }

  let active = false;
  if (activeStart !== null) {
    const activeElapsedMs = Math.max(0, now - activeStart);
    usedMs += Math.min(maxSessionMs, activeElapsedMs);
    active = activeElapsedMs < maxSessionMs;
  }

  const usedSeconds = Math.max(0, Math.ceil(usedMs / 1000));
  const includedSeconds = includedMinutes * 60;
  const remainingSeconds = Math.max(0, includedSeconds - usedSeconds);
  const sessionLimitSeconds = Math.max(
    0,
    Math.min(maxSessionMinutes * 60, remainingSeconds)
  );

  return {
    includedMinutes,
    maxSessionMinutes,
    usedSeconds,
    usedMinutes: Math.ceil(usedSeconds / 60),
    remainingSeconds,
    remainingMinutes: Math.ceil(remainingSeconds / 60),
    sessionLimitSeconds,
    sessionLimitMinutes: Math.ceil(sessionLimitSeconds / 60),
    active,
    resetAt,
    billingWindowSource
  };
}

async function handleBroadcastSession(request, env, action, url) {
  const auth = await requireScenePilotNetworkMember(request, env);
  if (auth.response) return auth.response;
  const body = action === "status" ? {} : await readJson(request);
  const room = String(
    action === "status" ? url.searchParams.get("room") || "" : body.room || ""
  ).trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(room)) {
    return json({ error: "Invalid live production room." }, 400);
  }
  if (room.startsWith("dclive-") && auth.user?.role !== "owner") {
    return json({ error: "DC Live broadcasting is reserved for the ICA owner." }, 403);
  }
  // All broadcast rooms are scoped to the authenticated company network.
  if (!room.endsWith(`-${auth.network.id}`) && room !== String(auth.network.id)) {
    return json({ error: "This broadcast belongs to another company network." }, 403);
  }

  try {
    const encoder = action === "status"
      ? await callEncoder(env, `/broadcast/status?room=${encodeURIComponent(room)}`, {}, "GET")
      : await callEncoder(env, "/broadcast/resume", {
        room, networkId: auth.network.id
      });
    if (encoder.pending) return json({ error: encoder.data.error }, 503);
    if (!encoder.ok) {
      return json({ error: encoder.data?.error || "Broadcast status unavailable." }, encoder.status || 503);
    }
    let dcLive = null;
    if (room.startsWith("dclive-") && encoder.data.active) {
      dcLive = await updateDcLiveEvent(request, env, room, "status");
    }
    return json({ ...encoder.data, dcLive });
  } catch {
    return json({ error: "Broadcast server is temporarily unavailable." }, 503);
  }
}

async function handleBroadcastUsage(request, env) {
  const auth = await requireScenePilotNetworkMember(request, env);
  if (auth.response) return auth.response;

  const usage = await getStreamingAllowance(env, auth.network.id);
  return json({ ok: true, usage });
}

async function updateDcLiveEvent(request, env, room, action, title = "") {
  const ticketResponse = await handleDcLiveSubmissionTicket(request, env);
  if (!ticketResponse.ok) throw new Error("Owner authorization required for DC Live.");
  const ticket = await ticketResponse.json();
  const response = await fetch("https://dc-live-api.ryanedavis.workers.dev/api/creator/live-events", {
    method: "POST",
    headers: { Authorization: `Bearer ${ticket.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ room, action, title })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "DC Live event update failed.");
  return data;
}

async function handleBroadcastControl(request, env, action) {
  const auth = await requireScenePilotNetworkMember(request, env);
  if (auth.response) return auth.response;

  const body = await readJson(request);
  const room = String(body.room || "SP-4827").slice(0, 80);
  const dcLive = room.startsWith("dclive-");
  if (dcLive && (auth.user?.role !== "owner" || !room.endsWith(`-${auth.network.id}`))) {
    return json({ error: "DC Live broadcasting is reserved for the ICA owner." }, 403);
  }
  const destinationIds = Array.isArray(body.destinations)
    ? [...new Set(
        body.destinations
          .map(value => String(value || "").trim().toLowerCase())
          .filter(value => BROADCAST_DESTINATION_IDS.has(value))
      )]
    : [];

  if (action === "start" && !destinationIds.length) {
    return json({ error: "Select at least one broadcast destination." }, 400);
  }

  let allowance = null;
  if (action === "start") {
    allowance = await getStreamingAllowance(env, auth.network.id);

    if (allowance.remainingSeconds < 60) {
      return json({
        error: "Monthly streaming allowance reached. Streaming will be available again when the monthly allowance resets.",
        code: "stream_limit_reached",
        usage: allowance
      }, 429);
    }
  }

  let targets = [];

  try {
    if (action === "start") {
      targets = await loadBroadcastTargets(
        env,
        auth.network.id,
        destinationIds
      );
    }
  } catch (error) {
    return json({
      error: error instanceof Error ? error.message : String(error)
    }, 400);
  }

  if (dcLive && action === "start" && (destinationIds.length !== 1 || destinationIds[0] !== "self")) {
    return json({ error: "DC Live uses its protected server destination only." }, 400);
  }
  if (dcLive && action === "start") {
    try { await updateDcLiveEvent(request, env, room, "prepare", String(body.title || "")); }
    catch (error) { return json({ error: error.message }, 503); }
  }
  const eventId = crypto.randomUUID();
  const now = Date.now();

  const retentionClass = auth.user?.role === "owner" ? "owner" : "temporary";

  const encoderPayload = {
    eventId,
    networkId: auth.network.id,
    networkName: auth.network.name,
    ownerUserId: auth.user?.id || null,
    ownerRole: auth.user?.role || "user",
    retentionClass,
    room,
    destinations: targets,
    maxDurationSeconds: allowance?.sessionLimitSeconds || null
  };

  const encoder = await callEncoder(
    env,
    action === "start" ? "/broadcast/start" : "/broadcast/stop",
    encoderPayload
  );

  await env.DB.prepare(
    `INSERT INTO scenepilot_broadcast_events (
      id,
      network_id,
      action,
      destinations_json,
      status,
      detail,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    eventId,
    auth.network.id,
    action,
    JSON.stringify(destinationIds),
    encoder.ok ? "accepted" : encoder.pending ? "backend_pending" : "failed",
    JSON.stringify(encoder.data || {}),
    now
  ).run();

  if (encoder.pending) {
    return json({
      ok: false,
      pending: true,
      eventId,
      error: encoder.data.error
    }, 503);
  }

  if (!encoder.ok) {
    return json({
      ok: false,
      eventId,
      error: encoder.data.error || "Encoder rejected the broadcast request."
    }, encoder.status || 502);
  }

  let dcLiveEvent = null;
  if (dcLive) {
    try { dcLiveEvent = await updateDcLiveEvent(request, env, room, action === "start" ? "start" : "end"); }
    catch (error) {
      if (action === "start") await callEncoder(env, "/broadcast/stop", encoderPayload).catch(() => {});
      return json({ error: error.message }, 503);
    }
  }
  return json({
    ok: true,
    eventId,
    dcLive: dcLiveEvent,
    status: encoder.data.status || (action === "start" ? "starting" : "stopping"),
    encoder: encoder.data
  });
}

function realtimeConfig(env) {
  const appId = String(env.REALTIME_APP_ID || "").trim();
  const appSecret = String(env.REALTIME_APP_SECRET || "").trim();
  const viewerLimitRaw = Number(env.REALTIME_MAX_VIEWERS || 100);
  const viewerLimit = Number.isFinite(viewerLimitRaw)
    ? Math.max(1, Math.min(5000, Math.floor(viewerLimitRaw)))
    : 100;
  return {
    appId,
    appSecret,
    viewerLimit,
    ready: Boolean(appId && appSecret)
  };
}

async function ensureRealtimeViewerSchema(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS scenepilot_realtime_viewers (
      session_id TEXT PRIMARY KEY,
      room_code TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`
  ).run();

  await env.DB.prepare(
    `CREATE INDEX IF NOT EXISTS scenepilot_realtime_viewers_room_idx
     ON scenepilot_realtime_viewers(room_code)`
  ).run();

  await env.DB.prepare(
    `CREATE INDEX IF NOT EXISTS scenepilot_realtime_viewers_expiry_idx
     ON scenepilot_realtime_viewers(expires_at)`
  ).run();
}

async function realtimeViewerCount(env, room, now = Date.now()) {
  await ensureRealtimeViewerSchema(env);

  await env.DB.prepare(
    "DELETE FROM scenepilot_realtime_viewers WHERE expires_at <= ?"
  ).bind(now).run();

  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS count
     FROM scenepilot_realtime_viewers
     WHERE room_code = ?
       AND expires_at > ?`
  ).bind(room, now).first();

  return Number(row?.count || 0);
}

async function touchRealtimeViewer(env, room, sessionId) {
  await ensureRealtimeViewerSchema(env);
  const now = Date.now();
  const expiresAt = now + 90 * 1000;

  await env.DB.prepare(
    `INSERT INTO scenepilot_realtime_viewers (
      session_id, room_code, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      room_code = excluded.room_code,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at`
  ).bind(sessionId, room, expiresAt, now, now).run();

  return expiresAt;
}

async function handleRealtimeViewer(request, env) {
  const body = await readJson(request);
  const room = validRealtimeRoom(body.room);
  const sessionId = String(body.sessionId || "").trim();
  const token = String(body.token || "").trim();

  if (!room || !sessionId || !(await validRealtimeToken(env, sessionId, token))) {
    return json({ error: "Realtime viewer authorization expired." }, 403);
  }

  await ensureRealtimeViewerSchema(env);

  if (request.method === "DELETE") {
    await env.DB.prepare(
      "DELETE FROM scenepilot_realtime_viewers WHERE session_id = ? AND room_code = ?"
    ).bind(sessionId, room).run();
    return json({ ok: true });
  }

  const expiresAt = await touchRealtimeViewer(env, room, sessionId);
  return json({ ok: true, expiresAt });
}

function validRealtimeRoom(value) {
  const room = String(value || "").trim();
  return !room.startsWith("dclive-") && /^[A-Za-z0-9_-]{1,80}$/.test(room) ? room : "";
}

async function callRealtime(env, path, body = null, method = "POST") {
  const config = realtimeConfig(env);
  if (!config.ready) {
    return { ok: false, status: 503, data: { error: "Cloudflare Realtime is not configured yet." } };
  }

  const response = await fetch(
    `https://rtc.live.cloudflare.com/v1/apps/${encodeURIComponent(config.appId)}${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${config.appSecret}`,
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    }
  );
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

async function createRealtimeSession(env) {
  const result = await callRealtime(env, "/sessions/new");
  if (!result.ok || !result.data?.sessionId) {
    throw new Error(result.data?.errorDescription || result.data?.error || "Could not create a Realtime session.");
  }
  return result.data.sessionId;
}

async function realtimeToken(env, sessionId, expiresAt) {
  const secret = realtimeConfig(env).appSecret;
  const payload = `${sessionId}.${expiresAt}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `${expiresAt}.${bytesToHex(new Uint8Array(signature))}`;
}

async function validRealtimeToken(env, sessionId, token) {
  const [expiresAtText, signatureHex] = String(token || "").split(".");
  const expiresAt = Number(expiresAtText);
  if (
    !Number.isFinite(expiresAt) ||
    Date.now() > expiresAt ||
    !/^[a-f0-9]{64}$/i.test(signatureHex || "")
  ) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(realtimeConfig(env).appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  return crypto.subtle.verify(
    "HMAC",
    key,
    hexToBytes(signatureHex),
    new TextEncoder().encode(`${sessionId}.${expiresAt}`)
  );
}

async function handleRealtimePublish(request, env) {
  const auth = await requireScenePilotNetworkMember(request, env);
  if (auth.response) return auth.response;

  const body = await readJson(request);
  const room = validRealtimeRoom(body.room);
  if (!room) return json({ error: "Enter a valid Urban Director Studio room." }, 400);
  if (!realtimeConfig(env).ready) {
    return json({ error: "Cloudflare Realtime is not configured yet." }, 503);
  }

  if (request.method === "DELETE") {
    await env.DB.prepare(
      "DELETE FROM scenepilot_realtime_publications WHERE room_code = ? AND network_id = ?"
    ).bind(room, auth.network.id).run();
    return json({ ok: true });
  }

  const allowance = await getStreamingAllowance(env, auth.network.id);
  if (!allowance.active) {
    return json({
      error: "Start a protected broadcast before publishing Realtime video.",
      code: "broadcast_not_active"
    }, 409);
  }
  if (allowance.remainingSeconds <= 0) {
    return json({
      error: "Monthly streaming allowance reached.",
      code: "stream_limit_reached",
      usage: allowance
    }, 429);
  }

  const sessionDescription = body.sessionDescription;
  const tracks = Array.isArray(body.tracks)
    ? body.tracks.slice(0, 4).map(track => ({
        location: "local",
        mid: String(track?.mid || "").slice(0, 20),
        trackName: String(track?.trackName || "").slice(0, 200)
      })).filter(track => track.mid && track.trackName)
    : [];

  if (
    sessionDescription?.type !== "offer" ||
    !sessionDescription.sdp ||
    sessionDescription.sdp.length > 1024 * 1024 ||
    !tracks.length
  ) {
    return json({ error: "Realtime publish offer is incomplete." }, 400);
  }

  const sessionId = await createRealtimeSession(env);
  const result = await callRealtime(
    env,
    `/sessions/${encodeURIComponent(sessionId)}/tracks/new`,
    { sessionDescription, tracks }
  );
  if (!result.ok) {
    return json({ error: result.data?.errorDescription || result.data?.error || "Realtime rejected the Program feed." }, result.status);
  }

  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO scenepilot_realtime_publications (
      room_code, network_id, session_id, tracks_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(room_code) DO UPDATE SET
      network_id = excluded.network_id,
      session_id = excluded.session_id,
      tracks_json = excluded.tracks_json,
      updated_at = excluded.updated_at`
  ).bind(room, auth.network.id, sessionId, JSON.stringify(tracks), now, now).run();

  return json({ ...result.data, sessionId });
}

async function handleRealtimeSubscribe(request, env) {
  const body = await readJson(request);
  const room = validRealtimeRoom(body.room);
  if (!room) return json({ error: "Enter a valid Urban Director Studio room." }, 400);
  const config = realtimeConfig(env);
  if (!config.ready) {
    return json({ error: "Cloudflare Realtime is not configured yet." }, 503);
  }

  const activeViewers = await realtimeViewerCount(env, room);
  if (activeViewers >= config.viewerLimit) {
    return json({
      error: "Realtime audience capacity reached. Continue with the standard live player.",
      code: "realtime_viewer_limit",
      viewerLimit: config.viewerLimit
    }, 429);
  }

  const publication = await env.DB.prepare(
    `SELECT session_id, tracks_json
     FROM scenepilot_realtime_publications
     WHERE room_code = ? AND updated_at > ?
     LIMIT 1`
  ).bind(room, Date.now() - 12 * 60 * 60 * 1000).first();
  if (!publication) return json({ error: "Realtime Program is not live." }, 404);

  const publishedTracks = JSON.parse(publication.tracks_json || "[]");
  const tracks = publishedTracks.map(track => ({
    location: "remote",
    sessionId: publication.session_id,
    trackName: track.trackName
  }));
  if (!tracks.length) return json({ error: "Realtime Program has no media tracks." }, 404);

  const sessionId = await createRealtimeSession(env);
  const result = await callRealtime(
    env,
    `/sessions/${encodeURIComponent(sessionId)}/tracks/new`,
    { tracks }
  );
  if (!result.ok) {
    return json({ error: result.data?.errorDescription || result.data?.error || "Realtime subscription failed." }, result.status);
  }

  const renegotiateExpiresAt = Date.now() + 2 * 60 * 1000;
  const viewerTokenExpiresAt = Date.now() + 4 * 60 * 60 * 1000;
  await touchRealtimeViewer(env, room, sessionId);

  return json({
    ...result.data,
    sessionId,
    token: await realtimeToken(env, sessionId, renegotiateExpiresAt),
    viewerToken: await realtimeToken(env, sessionId, viewerTokenExpiresAt),
    viewerLimit: config.viewerLimit
  });
}

async function handleRealtimeRenegotiate(request, env) {
  const body = await readJson(request);
  const sessionId = String(body.sessionId || "").trim();
  if (!realtimeConfig(env).ready) {
    return json({ error: "Cloudflare Realtime is not configured yet." }, 503);
  }
  if (!sessionId || !(await validRealtimeToken(env, sessionId, body.token))) {
    return json({ error: "Realtime subscription authorization expired." }, 403);
  }
  if (
    body.sessionDescription?.type !== "answer" ||
    !body.sessionDescription.sdp ||
    body.sessionDescription.sdp.length > 1024 * 1024
  ) {
    return json({ error: "Realtime subscription answer is incomplete." }, 400);
  }

  const result = await callRealtime(
    env,
    `/sessions/${encodeURIComponent(sessionId)}/renegotiate`,
    { sessionDescription: body.sessionDescription },
    "PUT"
  );
  return result.ok
    ? json(result.data)
    : json({ error: result.data?.errorDescription || result.data?.error || "Realtime negotiation failed." }, result.status);
}

async function handleApi(request, env, url) {
  if (url.pathname.startsWith("/api/billing/google/")) {
    const user = url.pathname.endsWith("/config") ? null : await getCurrentUser(request, env);
    return handleGooglePlayBilling(request, env, user);
  }
  if (url.pathname.startsWith("/api/billing/stripe/")) {
    await ensureBundledMigrations(env.DB);
    const user = url.pathname.endsWith("/webhook") || url.pathname.endsWith("/config") ? null : await getCurrentUser(request, env);
    try { return await handleStripeBilling(request, env, user); }
    catch { return json({ error: "Billing is temporarily unavailable. Please try again." }, 503); }
  }
  if (url.pathname === "/api/health" || url.pathname === "/health") {
    let databaseReady = false;
    let userCount = null;
    let migrationCount = 0;
    let migrationsApplied = 0;

    if (env.DB) {
      try {
        const migrationState = await ensureBundledMigrations(env.DB);
        migrationCount = migrationState.count;
        migrationsApplied = migrationState.applied.length;

        const row = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM users"
        ).first();
        userCount = Number(row?.count || 0);
        await ensureScenePilotProduct(env);
        await ensureAppleSubscriptionSchema(env);
        await ensureCameraInviteSchema(env);
        await ensureRealtimeViewerSchema(env);
        databaseReady = migrationCount >= migrationState.expected;
      } catch (error) {
        console.error("Urban Director Studio D1 health check failed", error);
      }
    }

    return json({
      ok: Boolean(env.DB) && databaseReady,
      databaseBound: Boolean(env.DB),
      databaseReady,
      migrationCount,
      migrationsApplied,
      userCount,
      turnstileConfigured: Boolean(
        String(env.TURNSTILE_SECRET_KEY || "").trim()
      ),
      service: "Urban Director Studio",
      stripeBillingConfigured: stripeConfig(env).ready,
      appleBillingConfigured: appleBillingConfig(env).ready
    }, Boolean(env.DB) && databaseReady ? 200 : 503);
  }

  if (url.pathname === "/api/network" && request.method === "GET") {
    return handleNetwork(request, env);
  }

  if (url.pathname === "/api/camera/access" && request.method === "POST") {
    return handleCameraAccess(request, env);
  }

  if (["/api/camera/invite", "/api/guest/invite"].includes(url.pathname) && request.method === "POST") {
    return handleCameraInvite(request, env);
  }

  if (url.pathname === "/api/media/ice" && request.method === "POST") {
    return handleDirectorMediaIce(request, env);
  }

  if (
    url.pathname === "/api/broadcast/destinations" &&
    (request.method === "GET" || request.method === "POST")
  ) {
    return handleBroadcastDestinations(request, env);
  }

  if (url.pathname === "/api/broadcast/usage" && request.method === "GET") {
    return handleBroadcastUsage(request, env);
  }
  if (url.pathname === "/api/broadcast/status" && request.method === "GET") {
    return handleBroadcastSession(request, env, "status", url);
  }
  if (url.pathname === "/api/broadcast/resume" && request.method === "POST") {
    return handleBroadcastSession(request, env, "resume", url);
  }

  if (url.pathname === "/api/broadcast/start" && request.method === "POST") {
    return handleBroadcastControl(request, env, "start");
  }

  if (url.pathname === "/api/broadcast/stop" && request.method === "POST") {
    return handleBroadcastControl(request, env, "stop");
  }

  if (url.pathname === "/api/dc-live/submission-ticket" && request.method === "POST") {
    return handleDcLiveSubmissionTicket(request, env);
  }

  if (url.pathname === "/api/dc-live/verify-ticket" && request.method === "POST") {
    return handleDcLiveVerifyTicket(request, env);
  }

  if (
    url.pathname === "/api/realtime/publish" &&
    (request.method === "POST" || request.method === "DELETE")
  ) {
    return handleRealtimePublish(request, env);
  }

  if (url.pathname === "/api/realtime/subscribe" && request.method === "POST") {
    return handleRealtimeSubscribe(request, env);
  }

  if (
    url.pathname === "/api/realtime/viewer" &&
    (request.method === "POST" || request.method === "DELETE")
  ) {
    return handleRealtimeViewer(request, env);
  }

  if (url.pathname === "/api/realtime/renegotiate" && request.method === "POST") {
    return handleRealtimeRenegotiate(request, env);
  }

  if (url.pathname === "/api/billing/apple/status" && request.method === "GET") {
    return handleAppleBillingStatus(request, env);
  }

  if (url.pathname === "/api/billing/apple/sync" && request.method === "POST") {
    return handleAppleBillingSync(request, env);
  }

  if (url.pathname === "/api/billing/apple/refresh" && request.method === "POST") {
    return handleAppleBillingRefresh(request, env);
  }

  if (
    url.pathname === "/api/billing/apple/notifications" &&
    request.method === "POST"
  ) {
    return handleAppleServerNotification(request, env);
  }

  if (url.pathname === "/api/auth/social/status" || url.pathname.startsWith("/api/auth/social/")) {
    const socialResponse = await handleSocialAuth(request, env);
    if (socialResponse) return socialResponse;
  }

  if (url.pathname.startsWith("/api/auth/desktop/")) {
    return handleDesktopAuth(request, env, {
      getCurrentUser,
      sessionHash: async current => {
        const raw = bearerToken(current) || parseCookies(current)[SESSION_COOKIE];
        return raw ? sha256(raw) : "";
      }
    });
  }

  if (url.pathname === "/api/auth/register" && request.method === "POST") {
    return handleRegister(request, env);
  }

  if (url.pathname === "/api/auth/login" && request.method === "POST") {
    return handleLogin(request, env);
  }

  if (url.pathname === "/api/auth/password/request" && request.method === "POST") {
    return requestPasswordReset(request, env);
  }

  if (url.pathname === "/api/auth/password/reset" && request.method === "POST") {
    return resetPassword(request, env);
  }

  if (url.pathname === "/api/auth/logout" && request.method === "POST") {
    return handleLogout(request, env);
  }

  if (url.pathname === "/api/auth/me" && request.method === "GET") {
    return handleMe(request, env);
  }

  if (url.pathname === "/api/auth/account" && request.method === "DELETE") {
    return handleDeleteAccount(request, env);
  }

  if (url.pathname === "/api/admin/users" && request.method === "GET") {
    return handleAdminUsers(request, env);
  }

  const accessMatch = url.pathname.match(
    /^\/api\/admin\/users\/([^/]+)\/access$/
  );

  if (accessMatch && request.method === "POST") {
    return handleAdminAccess(
      request,
      env,
      decodeURIComponent(accessMatch[1])
    );
  }

  if (
    url.pathname === "/api/admin/campaigns" &&
    (request.method === "GET" || request.method === "POST")
  ) {
    return handleCampaigns(request, env);
  }

  if (url.pathname === "/api/admin/app-review/extend" && request.method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.response) return auth.response;
    try { return json(await renewReviewerAccess(env.DB)); }
    catch (error) { return json({ error: error.message }, 409); }
  }

  if (url.pathname === "/api/admin/app-review" && request.method === "POST") {
    return handleAppReviewAccount(request, env);
  }
  if (url.pathname === "/api/admin/release-readiness" && request.method === "GET") {
    return handleReleaseReadiness(request, env);
  }

  return json({ error: "API route not found." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (
      request.method === "OPTIONS" &&
      NATIVE_APP_ORIGINS.has(requestOrigin(request))
    ) {
      return new Response(null, {
        status: 204,
        headers: corsHeadersFor(request)
      });
    }

    if (url.pathname === "/health") {
      try {
        return withCors(await handleApi(request, env, url), request);
      } catch (error) {
        console.error("Urban Director Studio health endpoint error", error);
        return withCors(json({
          ok: false,
          service: "Urban Director Studio",
          error: error instanceof Error ? error.message : String(error)
        }, 500), request);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      try {
        return withCors(await handleApi(request, env, url), request);
      } catch (error) {
        console.error(
          "Urban Director Studio API unhandled error",
          error
        );

        return withCors(json({
          error: "Urban Director Studio account service error.",
          detail:
            error instanceof Error
              ? error.message
              : String(error)
        }, 500), request);
      }
    }

    if (url.pathname === "/signal") {
      const room =
        url.searchParams.get("room") || "SP-4827";
      const networkId =
        String(url.searchParams.get("network") || "").trim();
      const joinToken =
        String(url.searchParams.get("join") || "").trim();
      const signalTicket =
        String(url.searchParams.get("ticket") || "").trim();

      if (!env.DB || !networkId) {
        return json({
          error: "Urban Director Studio network information is required."
        }, 400);
      }

      let user = null;

      try {
        user = await getCurrentUser(request, env);
        if (!user && signalTicket) {
          user = await userFromSignalTicket(env, networkId, signalTicket);
        }
      } catch (error) {
        console.error("Urban Director Studio auth lookup failed", error);
      }

      const memberAccess = Boolean(
        hasStudioAccess(user) &&
        await userCanAccessNetwork(env, user.id, networkId)
      );

      if (!user && signalTicket) {
        user = await userFromSignalTicket(env, networkId, signalTicket, true);
      }
      const cameraAccess = (hasStudioAccess(user) || env.ALLOW_LEGACY_CAMERA_INVITES === "true") && await validCameraJoinToken(
        env,
        networkId,
        room,
        joinToken
      );

      const guestAccess = await validCameraJoinToken(env, networkId, room, joinToken, true);
      if (!memberAccess && !cameraAccess && !guestAccess) {
        return json({
          error: "This Urban Director Studio network link is invalid or no longer active."
        }, 403);
      }

      const headers = new Headers(request.headers);
      const canDirect = Boolean(
        !guestAccess && memberAccess &&
        user &&
        user.status === "active" &&
        user.accessStatus === "active"
      );

      headers.set(
        "X-ScenePilot-Can-Direct",
        canDirect ? "1" : "0"
      );
      headers.set("X-ScenePilot-Network-Id", networkId);
      headers.set("X-ScenePilot-Guest", guestAccess ? "1" : "0");

      if (user?.id) {
        headers.set("X-ScenePilot-User-Id", user.id);
      }

      if (user?.displayName) {
        headers.set(
          "X-ScenePilot-Display-Name",
          user.displayName.slice(0, 100)
        );
      }

      const roomIdentity = `${networkId}:${room}`;
      const id = env.ROOMS.idFromName(roomIdentity);
      const roomObject = env.ROOMS.get(id);

      return roomObject.fetch(
        new Request(request, { headers })
      );
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }

    if (
      url.pathname === "/" ||
      url.pathname === "/app" ||
      url.pathname === "/admin" ||
      url.pathname === "/privacy" ||
      url.pathname === "/support"
    ) {
      return new Response(
        `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Urban Director Studio</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d0b;color:#eef1ea;font-family:Arial,sans-serif}
    main{max-width:640px;padding:32px;text-align:center}
    h1{margin:0 0 10px;font-size:42px}
    p{color:#a8aea4;line-height:1.6}
    code{color:#d7ddd2}
  </style>
</head>
<body>
  <main>
    <h1>Urban Director Studio</h1>
    <p>The Urban Director Studio Worker is online, but the static asset binding is unavailable in this environment.</p>
    <p>API health remains available at <code>/api/health</code>.</p>
  </main>
</body>
</html>`,
        {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store"
          }
        }
      );
    }

    return json({
      error: "Urban Director Studio route not found.",
      path: url.pathname
    }, 404);
  }
};
