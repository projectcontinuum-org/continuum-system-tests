# The tool box that runs the whole system test suite (`make full`): k6, Node, Puppeteer with Chromium, the docker CLI with
# the compose plugin (registry-ttl and the theme suite drive containers), the aws CLI, make, jq, curl and socat.
FROM grafana/k6:latest AS k6
FROM docker:cli AS docker

FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      awscli bash ca-certificates chromium curl fonts-liberation git jq make socat \
 && rm -rf /var/lib/apt/lists/*

COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose

# The browser suites load puppeteer from PUPPETEER_PATH and launch the system Chromium (no download).
ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_PATH=/opt/tools/node_modules/puppeteer
RUN mkdir -p /opt/tools && cd /opt/tools && npm install --no-audit --no-fund puppeteer@^25.19.0

COPY entrypoint.sh /usr/local/bin/system-tests-entrypoint
RUN chmod +x /usr/local/bin/system-tests-entrypoint

ENTRYPOINT ["system-tests-entrypoint"]
CMD ["./scripts/full.sh"]
