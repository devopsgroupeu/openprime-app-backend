// tests/githubAppConfig.test.js
// The key the OAuth state is signed with.
const crypto = require("crypto");
const { enableGithubApp } = require("./helpers/githubApp");
const { getGithubAppConfig } = require("../src/config/githubApp");

let restore;
let savedStateSecret;
beforeEach(() => {
  restore = enableGithubApp();
  savedStateSecret = process.env.GITHUB_OAUTH_STATE_SECRET;
  delete process.env.GITHUB_OAUTH_STATE_SECRET;
});
afterEach(() => {
  restore();
  if (savedStateSecret === undefined) delete process.env.GITHUB_OAUTH_STATE_SECRET;
  else process.env.GITHUB_OAUTH_STATE_SECRET = savedStateSecret;
});

describe("stateSecret", () => {
  it("uses GITHUB_OAUTH_STATE_SECRET when it is set", () => {
    process.env.GITHUB_OAUTH_STATE_SECRET = "a-separate-state-secret";
    expect(getGithubAppConfig().stateSecret).toBe("a-separate-state-secret");
  });

  // Review of #103 (2026-12-10): the encryption key itself signed the state,
  // one key doing two jobs. Without a state secret, a key of its own is
  // derived from it.
  it("derives a key of its own from the encryption key otherwise", () => {
    const encryptionKey = process.env.CREDENTIALS_ENCRYPTION_KEY;
    const { stateSecret } = getGithubAppConfig();

    expect(stateSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(stateSecret).not.toBe(encryptionKey);
    expect(stateSecret).toBe(
      Buffer.from(
        crypto.hkdfSync("sha256", encryptionKey, "", "openprime github oauth state", 32),
      ).toString("hex"),
    );
    expect(getGithubAppConfig().stateSecret).toBe(stateSecret);
  });
});
