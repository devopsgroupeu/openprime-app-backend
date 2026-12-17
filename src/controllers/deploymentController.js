// src/controllers/deploymentController.js
// Deploy from OpenPrime: preflight, dispatch, run status and approvals of the
// generated pipeline on GitHub (src/services/githubDeployService.js).
const userService = require("../services/userService");
const deployService = require("../services/githubDeployService");

async function currentUser(req) {
  return (
    (await userService.getUserByKeycloakId(req.user.id)) ||
    (await userService.findOrCreateUser(req.user))
  );
}

function handler(name, run) {
  return async (req, res, next) => {
    try {
      const user = await currentUser(req);
      await run(req, res, user);
    } catch (error) {
      req.log.error(`${name} failed`, { environmentId: req.params.id, error: error.message });
      next(error);
    }
  };
}

exports.preflight = handler("Preflight", async (req, res, user) => {
  const stage = req.query.stage === "deploy" ? "deploy" : "push";
  res.json(await deployService.preflight(user.id, req.params.id, stage));
});

exports.deploy = handler("Deploy", async (req, res, user) => {
  const { action, skipFinalSnapshot, confirm } = req.body || {};
  const result = await deployService.deploy(user.id, req.params.id, {
    action,
    skipFinalSnapshot: skipFinalSnapshot === true,
    confirm,
  });
  res.status(202).json(result);
});

exports.getDeployment = handler("Reading the deployment", async (req, res, user) => {
  res.json({ deployment: await deployService.getDeployment(user.id, req.params.id) });
});

exports.decide = handler("Deployment decision", async (req, res, user) => {
  const { decision, issueNumber } = req.body || {};
  res
    .status(202)
    .json(await deployService.decide(user.id, req.params.id, { decision, issueNumber }));
});
