# ==============================================================================
# SK COSMETIC — POS Customer Display System
# Production Dockerfile (Node.js 24 LTS Alpine, Non-Root, Multi-Stage)
# ==============================================================================

# ------------------------------------------------------------------------------
# Stage 1: Install production dependencies cleanly
# ------------------------------------------------------------------------------
FROM node:24-alpine AS deps

WORKDIR /app

# Copy only manifests first to maximize Docker layer cache reuse
COPY package.json package-lock.json ./

# Install production-only dependencies deterministically from lockfile
RUN npm ci --omit=dev && npm cache clean --force

# ------------------------------------------------------------------------------
# Stage 2: Minimal hardened runtime image
# ------------------------------------------------------------------------------
FROM node:24-alpine AS runtime

# Apply latest Alpine security patches
RUN apk upgrade --no-cache

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app

# Copy installed production dependencies from deps stage
COPY --from=deps --chown=node:node /app/node_modules ./node_modules

# Copy only runtime application code and static assets
COPY --chown=node:node package.json server.js app.js ./
COPY --chown=node:node api ./api
COPY --chown=node:node public ./public

# Prepare writable audit logs directory owned by non-root user
RUN mkdir -p /app/logs && chown -R node:node /app/logs

# Switch to built-in unprivileged user (UID 1000, GID 1000)
USER node

# Expose internal container port only (reverse proxy / Coolify handles ingress)
EXPOSE 3000

# Graceful shutdown signal
STOPSIGNAL SIGTERM

# Built-in health probe using Node.js native fetch (no curl/wget required)
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const p=process.env.PORT||3000;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
