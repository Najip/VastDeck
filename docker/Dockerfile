# VastDeck's rental image: Open WebUI with Ollama, plus the programs Vast's SSH
# launch mode expects to find.
#
# Why: in SSH launch mode Vast builds a layer on top of the image that installs
# openssh-server and a few tools with one apt-get line. That line also asks for
# software-properties-common, which Debian trixie (what open-webui:ollama is now
# built on) no longer has, so apt-get installs nothing, Vast hides the error, and
# the machine starts with no SSH at all ("ssh: command not found" every second,
# connection refused). With everything already here, Vast's line still fails, but
# nothing is missing: /etc/ssh exists, its settings get written, sshd starts.
#
# The image keeps open-webui's own entrypoint and settings; it only adds packages.
# Built and pushed by .github/workflows/image.yml (weekly, to follow upstream).
ARG BASE=ghcr.io/open-webui/open-webui:ollama
FROM ${BASE}

USER root
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        openssh-server openssh-client tmux git wget curl less locales sudo rsync ca-certificates; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir -p /run/sshd /root/.ssh; chmod 700 /root/.ssh; \
    command -v ssh; command -v sshd || test -x /usr/sbin/sshd; test -f /etc/ssh/sshd_config

LABEL org.opencontainers.image.source="https://github.com/Najip/VastDeck" \
      org.opencontainers.image.description="Open WebUI with Ollama, ready for Vast.ai's SSH launch mode (VastDeck)" \
      org.opencontainers.image.licenses="MIT"
