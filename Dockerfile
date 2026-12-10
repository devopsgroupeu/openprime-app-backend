# Multi-stage Dockerfile for OpenPrime Backend

# Base image pinned by digest (H96). Dependabot's docker ecosystem bumps the tag
# and the digest together.
FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS builder

# Install build dependencies
WORKDIR /app

# Copy package files first for better caching
COPY package*.json ./

# Install all dependencies (including dev dependencies for potential build steps)
RUN npm ci --include=dev

# Copy source code
COPY src/ ./src/

# Production stage
FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS production

WORKDIR /app

# Copy package files
COPY package*.json ./

# git and ssh for the push jobs (simple-git shells out to them).
# libcrypto3/libssl3: CVE-2026-124709 (OpenSSL), fixed in 3.5.9-r2, which the
#   pinned base digest does not carry yet. Remove the upgrade once Dependabot
#   bumps the digest to a rebuild that includes it.
# busybox/busybox-binsh/ssl_client: CVE-2026-140044 (BusyBox), fixed in
#   1.37.0-r32; same reason, remove with the digest bump.
RUN apk add --no-cache git openssh \
 && apk upgrade --no-cache libcrypto3 libssl3 busybox busybox-binsh ssl_client

# Install only production dependencies from the lock file (npm ci verifies the
# integrity hashes in package-lock.json), then remove npm itself: nothing runs
# it at runtime (CMD, the migration Job and the HEALTHCHECK all call node
# directly), and its bundled undici and brace-expansion are what Trivy flags in
# the image.
RUN npm ci --omit=dev \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm

# Copy application files from builder stage. Code and node_modules stay
# root-owned (read-only for the app user), so a compromised process cannot
# rewrite them.
COPY --from=builder /app/src ./src

# The only paths the app writes under /app: logs/ (file logging, off in
# Kubernetes) and uploads/ (UPLOADS_DIR). Pushes write to /tmp.
RUN mkdir -p logs uploads/helm \
 && chown -R 1000:1000 logs uploads

# Run as the base image's own `node` user (uid/gid 1000), the uid the chart's
# securityContext sets (H97). Numeric, so the kubelet can verify runAsNonRoot.
USER 1000:1000

# Expose port
EXPOSE 3001

# Prometheus metrics, served on their own port so they are never reachable
# through the ingress that fronts the API port (see src/utils/metrics.js)
EXPOSE 9090

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD node -e "require('http').get('http://localhost:3001/health', (res) => { process.exit(res.statusCode === 200 ? 0 : 1) })"

CMD ["node", "src/server.js"]
