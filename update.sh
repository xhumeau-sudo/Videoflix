#!/bin/sh
# Mise à jour sur le NAS (tâche DSM « videoflix-update », en root). Peut être planifiée toutes les 15 minutes :
# elle ne fait rien tant qu'il n'y a pas de nouvelle version.
#
# - Clé GitHub présente (maj/ghcr-token, saisie dans Paramètres de Vidéoflix) : récupère l'image préparée par GitHub
#   (ghcr.io/xhumeau-sudo/videoflix) et relance Vidéoflix si elle a changé. Plus besoin du PC.
# - Sinon : reconstruit l'image à partir des fichiers copiés dans ce dossier (comme avant) et relance si elle a changé.
#
# Après une relance, update.log garde l'état des conteneurs, la mémoire et le journal des 2 premières minutes.
cd /volume1/docker/videoflix || exit 1
mkdir -p logs sauvegardes maj && chmod 777 logs sauvegardes maj
IMAGE=ghcr.io/xhumeau-sudo/videoflix:latest
JOURNAL=maj/maj.log
note() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$JOURNAL"; }
# Journal des vérifications limité aux 200 dernières lignes.
[ -f "$JOURNAL" ] && tail -n 200 "$JOURNAL" > "$JOURNAL.tmp" && mv "$JOURNAL.tmp" "$JOURNAL"

if [ -s maj/ghcr-token ]; then
  if ! docker login ghcr.io -u xhumeau-sudo --password-stdin < maj/ghcr-token > /dev/null 2>&1; then
    note "clé GitHub refusée (à refaire dans Paramètres de Vidéoflix)"; exit 1
  fi
  if ! docker pull -q "$IMAGE" > /dev/null 2>&1; then note "image introuvable sur GitHub"; exit 1; fi
  ARGS="up -d --no-build"
else
  if ! docker compose build -q > /dev/null 2>&1; then note "construction de l'image impossible"; exit 1; fi
  ARGS="up -d"
fi

NOUVELLE=$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null)
ACTUELLE=$(docker inspect -f '{{.Image}}' videoflix 2>/dev/null)
if [ -n "$NOUVELLE" ] && [ "$NOUVELLE" = "$ACTUELLE" ]; then exit 0; fi   # déjà à jour : rien à faire
note "nouvelle version : relance de Vidéoflix"

{
  date
  docker compose $ARGS
  sleep 120
  docker ps --format '{{.Names}} {{.Status}}'
  docker stats --no-stream --format '{{.Name}} CPU {{.CPUPerc}} MEM {{.MemUsage}}'
  docker logs --tail 80 videoflix
} > /volume1/docker/videoflix/update.log 2>&1
docker image prune -f > /dev/null 2>&1
