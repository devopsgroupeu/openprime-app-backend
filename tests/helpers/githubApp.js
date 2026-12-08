// tests/helpers/githubApp.js
// Turns the GitHub App on for a test with a throwaway App key, and gives a
// stand-in for githubAppService.request that answers by "METHOD path".
const crypto = require("crypto");

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const APP_PRIVATE_KEY = privateKey.export({ type: "pkcs1", format: "pem" });
const APP_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" });

const GITHUB_ENV = {
  GITHUB_APP_ENABLED: "true",
  GITHUB_APP_ID: "4242",
  GITHUB_APP_SLUG: "openprime-test",
  GITHUB_APP_CLIENT_ID: "Iv1.testclient",
  GITHUB_APP_CLIENT_SECRET: "test-client-secret",
  GITHUB_APP_PRIVATE_KEY: APP_PRIVATE_KEY,
  GITHUB_API_URL: "https://api.github.test",
  GITHUB_WEB_URL: "https://github.test",
};

function enableGithubApp() {
  const saved = {};
  for (const [key, value] of Object.entries(GITHUB_ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/**
 * A request() stand-in. `routes` maps "METHOD /path" to a response
 * ({ status, data }) or a function of the call returning one; a response with
 * status >= 400 is thrown as GitHub would, unless the call allows it.
 */
function fakeRequest(routes, GithubApiError) {
  const calls = [];
  const fn = jest.fn(async (call) => {
    const method = call.method || "GET";
    calls.push({ ...call, method });
    const key = `${method} ${call.path}`;
    let answer = routes[key];
    if (typeof answer === "function") answer = await answer(call);
    if (!answer) throw new Error(`unexpected GitHub call: ${key}`);
    const status = answer.status || 200;
    if (status >= 400 && !(call.allow || []).includes(status)) {
      throw new GithubApiError(`GitHub ${call.operation}: ${answer.message || "error"}`, {
        status: status === 422 ? 400 : status,
        githubStatus: status,
        permanent: true,
      });
    }
    return { status, data: answer.data };
  });
  fn.calls = calls;
  return fn;
}

module.exports = { enableGithubApp, fakeRequest, APP_PUBLIC_KEY, GITHUB_ENV };
