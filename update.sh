#!/bin/sh
# Mise à jour sur le NAS (tâche DSM « videoflix-update », en root) : reconstruit et relance Vidéoflix,
# puis note dans update.log l'état des conteneurs, la mémoire et le journal des 2 premières minutes.
cd /volume1/docker/videoflix && {
  date
  mkdir -p logs && chmod 777 logs
  docker compose up -d --build
  sleep 120
  docker ps --format '{{.Names}} {{.Status}}'
  docker stats --no-stream --format '{{.Name}} CPU {{.CPUPerc}} MEM {{.MemUsage}}'
  docker logs --tail 80 videoflix
} > /volume1/docker/videoflix/update.log 2>&1
