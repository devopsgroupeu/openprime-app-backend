// tests/environmentRetiredCatalogFields.test.js
// OP-267: the templates removed seven EKS `@param`s, so the catalog no longer
// describes keys that every stored environment carries (the wizard stores a
// default for every catalog field). Saving such an environment would answer
// 400 "Unknown field". It now saves, and the retired keys are not written back.
// The same holds for a whole service the catalog does not describe: the
// External DNS card the wizard offered until openprime-app 1.20.0.
//
// Over HTTP through the real route, validator, controller and service, so the
// in-place drop in validateServices is proven to reach the model's update().
jest.unmock("../src/services/environmentService");

const request = require("supertest");
const app = require("../src/server");
const { Environment } = require("../src/models");
const catalogService = require("../src/services/catalogService");
const { resetSchemaCache } = require("../src/validators/serviceSchema");
const catalogDoc = require("./fixtures/catalogDoc");

// tests/setup.js authenticates every request as the user whose internal id is 1.
const ME = 1;

const RETIRED = ["addonCorednsMostRecent", "defaultNodeGroupUseLatestAmi"];

let environment;

beforeEach(() => {
  const doc = structuredClone(catalogDoc);
  for (const field of RETIRED) delete doc.services.eks.fields[field];
  resetSchemaCache();
  catalogService.getCatalog.mockResolvedValue({ doc, etag: '"fixture-retired"' });

  environment = {
    id: "env-mine",
    user_id: ME,
    name: "prod",
    global_prefix: "prod-",
    provider: "aws",
    region: "eu-west-1",
    services: {},
    terraform_backend: null,
    git_repository: null,
    cloud_credential_id: null,
    update: jest.fn(function (data) {
      Object.assign(this, data);
      return Promise.resolve(this);
    }),
    toJSON() {
      const { update: _u, toJSON: _t, ...rest } = this;
      return rest;
    },
  };
  Environment.findOne = jest.fn(() => Promise.resolve(environment));
});

it("saves an environment written against the older catalog, without the retired keys", async () => {
  const res = await request(app)
    .put("/api/environments/env-mine")
    .send({
      name: "prod",
      provider: "aws",
      region: "eu-west-1",
      services: {
        eks: {
          enabled: true,
          kubernetesVersion: "1.34",
          addonCorednsMostRecent: true,
          defaultNodeGroupUseLatestAmi: false,
          helmCharts: { certManager: { enabled: true } },
        },
      },
    });

  expect(res.status).toBe(200);
  expect(environment.update).toHaveBeenCalledTimes(1);
  expect(environment.update.mock.calls[0][0].services).toEqual({
    eks: {
      enabled: true,
      kubernetesVersion: "1.34",
      helmCharts: { certManager: { enabled: true } },
    },
  });
});

it("saves an environment that still carries the old External DNS service, without it", async () => {
  const res = await request(app)
    .put("/api/environments/env-mine")
    .send({
      name: "prod",
      provider: "aws",
      region: "eu-west-1",
      services: {
        vpc: { enabled: true, cidr: "10.0.0.0/16" },
        externalDns: { enabled: false, targetRoleArn: "" },
      },
    });

  expect(res.status).toBe(200);
  expect(environment.update).toHaveBeenCalledTimes(1);
  expect(environment.update.mock.calls[0][0].services).toEqual({
    vpc: { enabled: true, cidr: "10.0.0.0/16" },
  });
});

describe("generation sends Injecto none of what the catalog does not describe", () => {
  // The real service, with axios and the catalog mock taken from the same
  // isolated module registry so the spy and the stub are the instances it uses.
  let service;
  let axios;

  beforeEach(() => {
    jest.isolateModules(() => {
      axios = require("axios");
      const isolatedCatalog = require("../src/services/catalogService");
      const doc = structuredClone(catalogDoc);
      for (const field of RETIRED) delete doc.services.eks.fields[field];
      isolatedCatalog.getCatalog.mockResolvedValue({ doc, etag: '"fixture-retired"' });
      service = jest.requireActual("../src/services/environmentService");
    });
    jest.spyOn(axios, "post").mockResolvedValue({ data: Buffer.from("zip") });
  });

  afterEach(() => jest.restoreAllMocks());

  it("drops the retired service and fields before the payload is built", async () => {
    await service.generateInfrastructure({
      ...environment,
      services: {
        externalDns: { enabled: true, targetRoleArn: "arn:aws:iam::1:role/x" },
        eks: { enabled: true, kubernetesVersion: "1.34", addonCorednsMostRecent: true },
      },
    });

    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(axios.post.mock.calls[0][1].data.services).toEqual({
      eks: { enabled: true, kubernetesVersion: "1.34" },
    });
  });
});
