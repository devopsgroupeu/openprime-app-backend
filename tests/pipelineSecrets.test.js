// tests/pipelineSecrets.test.js
// Actions secrets are sealed with the repository's public key, so only GitHub
// can open them, and carry exactly the names the generated workflow reads.
const sodium = require("libsodium-wrappers");
const { enableGithubApp, fakeRequest } = require("./helpers/githubApp");
const github = require("../src/services/githubAppService");
const pipelineSecrets = require("../src/services/pipelineSecrets");

let restore;
let keyPair;

beforeAll(async () => {
  await sodium.ready;
  keyPair = sodium.crypto_box_keypair();
});
beforeEach(() => {
  restore = enableGithubApp();
});
afterEach(() => {
  restore();
  jest.restoreAllMocks();
});

const open = (sealed) =>
  sodium.to_string(
    sodium.crypto_box_seal_open(
      sodium.from_base64(sealed, sodium.base64_variants.ORIGINAL),
      keyPair.publicKey,
      keyPair.privateKey,
    ),
  );

it("seals a value that only the matching secret key opens", async () => {
  const sealed = await pipelineSecrets.sealSecret(
    "value",
    sodium.to_base64(keyPair.publicKey, sodium.base64_variants.ORIGINAL),
  );
  expect(sealed).not.toContain("value");
  expect(open(sealed)).toBe("value");
});

it("sets each secret sealed with the key id, and deletes an empty one", async () => {
  const req = fakeRequest(
    {
      "GET /repos/acme/infra/actions/secrets/public-key": {
        data: {
          key_id: "kid-1",
          key: sodium.to_base64(keyPair.publicKey, sodium.base64_variants.ORIGINAL),
        },
      },
      "PUT /repos/acme/infra/actions/secrets/AWS_ACCESS_KEY_ID": { status: 201 },
      "PUT /repos/acme/infra/actions/secrets/AWS_SECRET_ACCESS_KEY": { status: 201 },
      "DELETE /repos/acme/infra/actions/secrets/AWS_SESSION_TOKEN": { status: 404 },
    },
    github.GithubApiError,
  );
  jest.spyOn(github, "request").mockImplementation(req);

  const set = await pipelineSecrets.setSecrets(
    "ghs_token",
    "acme",
    "infra",
    pipelineSecrets.awsSecrets({ accessKey: "AKIAEXAMPLE", secretKey: "s3cret" }),
  );

  expect(set).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
  const put = req.calls.filter((call) => call.method === "PUT");
  expect(put.map((call) => call.body.key_id)).toEqual(["kid-1", "kid-1"]);
  expect(open(put[0].body.encrypted_value)).toBe("AKIAEXAMPLE");
  expect(open(put[1].body.encrypted_value)).toBe("s3cret");
  expect(JSON.stringify(req.calls)).not.toContain("s3cret");
});

describe("awsSecrets", () => {
  it("reads both credential spellings", () => {
    expect(pipelineSecrets.awsSecrets({ accessKeyId: "A", secretAccessKey: "B" })).toEqual({
      AWS_ACCESS_KEY_ID: "A",
      AWS_SECRET_ACCESS_KEY: "B",
      AWS_SESSION_TOKEN: null,
    });
  });

  it("is null without a key pair", () => {
    expect(pipelineSecrets.awsSecrets({ accessKey: "A" })).toBeNull();
    expect(pipelineSecrets.awsSecrets(null)).toBeNull();
  });
});
