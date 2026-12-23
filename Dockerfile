# syntax=docker/dockerfile:1.7

FROM ubuntu:24.04 AS builder

ARG BLOOD_VERSION=0.0.19

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl git clang lld llvm-18 libclang-rt-18-dev binutils busybox-static \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL "https://github.com/anomalyco/blood/raw/v${BLOOD_VERSION}/tools/install/install.sh" -o /tmp/install-blood.sh \
    && sh /tmp/install-blood.sh --version "${BLOOD_VERSION}" \
    && rm -f /tmp/install-blood.sh

ENV PATH="/root/.blood/bin:${PATH}"

WORKDIR /app

# Cache package fetch independently of application source edits.
COPY blood/workspace.blood blood/package.lock ./blood/
COPY blood/abi/package.blood ./blood/abi/package.blood
COPY blood/pg/package.blood ./blood/pg/package.blood
COPY blood/pkg_types/package.blood ./blood/pkg_types/package.blood
COPY blood/pkg_db_stream/package.blood ./blood/pkg_db_stream/package.blood
COPY blood/pkg_evm_core/package.blood ./blood/pkg_evm_core/package.blood
COPY blood/pkg_evm_addons/package.blood ./blood/pkg_evm_addons/package.blood
COPY blood/pkg_starknet/package.blood ./blood/pkg_starknet/package.blood
COPY blood/pkg_price_monitor/package.blood ./blood/pkg_price_monitor/package.blood
COPY blood/ekubo_indexer/package.blood ./blood/ekubo_indexer/package.blood

RUN cd /app/blood && blood pkg fetch

COPY migrations ./migrations
COPY certs ./certs
COPY .env .env.evm .env.evm.* .env.starknet.* ./
COPY tests/fixtures/zero-seed-launch/freeze-853b608 ./tests/fixtures/zero-seed-launch/freeze-853b608
COPY tests/data/mevcapture-v21 ./tests/data/mevcapture-v21
COPY blood ./blood

# Profile-guided optimization (PGO) across EVM & Starknet ABI decoding,
# JSON-RPC wire parsing, BlockStream state transitions, and price-sync math.
RUN set -eux; \
    cd /app/blood; \
    blood check --all-errors; \
    blood test --release --all-reaching; \
    mkdir -p /out /tmp/pgo; \
    blood build ekubo_indexer.main -o /tmp/ekubo-pgo-gen --pgo=generate=/tmp/pgo; \
    LLVM_PROFILE_FILE=/tmp/pgo/indexer-%p.profraw /tmp/ekubo-pgo-gen --pgo-train; \
    llvm-profdata-18 merge -output=/tmp/indexer.profdata /tmp/pgo/*.profraw; \
    blood build ekubo_indexer.main -o /out/ekubo-indexer --pgo=use=/tmp/indexer.profdata; \
    strip --strip-unneeded /out/ekubo-indexer; \
    rm -rf /tmp/pgo /tmp/ekubo-pgo-gen /tmp/indexer.profdata

# Assemble minimal chiseled runtime rootfs:
# - libc.so.6 + NSS DNS resolver libraries (getaddrinfo over DigitalOcean VPC DNS)
# - static busybox /bin/sh (for App Platform `run_command:` execution)
# - CA bundle + DigitalOcean Managed Postgres CA + migrations + committed .env network configs
# - PGO-optimized stripped `ekubo-indexer` binary
RUN set -eux; \
    mkdir -p /rootfs/app /rootfs/bin /rootfs/usr/local/bin /rootfs/etc/ssl/certs /rootfs/tmp; \
    chmod 1777 /rootfs/tmp; \
    cp /bin/busybox /rootfs/bin/sh; \
    chmod 0755 /rootfs/bin/sh; \
    for dir in /lib/*-linux-gnu /usr/lib/*-linux-gnu; do \
        [ -d "$dir" ] || continue; \
        mkdir -p "/rootfs${dir}"; \
        for pat in 'ld-linux*' 'libc.so*' 'libm.so*' 'libpthread.so*' 'libdl.so*' 'librt.so*' 'libresolv.so*' 'libnss_dns.so*' 'libnss_files.so*' 'libgcc_s.so*'; do \
            for f in $dir/$pat; do \
                [ -e "$f" ] && cp -a "$f" "/rootfs${dir}/"; \
            done; \
        done; \
    done; \
    for ld in /lib64/ld-linux* /lib/ld-linux*; do \
        if [ -e "$ld" ]; then \
            mkdir -p "/rootfs$(dirname "$ld")"; \
            cp -a "$ld" "/rootfs$(dirname "$ld")/"; \
        fi; \
    done; \
    cp -L /usr/bin/curl /rootfs/usr/local/bin/curl; \
    chmod 0755 /rootfs/usr/local/bin/curl; \
    for so in $(ldd /usr/bin/curl | awk '/=> \// {print $3}'); do \
        mkdir -p "/rootfs$(dirname "$so")"; \
        cp -L "$so" "/rootfs${so}"; \
    done; \
    chroot /rootfs /usr/local/bin/curl --version >/dev/null; \
    cp /etc/ssl/certs/ca-certificates.crt /rootfs/etc/ssl/certs/ca-certificates.crt; \
    printf 'passwd: files\ngroup: files\nhosts: files dns\n' > /rootfs/etc/nsswitch.conf; \
    printf 'root:x:0:0:root:/app:/bin/sh\nnobody:x:65534:65534:nobody:/app:/bin/sh\n' > /rootfs/etc/passwd; \
    printf 'root:x:0:\nnogroup:x:65534:\n' > /rootfs/etc/group; \
    cp -a /app/migrations /rootfs/app/migrations; \
    cp -a /app/certs /rootfs/app/certs; \
    cp -a /app/.env /app/.env.evm /app/.env.evm.* /app/.env.starknet.* /rootfs/app/; \
    cp /out/ekubo-indexer /rootfs/usr/local/bin/ekubo-indexer

FROM scratch AS runtime

COPY --from=builder /rootfs /

ENV NODE_ENV=production \
    BLOOD_THREADS=4 \
    MALLOC_ARENA_MAX=2 \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    PATH="/usr/local/bin:/bin"

WORKDIR /app

CMD ["/usr/local/bin/ekubo-indexer"]
