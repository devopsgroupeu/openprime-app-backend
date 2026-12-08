// src/utils/oauthState.js
// The `state` of the GitHub install/authorize redirect. It binds the callback
// to the OpenPrime user who started it, so a callback URL sent to someone else
// (or replayed later) cannot attach an installation to the wrong account.
const crypto = require("crypto");

const STATE_TTL_MS = 10 * 60 * 1000;

const b64url = (buf) => Buffer.from(buf).toString("base64url");

function sign(payload, secret) {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function createState(userId, secret, now = Date.now()) {
  const payload = b64url(
    JSON.stringify({
      u: String(userId),
      n: crypto.randomBytes(12).toString("hex"),
      e: now + STATE_TTL_MS,
    }),
  );
  return `${payload}.${sign(payload, secret)}`;
}

/** True only for an unexpired state, signed with `secret`, issued to `userId`. */
function verifyState(state, userId, secret, now = Date.now()) {
  if (typeof state !== "string" || state.length > 512) return false;
  const [payload, signature, extra] = state.split(".");
  if (!payload || !signature || extra !== undefined) return false;
  const expected = Buffer.from(sign(payload, secret));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return false;
  try {
    const { u, e } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return u === String(userId) && Number.isFinite(e) && e > now;
  } catch {
    return false;
  }
}

module.exports = { createState, verifyState, STATE_TTL_MS };
