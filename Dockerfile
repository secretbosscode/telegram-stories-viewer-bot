# =========================================================================
# Stage 1: The "Builder" - Compile a secure `gosu` binary from source
# =========================================================================
# Use the official Go image based on Debian Bookworm to perfectly match our final image's OS.
FROM golang:1.24-alpine AS builder

# Install git, which is needed to clone the gosu source code.
RUN apk add --no-cache git

# Set the version of gosu we want to build. 1.17 is the latest stable version.
ENV GOSU_VERSION=1.17

# Clone the gosu repository, check out the specific version tag...
RUN git clone https://github.com/tianon/gosu.git /gosu
RUN cd /gosu && git checkout "$GOSU_VERSION"

# ...and build it as a static binary, which is self-contained.
# CGO_ENABLED=0 ensures no C libraries are linked.
# -ldflags "-s -w" strips debug symbols, making the binary smaller.
RUN cd /gosu && CGO_ENABLED=0 go build -v -ldflags="-s -w" -o /usr/local/bin/gosu .

# =========================================================================
# Stage 2: Dependency manifest with the release version normalised
# =========================================================================
# auto-release.yml bumps "version" in package.json and package-lock.json on
# every push to main. Copying those files straight into the image would change
# the `npm ci` layer's cache key on every release even when no dependency
# changed, so every publish reinstalled node_modules and pushed a new copy of
# it. Only the root version is rewritten here; dependency data is untouched,
# and the real files are copied over these by `COPY . .` further down, so the
# shipped package.json still carries the released version.
FROM node:22-alpine AS manifest
WORKDIR /src
COPY package.json package-lock.json ./
RUN node -e ' \
  const fs = require("fs"); \
  for (const f of ["package.json", "package-lock.json"]) { \
    const j = JSON.parse(fs.readFileSync(f, "utf8")); \
    j.version = "0.0.0"; \
    if (j.packages && j.packages[""]) j.packages[""].version = "0.0.0"; \
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n"); \
  }'

# =========================================================================
# Stage 3: Dependencies - full install, then a production-only copy
# =========================================================================
# The compilers better-sqlite3 may need (python3, make, g++) and the dev
# toolchain (TypeScript, Jest, ESLint) live only in these stages. The runtime
# image copies the compiled dist/ and the pruned production node_modules out
# of them, so none of that ships. Both installs depend only on the normalised
# manifest, so a release that changes no dependency reuses them from cache
# and the runtime node_modules layer is not re-pushed.
FROM node:22-alpine AS deps

RUN apk add --no-cache python3 make g++

# Ensure the latest npm is installed to avoid upgrade notices
RUN npm install -g npm@11.4.1

WORKDIR /app
COPY --from=manifest /src/package.json /src/package-lock.json ./
RUN npm ci --legacy-peer-deps

FROM deps AS prod-deps
RUN npm prune --omit=dev --legacy-peer-deps

# =========================================================================
# Stage 4: Build - compile TypeScript with the full toolchain
# =========================================================================
FROM deps AS build
COPY . .
RUN npm run build

# =========================================================================
# Stage 5: The application image
# =========================================================================
# Use the official Node.js LTS alpine runtime as our secure and reliable base.
FROM node:22-alpine AS app

# Copy the freshly compiled gosu binary from our builder stage.
COPY --from=builder /usr/local/bin/gosu /usr/local/bin/gosu

# Runtime system packages only: the sqlite CLI for inspecting /data by hand,
# and shadow for the PUID/PGID remapping in entrypoint.sh.
# The last four are what telegram-bot-api links against.
RUN apk add --no-cache sqlite shadow libssl3 libcrypto3 libstdc++ zlib

# Telegram's own Bot API server, started by bot-api.sh. Unlike the hosted one
# it accepts uploads over 50 MB.
COPY --from=aiogram/telegram-bot-api:10.5 /usr/local/bin/telegram-bot-api /usr/local/bin/telegram-bot-api

# Set the working directory inside the container.
WORKDIR /app

# =========================================================================
# Create a generic, non-root user and group
# =========================================================================
RUN addgroup --system --gid 1001 appgroup
RUN adduser --system --uid 1001 --ingroup appgroup --shell /bin/sh appuser

# =========================================================================
# Copy the built application
# =========================================================================
# Everything under /app is owned by appuser:appgroup, as before. The real
# package.json (with the released version) comes from the build stage's
# `COPY . .`, not the normalised manifest.
RUN chown appuser:appgroup /app
# node_modules goes first: it depends only on the normalised manifest, so
# its layer stays identical across releases. Anything copied before it would
# change on every version bump and drag this layer along.
COPY --from=prod-deps --chown=appuser:appgroup /app/node_modules ./node_modules
COPY --from=build --chown=appuser:appgroup /app/package.json /app/package-lock.json ./
COPY --from=build --chown=appuser:appgroup /app/dist ./dist

# =========================================================================
# Set up environment and permissions
# =========================================================================
# Modes are set explicitly so the image never depends on the file mode the
# checkout happened to produce (entrypoint.sh is 0644 in git).
COPY entrypoint.sh healthcheck.sh bot-api.sh bot-api-check.js /usr/local/bin/
RUN chmod 0755 /usr/local/bin/entrypoint.sh /usr/local/bin/healthcheck.sh \
  && chmod 0644 /usr/local/bin/bot-api.sh /usr/local/bin/bot-api-check.js

# Do NOT set `USER appuser` here. The container must start as root so that
# entrypoint.sh can apply the PUID/PGID mapping and chown /data before dropping
# privileges to appuser via gosu. Setting USER here would skip every
# `id -u = 0` branch in entrypoint.sh, leaving /data potentially unwritable.

# Set our script as the entrypoint for the container.
ENTRYPOINT ["entrypoint.sh"]

HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["/usr/local/bin/healthcheck.sh"]

# =========================================================================
# Define the default command
# =========================================================================
CMD ["node", "dist/index.js"]

# =========================================================================
# Stage 6: Pre-publish verification (CI only: `--target verify`)
# =========================================================================
# Not part of the default build. docker-publish.yml builds this target before
# pushing. First the real entrypoint is exercised under the deployment
# UID/GID against the exact dist and production node_modules that ship. Then
# the dev toolchain, sources and tests are layered on (same lockfile, same
# compiled better-sqlite3) and the Jest suite runs. Everything happens inside
# the BuildKit sandbox, so the tests' writes to /data never touch the runner
# or the TrueNAS host.
FROM app AS verify
ENV NODE_ENV=test \
    PROD_BOT_TOKEN=test-token \
    DEV_BOT_TOKEN=test-token \
    USERBOT_API_ID=1 \
    USERBOT_API_HASH=test-hash \
    USERBOT_PHONE_NUMBER=+15555550100 \
    USERBOT_PASSWORD= \
    USERBOT_PHONE_CODE= \
    BOT_ADMIN_ID=999
RUN set -eu; \
    for f in entrypoint.sh healthcheck.sh; do \
      mode=$(stat -c '%a %u:%g' "/usr/local/bin/$f"); \
      echo "$f: $mode"; \
      [ "$mode" = "755 0:0" ] || { echo "$f must be 0755 root:root" >&2; exit 1; }; \
    done; \
    for tool in python3 make g++ gcc tsc jest; do \
      if command -v "$tool" >/dev/null 2>&1 || [ -e "/app/node_modules/.bin/$tool" ]; then \
        echo "$tool must not ship in the runtime image" >&2; exit 1; \
      fi; \
    done; \
    rm -rf /data && mkdir /data; \
    PUID=568 PGID=568 /usr/local/bin/entrypoint.sh sh -c ' \
      set -eu; \
      [ "$(id -u):$(id -g)" = "568:568" ] || { echo "running as $(id -u):$(id -g), expected 568:568" >&2; exit 1; }; \
      touch /data/.write-probe && rm /data/.write-probe; \
      test -r /app/dist/index.js; \
      telegram-bot-api --version; \
      cd /app && node -e "new (require(\"better-sqlite3\"))(\":memory:\").prepare(\"select 1\").get()"; \
      cd /app && node -e "for (const m of [\"telegraf\",\"teleproto\",\"effector\",\"dotenv\",\"node-cron\",\"bip32\",\"bitcoinjs-lib\",\"tiny-secp256k1\",\"p-limit\",\"big-integer\",\"bs58check\",\"jpeg-js\"]) require(m)"; \
      echo "entrypoint OK: app user $(id -u):$(id -g) can write /data and load runtime modules"'
RUN rm -rf /app/node_modules
COPY --from=deps --chown=appuser:appgroup /app/node_modules /app/node_modules
COPY --chown=appuser:appgroup . /app/
RUN rm -rf /data && mkdir -p /data && chown appuser:appgroup /data
RUN gosu appuser timeout 360s npm test -- --runInBand --forceExit

# =========================================================================
# Default target: the application image (keep this stage last)
# =========================================================================
FROM app
