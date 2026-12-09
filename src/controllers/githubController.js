// src/controllers/githubController.js
const userService = require("../services/userService");
const installationService = require("../services/githubInstallationService");
const { isGithubAppEnabled } = require("../config/githubApp");

async function currentUser(req) {
  return (
    (await userService.getUserByKeycloakId(req.user.id)) ||
    (await userService.findOrCreateUser(req.user))
  );
}

exports.getStatus = (req, res) => {
  res.json({ enabled: isGithubAppEnabled() });
};

exports.getInstallUrl = async (req, res, next) => {
  try {
    const user = await currentUser(req);
    res.json(installationService.installUrl(user.id));
  } catch (error) {
    next(error);
  }
};

exports.getAuthorizeUrl = async (req, res, next) => {
  try {
    const user = await currentUser(req);
    res.json(installationService.authorizeUrl(user.id));
  } catch (error) {
    next(error);
  }
};

exports.connect = async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const { code, installationId, state, setupAction } = req.body || {};
    const result = await installationService.connect(user.id, {
      code,
      installationId,
      state,
      setupAction,
    });
    // 202: an owner still has to approve; 200: nothing installed yet, the
    // install page is next; 201: stored.
    const status = result.pending ? 202 : result.needsInstall ? 200 : 201;
    res.status(status).json(result);
  } catch (error) {
    req.log.error("GitHub connect failed", { error: error.message });
    next(error);
  }
};

exports.listInstallations = async (req, res, next) => {
  try {
    const user = await currentUser(req);
    res.json({ installations: await installationService.listInstallations(user.id) });
  } catch (error) {
    next(error);
  }
};

exports.removeInstallation = async (req, res, next) => {
  try {
    const user = await currentUser(req);
    res.json(await installationService.removeInstallation(user.id, req.params.id));
  } catch (error) {
    next(error);
  }
};

exports.listRepositories = async (req, res, next) => {
  try {
    const user = await currentUser(req);
    res.json({ repositories: await installationService.listRepositories(user.id, req.params.id) });
  } catch (error) {
    next(error);
  }
};

exports.createRepository = async (req, res, next) => {
  try {
    const user = await currentUser(req);
    const result = await installationService.createRepository(user.id, req.params.id, {
      name: req.body?.name,
    });
    res.status(201).json(result);
  } catch (error) {
    req.log.error("GitHub repository creation failed", { error: error.message });
    next(error);
  }
};
