# The donor image ships the shim that @cloudflare/sandbox runs in the container.
# Keep its tag equal to the installed @cloudflare/sandbox version.
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools

FROM node:26-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates gh git ripgrep \
  && rm -rf /var/lib/apt/lists/*
# Pinned: flags, the extension API and the event format can change between releases.
RUN npm install --global --ignore-scripts @earendil-works/pi-coding-agent@0.87.1
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY container/ /opt/agent/
# pi 0.87.1's own catalog stops at gpt-6-sol. This adds gpt-6.2-sol to its built-in openai provider (figures copied from
# pi 1.7.0's catalog entry), so the worker can use it without a major upgrade of pi. HOME is /root for every run.
# When pi is upgraded to a version whose own catalog has gpt-6.2-sol (1.x does), remove this file: a models.json
# entry replaces the native one, and would drop fields newer pi adds (e.g. compat.supportsMidConvoEffort, type).
# Upgrade check (`--list-models` cannot show it): build ModelRuntime.create({ modelsPath, allowModelNetwork: false })
# once with this file's path and once with null, and compare getModel('openai', 'gpt-6.2-sol') on `type` and
# `compat.supportsMidConvoEffort`; if the native entry carries them and this one drops them, delete this file.
COPY container/pi/models.json /root/.pi/agent/models.json
RUN printf '#!/bin/sh\nexec node /opt/agent/report.mjs "$@"\n' >/usr/local/bin/report \
  && chmod +x /usr/local/bin/report
WORKDIR /workspace
CMD ["sleep", "infinity"]
