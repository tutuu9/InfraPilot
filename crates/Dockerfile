# syntax=docker/dockerfile:1
# Builds two images: --target agent and --target docker-guard. The context is the repository root.
FROM rust:1.97-alpine AS build
ARG JOBS=4
RUN apk add --no-cache build-base
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY packages/contracts/fixtures packages/contracts/fixtures
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/src/target \
    cargo build --release --locked --jobs "$JOBS" --bin infrapilot-agent --bin infrapilot-docker-guard \
    && mkdir -p /out/state /out/run \
    && cp target/release/infrapilot-agent target/release/infrapilot-docker-guard /out/

FROM gcr.io/distroless/static-debian12:nonroot AS docker-guard
COPY --from=build /out/infrapilot-docker-guard /usr/local/bin/
# The guard owns the socket directory; only the agent's group (65532) may enter it.
COPY --from=build --chown=65533:65532 --chmod=750 /out/run /run/infrapilot
USER 65533:65533
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s CMD ["/usr/local/bin/infrapilot-docker-guard", "--healthcheck"]
ENTRYPOINT ["/usr/local/bin/infrapilot-docker-guard"]

FROM gcr.io/distroless/static-debian12:nonroot AS agent
COPY --from=build /out/infrapilot-agent /usr/local/bin/
COPY --from=build --chown=65532:65532 --chmod=700 /out/state /var/lib/infrapilot
USER 65532:65532
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["/usr/local/bin/infrapilot-agent", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/infrapilot-agent"]
CMD ["run"]
