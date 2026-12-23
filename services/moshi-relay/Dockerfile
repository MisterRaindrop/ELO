# Pin the Go and Alpine base images by SHA-256 digest in CI and production builds.
FROM golang:1.26-alpine@sha256:7092ef53ed1c692a612acc4547cd4f7779deff8936f5e12bd0da12e61fc06b95 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /moshi-relay .

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN addgroup -S relay && adduser -S -G relay relay \
    && mkdir -p /var/lib/moshi-relay /etc/moshi-relay \
    && chown relay:relay /var/lib/moshi-relay
COPY --from=build /moshi-relay /usr/local/bin/moshi-relay
USER relay
VOLUME ["/var/lib/moshi-relay"]
EXPOSE 8443
ENTRYPOINT ["/usr/local/bin/moshi-relay"]
CMD ["-config", "/etc/moshi-relay/moshi-relay.yaml"]
