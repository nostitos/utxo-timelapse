# The automatic 3D landscape update on the Umbrel node (docs/landscape-auto-update.md): buv, the
# update driver and boto3 for R2. Build from the repository root, with its submodules:
#   sudo docker build -f docker/landscape-auto/Dockerfile -t utxo-landscape-auto:<commit> .
FROM ubuntu:22.04 AS build

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    cmake \
    git \
    libopencv-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY CMakeLists.txt .clang-tidy ./
COPY src/ src/
# Older doctest releases use SIGSTKSZ in a constant expression, which newer glibc rejects.
RUN sed -i 's/SIGSTKSZ/8192/g' src/third_party/doctest/doctest/doctest.h
RUN cmake -S . -B build \
      -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_CXX_FLAGS="-Wno-error=sign-compare -Wno-error=stringop-overflow -Wno-error=unused-parameter" \
    && cmake --build build --parallel "$(nproc)" \
    && ./build/buv -ns '-tc=checkpoint_v3,landscape_state'

FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    AWS_REQUEST_CHECKSUM_CALCULATION=when_required \
    AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libopencv-dev \
    libtbb12 \
    python3 \
    python3-pip \
    && pip3 install --no-cache-dir boto3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/build/buv /usr/local/bin/buv
COPY scripts/ /app/scripts/
COPY configs/buv_explorer.json /app/configs/buv_explorer.json
WORKDIR /work
ENTRYPOINT ["python3", "/app/scripts/landscape_node_update.py"]
CMD ["serve"]
