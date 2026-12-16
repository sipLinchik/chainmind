#!/usr/bin/env bash
# CPU / RAM sampler for load tests: every 5 s, host load + memory + per-container CPU% / RSS.
#   ssh root@host 'bash -s' < infra/sample-stats.sh 900 > stats.csv     (900 s)
dur=${1:-600}
end=$(( $(date +%s) + dur ))
echo "ts,load1,mem_used_mb,mem_avail_mb,container,cpu_pct,mem"
while [ "$(date +%s)" -lt "$end" ]; do
  ts=$(date -u +%H:%M:%S); l=$(cut -d' ' -f1 /proc/loadavg)
  read -r used avail < <(free -m | awk '/Mem:/ {print $3, $7}')
  docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' | grep chainmind | while IFS=, read -r n c m; do
    echo "$ts,$l,$used,$avail,$n,${c%\%},${m%% /*}"
  done
  sleep 5
done
