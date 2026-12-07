#!/usr/bin/env bash
# Makes the compose stack answer on the same localhost ports as on a developer machine, so the suites and their guards
# (localhost-only registry-ttl and load runs, the 127.0.0.1:3002 workbench check) work unchanged inside this container.
set -euo pipefail

forward() { # $1 = local port, $2 = target host:port
  socat "TCP-LISTEN:$1,bind=127.0.0.1,fork,reuseaddr" "TCP:$2" &
}

forward 8080 continuum-api-server:8080
forward 8083 continuum-credentials-server:8080
forward 8082 continuum-cluster-manager:8080
forward 3002 nginx:80
forward 31884 mosquitto:1884
forward 39000 minio:9000

exec "$@"
