# Build only from a trusted checkout. Worker code is supplied at run time, offline.
FROM docker.io/library/node:22-bookworm
WORKDIR /deps
COPY package.json package-lock.json ./
COPY bb-plugin-postbox/package.json bb-plugin-postbox/package-lock.json ./bb-plugin-postbox/
RUN npm ci --no-audit --no-fund && npm ci --prefix bb-plugin-postbox --no-audit --no-fund
COPY scripts/postbox-checks.sh /usr/local/bin/postbox-checks
USER node
WORKDIR /home/node
ENTRYPOINT ["/bin/sh", "/usr/local/bin/postbox-checks"]
