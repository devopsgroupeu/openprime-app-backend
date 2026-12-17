// src/routes/github.js
// Connecting GitHub through the OpenPrime GitHub App. Everything but /status
// answers 404 while no App is configured (GITHUB_APP_ID), so an install without
// an App behaves as if the feature did not exist.
const express = require("express");
const rateLimit = require("express-rate-limit");
const { param, body, validationResult } = require("express-validator");
const router = express.Router();
const githubController = require("../controllers/githubController");
const { authenticateToken } = require("../middleware/auth");
const { isGithubAppEnabled } = require("../config/githubApp");

// Every route but /status calls GitHub with the App's or the user's token:
// a bucket of their own, besides the general API limiter, so one client
// cannot spend the App's GitHub rate limit for everyone. The wizard asks a
// handful of times per environment.
router.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: "draft-6",
    legacyHeaders: false,
    message: { error: "Too many GitHub requests, please try again later." },
  }),
);

function requireEnabled(req, res, next) {
  if (!isGithubAppEnabled()) {
    return res.status(404).json({ error: "GitHub connection is not enabled" });
  }
  next();
}

function rejectInvalid(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  next();
}

const idParam = param("id").isUUID().withMessage("Invalid GitHub connection id");

router.get("/status", authenticateToken, githubController.getStatus);

router.get("/install-url", authenticateToken, requireEnabled, githubController.getInstallUrl);

router.get("/authorize-url", authenticateToken, requireEnabled, githubController.getAuthorizeUrl);

router.post(
  "/connect",
  authenticateToken,
  requireEnabled,
  body("state").isString().isLength({ min: 1, max: 512 }),
  body("code").optional({ values: "falsy" }).isString().isLength({ max: 256 }),
  body("installationId").optional({ values: "falsy" }).isInt({ min: 1 }),
  body("setupAction").optional({ values: "falsy" }).isIn(["install", "update", "request"]),
  rejectInvalid,
  githubController.connect,
);

router.get("/installations", authenticateToken, requireEnabled, githubController.listInstallations);

router.delete(
  "/installations/:id",
  authenticateToken,
  requireEnabled,
  idParam,
  rejectInvalid,
  githubController.removeInstallation,
);

router.get(
  "/installations/:id/repositories",
  authenticateToken,
  requireEnabled,
  idParam,
  rejectInvalid,
  githubController.listRepositories,
);

router.post(
  "/installations/:id/repositories",
  authenticateToken,
  requireEnabled,
  idParam,
  rejectInvalid,
  githubController.createRepository,
);

// Status codes each route answers, besides the ones every route can (see
// src/routes/environments.js). 502/503: GitHub failed or rate-limited us.
router.statusCodes = {
  "GET /status": [200],
  "GET /install-url": [200, 404],
  "GET /authorize-url": [200, 404],
  "POST /connect": [200, 201, 202, 400, 403, 404, 409, 502, 503],
  "GET /installations": [200, 404, 502, 503],
  "DELETE /installations/:id": [200, 400, 404],
  "GET /installations/:id/repositories": [200, 400, 404, 409, 502, 503],
  "POST /installations/:id/repositories": [201, 400, 403, 404, 409, 502, 503],
};

module.exports = router;
