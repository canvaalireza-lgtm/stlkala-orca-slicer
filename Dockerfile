FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive
ENV ORCA_VERSION=2.2.0

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl ca-certificates xz-utils xvfb \
    libgl1 libglu1-mesa libegl1 libopengl0 \
    libgtk-3-0 libwebkit2gtk-4.0-37 \
    libglib2.0-0 libfontconfig1 libdbus-1-3 \
    libx11-6 libxrender1 libxext6 libxkbcommon0 libxkbcommon-x11-0 \
    libnss3 libasound2 \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js 20
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Download and extract OrcaSlicer Linux AppImage (no FUSE needed via --appimage-extract)
RUN mkdir -p /opt/orcaslicer && cd /opt/orcaslicer \
    && curl -fL "https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v${ORCA_VERSION}/OrcaSlicer_Linux_V${ORCA_VERSION}.AppImage" -o OrcaSlicer.AppImage \
    && chmod +x OrcaSlicer.AppImage \
    && ./OrcaSlicer.AppImage --appimage-extract \
    && rm -f OrcaSlicer.AppImage \
    && ln -sf /opt/orcaslicer/squashfs-root/AppRun /usr/local/bin/orca-slicer

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.mjs ./

ENV PORT=8090
ENV ORCA_BIN=/usr/local/bin/orca-slicer
EXPOSE 8090

CMD ["node", "server.mjs"]
