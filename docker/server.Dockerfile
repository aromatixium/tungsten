# Multi-stage build for watchparty-server
FROM rust:alpine AS builder

RUN apk add --no-cache musl-dev
WORKDIR /app

COPY Cargo.toml ./
COPY src ./src

RUN cargo build --release

FROM alpine:latest

RUN apk add --no-cache ca-certificates curl && \
    addgroup -g 1000 watchparty && \
    adduser -D -u 1000 -G watchparty watchparty

COPY --from=builder /app/target/release/watchparty-server /usr/local/bin/watchparty-server
RUN chmod 755 /usr/local/bin/watchparty-server

USER watchparty

EXPOSE 3000 3001

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD curl -sf http://localhost:3000/health || exit 1

CMD ["watchparty-server"]
