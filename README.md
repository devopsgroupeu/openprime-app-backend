# OpenPrime Backend API

Backend service for OpenPrime Infrastructure Deployment Platform.

## Features

- RESTful API for infrastructure management
- YAML/JSON configuration processing
- Integration with Python processing service
- Helm chart management and validation
- Terraform generation and validation
- AWS infrastructure support (Azure, GCP and on-premise are on the roadmap)
- Security middleware (helmet, CORS, rate limiting)
- Comprehensive logging and error handling

## Prerequisites

- Node.js (v16 or higher)
- Python 3.8+ (for processing service)
- npm or yarn

## Installation

1. Clone the repository:

```bash
git clone <repository-url>
cd openprime-backend
```

2. Install dependencies:

```bash
npm install
```

3. Copy environment variables:

```bash
cp .env.example .env
```

4. Configure environment variables in `.env`

5. Create logs directory:

```bash
mkdir logs
```

## Running the Application

### Development mode:

```bash
npm run dev
```

### Production mode:

```bash
npm start
```

### Run tests:

```bash
npm test
```

## API Endpoints

Everything below is mounted under `/api` and requires a Keycloak JWT, except
`GET /health`, which is served on the server root.

Authentication and limits:

- Tokens are verified against Keycloak's signing keys, which are loaded at startup and refreshed every 10 minutes. A token with an unknown `kid` triggers at most one refetch every 30 seconds, so it cannot exhaust anything that valid tokens depend on. If the keys cannot be fetched, the API answers `503`, not `401`.
- A user deactivated in OpenPrime (`is_active = false`) gets `403`. The check is cached for 30 seconds per user and pod.
- Each signed-in user gets 600 requests per 15 minutes, with job polling exempt. A per-IP limit of 1000 requests per 15 minutes guards against floods ahead of authentication. Both are held in memory, per pod. `trust proxy` is `1` (browser → ALB → pod).
- JSON bodies are limited to 1 MB; the largest legitimate one, a fully configured environment, is about 120 KiB.

Every response carries an `X-Request-ID`. A client may send its own (letters, digits and `-`, at most 64 characters); anything else is replaced with a generated id. An unexpected error answers `{ "error": "Internal Server Error", "requestId": ... }` and the detail is logged under that id; a 4xx keeps its message.

### Environments

- `GET /api/environments` - List the caller's environments
- `GET /api/environments/:id` - Get one environment
- `POST /api/environments` - Create an environment
- `PUT /api/environments/:id` - Update it. `name` and `globalPrefix` are immutable and a differing value is rejected with 400

`gitRepository.branch` must be a name git itself accepts (`git check-ref-format --branch`: no leading `-`, no `..`, spaces or `~^:?*[\`, no component starting with `.` or ending in `.lock`, not `HEAD`); an empty branch means the repository's default.

A push connects over SSH with `StrictHostKeyChecking=accept-new` and a `known_hosts` that already holds the published host keys of github.com and gitlab.com (`src/config/pinnedHostKeys.js`), so a changed key for those hosts is refused. Any other host, e.g. a self-hosted GitLab, is trusted on first use for that push only. When a provider rotates its keys, update that file.

- `DELETE /api/environments/:id` - Delete it
- `POST /api/environments/:id/generate` - Start a generation job
- `POST /api/environments/:id/push` - Push the generated repository to the customer's Git
- `POST /api/environments/terraform-backend/create` - Create the S3 state backend via StateCraft

### Jobs

Generation and push are asynchronous: `generate` returns a job, which is polled
and then downloaded.

- `GET /api/jobs/:jobId` - Job status: `queued`, `running`, `succeeded`, `failed`
- `GET /api/jobs/:jobId/download` - Download the generated archive

### Catalog

- `GET /api/catalog` - The service catalog, proxied from Injecto

The wizard is built from this document rather than from a hardcoded list. The
`ETag` is the templates commit, so a client holding the current catalog gets a
`304`; a `Warning: 110` header means it is being served from cache because Injecto
was unreachable.

### Cloud credentials

- `GET /api/cloud-credentials` - List credentials
- `POST /api/cloud-credentials` - Create one
- `GET /api/cloud-credentials/:credentialId` - Get one
- `PUT /api/cloud-credentials/:credentialId` - Update one
- `DELETE /api/cloud-credentials/:credentialId` - Delete one
- `PUT /api/cloud-credentials/:credentialId/default` - Mark as the account default

Secrets are AES-256-GCM encrypted at rest and redacted from every response. Invalid input (an unknown provider, an empty name or identifier, `credentials` that is not an object, a non-boolean `isDefault`, or a `:credentialId` that is not a UUID) answers 400 `{ "errors": [...] }` before anything is read or written.

### Users

- `GET /api/users/me` - Current user
- `PUT /api/users/me/profile` - Update `firstName`, `lastName` (each at most 100 characters) and `email` (must be a valid address). An empty value is accepted, since the settings page always sends all three; an invalid one is a 400
- `GET /api/users/me/preferences` - Get preferences
- `PUT /api/users/me/preferences` - Update preferences. Only `theme`, `notifications`, `defaultProvider`, `defaultRegion` and `gitIntegration.platform`/`gitIntegration.orgUrl` are stored; other fields are ignored and an invalid value is a 400
- `GET /api/users` - List all users (**admin only**)

### AI

- `POST /api/ai/chat` - Configuration assistance via AWS Bedrock

The backend decides what reaches the model, whatever the client sends. Client `system` messages are dropped; only `user`/`assistant` turns are accepted, of which the last 20 are forwarded, each cut at 4,000 characters. The environment context is rebuilt from an allow-list (environment name, provider, region and the catalog-described settings of the enabled services) and sent as a delimited user turn: the repository URL and SSH key, cloud credential IDs, Helm values and free-form objects never leave the backend. `currentService`/`topic` must name a catalog service (400 otherwise). Each user gets `AI_CHAT_MAX_PER_MINUTE` (default 20) and `AI_CHAT_MAX_PER_DAY` (default 400) requests, counted per pod. A dropped connection cancels the Bedrock call.

### Health

- `GET /health` - Health check. On the server root, outside `/api` and outside the rate limiter

> **These endpoints used to be documented and have never existed:** everything under
> `/api/helm/*`, `/api/terraform/*`, `/api/deployments/*` and `/api/settings/*`, plus
> `POST /api/environments/:id/deploy`, `GET /api/environments/:id/status` and
> `GET /api/environments/:id/export`. `src/routes/` contains exactly `ai.js`,
> `catalog.js`, `cloudCredentials.js`, `environments.js`, `jobs.js` and `users.js`.
> Deploying is the customer's own generated pipeline's job, not this API's.

## Metrics

- `GET /metrics` - Prometheus metrics, on the **separate metrics port** (`METRICS_PORT`,
  default `9090`), never on the API port. The endpoint is unauthenticated, so it is kept off
  the port the public ingress routes to; Prometheus scrapes it in-cluster through the chart's
  ServiceMonitor. The API pods and the job worker both serve it. Set `METRICS_ENABLED=false`
  to not start the listener.
- Chart behaviour: the ServiceMonitor is only rendered on clusters that serve
  `monitoring.coreos.com/v1` (the Prometheus Operator CRDs); with `networkPolicy.enabled` the
  chart adds a rule letting `metrics.scrapeNamespaceSelector` (default `monitoring`) reach the
  metrics port; and if `service.type` is not `ClusterIP` the metrics port moves to a separate
  ClusterIP `-metrics` Service so it is never exposed outside the cluster.

| Metric                                                                                                     | What it measures                                                                       |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `http_requests_total`, `http_request_duration_seconds`                                                     | Requests by `method`, `route` (the matched pattern) and `status_code`; probes excluded |
| `openprime_jobs_total`, `openprime_job_duration_seconds`                                                   | Generate/push executions by `type` and `outcome` (`succeeded`, `retried`, `failed`)    |
| `openprime_jobs_in_flight`, `openprime_jobs_expired_total`                                                 | Jobs executing now; queued jobs the deadline sweep failed                              |
| `openprime_db_pool_connections`, `openprime_db_pool_max_connections`, `openprime_db_pool_pending_acquires` | Sequelize pool usage and saturation                                                    |
| `openprime_bedrock_requests_total`, `openprime_bedrock_request_duration_seconds`                           | Bedrock calls by `operation` and `outcome` (`success`, `throttled`, `error`)           |
| `openprime_bedrock_throttles_total`                                                                        | Every Bedrock `ThrottlingException`, including retried ones                            |

Default Node.js process metrics (CPU, memory, event loop lag, GC) are included. The HTTP metric
names and labels match Injecto and StateCraft, so one query works across all three services.

Every series is created at zero when the process starts. A labelled series otherwise appears with
its first event, already at 1, and `increase()`/`rate()` never see that event; with little traffic
and pods replaced every few hours, that loses most events. The HTTP series are created for each
registered route with the status codes it answers: each file in `src/routes/` lists them in
`router.statusCodes`, every route also gets the auth codes and `499`, every GET `304`, and the
metrics tests fail when a route is missing there. The request counter is created for every code,
the duration histogram only for codes below 400. Requests no route matched (scanners, CORS
preflights, the per-IP rate limit) keep the single label `unmatched`.

A series created at zero still has to be scraped once before the first event moves it. The job
worker waits `JOB_START_DELAY_MS` (default 45 s, none with metrics off) before its first claim, so
Prometheus scrapes the zeroed job series before a job that was waiting during a restart moves them.
The API does not wait: a request or Bedrock call in the seconds between the pod turning Ready and
its first scrape can still be missed by `increase()`.

### Usage metrics

The `openprime_usage_*` metrics answer "how many people use OpenPrime". They come from the process
that runs the job worker: the single worker pod in production, so each has one series. Internal
accounts are emails at `devopsgroup.sk`, plus the addresses in `INTERNAL_USER_EMAILS`
(comma-separated, case-insensitive). Subdomains (`x@mail.devopsgroup.sk`) are not internal.

The gauges are counted in the database every `USAGE_METRICS_INTERVAL_MS` (default 5 minutes), not
at scrape time, with internal accounts left out. A refresh is one read-only transaction on one pool
connection, each query cut off after 30 s, and the next refresh starts only after the previous one
has finished. A failed refresh keeps the previous values.

| Metric                                                | What it measures                                                                                          |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `openprime_usage_registered_users`                    | Users with a `users` row, created the first time a person uses the app; deactivated users included        |
| `openprime_usage_new_users{window="30d"}`             | Users whose row was created in the last 30 days                                                           |
| `openprime_usage_active_users{window="7d"\|"30d"}`    | Users with an authenticated request in the window (`users.last_seen_at`)                                  |
| `openprime_usage_environments{stage}`                 | Environments that exist now: `created` (all), `generated` / `pushed` (the last attempt succeeded)         |
| `openprime_usage_funnel_users{step}`                  | People who reached each step: `signed_up` (= registered), `created_environment`, `generated`, `pushed`    |
| `openprime_usage_signups_by_month{month}`             | Users registered per calendar month (UTC, `YYYY-MM`), every month since the first sign-up                 |
| `openprime_usage_environments_by_provider{provider}`  | Environments that exist now, by cloud provider; all four providers, 0 when unused                         |
| `openprime_usage_building_blocks{kind, name}`         | Environments that exist now with an enabled `service`, or `helm_chart` of an enabled service; top 25 each |
| `openprime_usage_jobs_succeeded_total{type, account}` | Counter of generate/push jobs that succeeded, by the owner's `account` (`external`, `internal`)           |
| `openprime_usage_last_refresh_timestamp_seconds`      | When the gauges were last refreshed; 0 until the first refresh                                            |

What the counts leave out:

- Environments and jobs whose owner row is gone count as external.
- `generated` / `pushed` look at the environment's last attempt only: one that generated fine and
  then failed a regenerate is not counted. The funnel reads them the same way, per person: someone
  with at least one such environment.
- Service and chart names come from the stored `environments.services`, which the catalog checks
  only for AWS and only when Injecto answers. So a name becomes a label only if it matches
  `^[A-Za-z][A-Za-z0-9_-]{0,63}$`, and only the 25 most used of each kind are exported. The monthly
  and building-block series are replaced on each refresh, so a month or block that drops out does
  not keep an old value.
- The succeeded-jobs counter is incremented by the worker as each job succeeds, rather than counted
  from the `jobs` table, because deleting an environment deletes its jobs. It counts async jobs
  only: generate/push requests without the `X-Async-Jobs` header (frontends older than the job
  model) run inline and are not counted here, nor in `openprime_jobs_total`.

`users.last_seen_at` is written by the auth middleware at most once an hour per user: each API pod
throttles its own writes, and the `UPDATE` skips a row seen within the hour, which holds the limit
across pods. The write is not awaited and never fails a request.

### Grafana dashboards

The OpenPrime dashboards (Overview, Backend API, Jobs & AI, Usage) are not part of this chart: they are
provisioned by the observability stack, as code in the argocd-apps repository
(`dashboards/openprime`, deployed by the `openprime-dashboards` Application). They query the
metrics listed above, so a change to a metric name or label needs a matching dashboard change there.

## Project Structure

```
openprime-backend/
├── src/
│   ├── server.js              # Express server setup
│   ├── routes/                # API routes
│   │   ├── index.js
│   │   ├── ai.js
│   │   ├── catalog.js
│   │   ├── cloudCredentials.js
│   │   ├── environments.js
│   │   ├── jobs.js
│   │   └── users.js
│   ├── controllers/           # Route controllers
│   │   ├── aiController.js
│   │   ├── catalogController.js
│   │   ├── cloudCredentialController.js
│   │   ├── environmentController.js
│   │   ├── jobController.js
│   │   └── userController.js
│   ├── services/              # Business logic
│   │   ├── aiService.js
│   │   ├── catalogService.js       # caches the Injecto catalog
│   │   ├── cloudCredentialService.js
│   │   ├── environmentService.js   # prepareInjectoData() lives here
│   │   ├── jobProcessor.js
│   │   ├── jobService.js
│   │   ├── statecraftService.js
│   │   └── userService.js
│   ├── migrations/            # umzug migrations, applied by a PreSync job
│   ├── validators/            # Input validation
│   │   └── environmentValidator.js
│   ├── middleware/            # Custom middleware
│   │   ├── errorHandler.js
│   │   └── httpMetrics.js     # RED metrics by route pattern
│   └── utils/                 # Utilities
│       ├── logger.js
│       └── metrics.js         # Prometheus registry + metrics-port listener
├── uploads/                   # File uploads directory
├── logs/                      # Application logs
├── tests/                     # Test files
├── package.json
├── .env.example
└── README.md
```

## Supply chain

Every image published to `ghcr.io/devopsgroupeu/openprime-app-backend` carries:

- a **keyless [cosign](https://github.com/sigstore/cosign) signature**, made by the publish workflow with GitHub's OIDC identity (no long-lived signing key exists);
- an **SBOM** (SPDX) and **build provenance**, attached to the image as attestations by BuildKit.

Before a release is cut, CI builds the image from the same commit (linux/amd64) and scans it, together with the production dependencies in `package-lock.json`, with Trivy. A fixable HIGH or CRITICAL vulnerability stops the release. Pull requests run the same scan, plus CodeQL (`javascript-typescript`) and `helm lint --strict` + kubeconform on `chart/ci/*-values.yaml`. Dependencies are installed with `npm ci` from the committed lock file, the base image is pinned by digest, and all GitHub Actions are pinned to commit SHAs.

The image runs as uid/gid 1000 with the application code root-owned, works with a read-only root filesystem (only `/tmp` must be writable), and contains no npm.

### Verify the signature

Use cosign v3.1.4 or newer (the publish workflow signs with v3.1.4):

```bash
cosign verify ghcr.io/devopsgroupeu/openprime-app-backend:<version> \
  --certificate-identity "https://github.com/devopsgroupeu/openprime-app-backend/.github/workflows/reusable-docker-publish.yml@refs/heads/main" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

## License

Appache 2.0
