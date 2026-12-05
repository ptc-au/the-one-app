# GreptimeDB, standalone, as the network's telemetry runs in its own container (`GreptimeDB.Server`): GreptimeDB's own
# image, with a start that keeps its metadata in its bucket beside its data (`entrypoint.sh`), as the container's disk
# is new each time it starts.
FROM docker.io/greptime/greptimedb:v1.3.2
COPY config.toml /config.toml
COPY --chmod=755 entrypoint.sh /entrypoint.sh
EXPOSE 4000
ENTRYPOINT ["/entrypoint.sh"]
