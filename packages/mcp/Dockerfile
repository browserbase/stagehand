# Build from the repository root so the workspace and lockfile are in context:
#   docker build -f packages/mcp/Dockerfile -t stagehand-mcp .
#
# Chrome needs more than the default 64 MB of shared memory. Either run with
# --shm-size=1g or keep the --disable-dev-shm-usage default set below.

ARG NODE_VERSION=22-bookworm-slim
ARG PNPM_VERSION=11.10.0

FROM node:${NODE_VERSION} AS builder
ARG PNPM_VERSION
RUN npm install --global pnpm@${PNPM_VERSION}
WORKDIR /repo

# The Stagehand extension is copied into the SDK's dist at build time and is
# loaded into Chrome over CDP at runtime, so the browser tooling has to be
# built here rather than pulled from the registry.
COPY . .
RUN pnpm install --frozen-lockfile --filter=@browserbasehq/stagehand-mcp... \
  && pnpm turbo run build --filter=@browserbasehq/stagehand-mcp \
  && pnpm --filter=@browserbasehq/stagehand-mcp deploy --prod --legacy /app


FROM node:${NODE_VERSION} AS runtime

RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    chromium \
    ca-certificates \
    dumb-init \
    fonts-liberation \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder --chown=node:node /app /app

ENV NODE_ENV=production \
    STAGEHAND_MCP_TRANSPORT=http \
    STAGEHAND_MCP_HOST=0.0.0.0 \
    PORT=8931 \
    STAGEHAND_BROWSER=local \
    STAGEHAND_HEADLESS=true \
    STAGEHAND_CHROME_PATH=/usr/bin/chromium \
    # Chrome's own sandbox needs privileges that containers withhold by
    # default; the container boundary is the isolation here.
    STAGEHAND_CHROME_SANDBOX=false \
    STAGEHAND_CHROME_ARGS=--disable-dev-shm-usage,--disable-gpu

USER node
EXPOSE 8931

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8931)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# dumb-init reaps the Chrome processes that Stagehand leaves behind when a
# session is torn down.
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/bin.mjs"]
