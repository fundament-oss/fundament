FROM golang:1.27.4-alpine
RUN go install github.com/air-verse/air@v1.65.0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY dcim-api/ ./dcim-api/
COPY common/ ./common/
# The metal reader queries the store through organization-api's Prometheus client.
COPY organization-api/pkg/prometheus/ ./organization-api/pkg/prometheus/
# Bake $GOCACHE at build time so air's first in-container build is a cache hit
# (compile happens here, throttled by skaffold concurrency — not as a runtime storm).
RUN go build -o /dev/null ./dcim-api/cmd/dcim-api
CMD ["air", "-c", "dcim-api/hotreload/.air.toml"]
