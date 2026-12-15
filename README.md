# Vidéoflix

Appli personnelle pour regarder la TV en direct, des films et des séries, à partir de **sources légales** :
listes publiques, fichiers perso, bibliothèque Jellyfin du NAS et abonnement IPTV payant (portail MAG).

Vidéoflix tourne en conteneur Docker sur le NAS, à côté de Jellyfin. On l'ouvre dans un navigateur
(TV, PC, téléphone) à l'adresse `http://<ip-du-nas>:8100` ; elle peut s'installer comme une appli (PWA).

## Installation sur le NAS

```sh
git clone https://github.com/xhumeau-sudo/videoflix.git
cd videoflix
docker compose up -d --build
```

Les données (base SQLite, fichiers M3U importés, cache TMDB) sont dans le volume Docker `videoflix-data`.

Sans Docker : Node.js 22.18 ou plus récent, puis `npm ci && npm start`. Le code TypeScript est exécuté
directement par Node (aucune étape de compilation).

## Premiers pas

1. **Paramètres** : collez votre clé API TMDB (gratuite sur themoviedb.org → Paramètres → API).
2. **Sources → Ajouter une source suggérée** : Free-TV France, iptv-org (France, en français, par thème),
   Archive.org (films du domaine public), films libres Blender.
3. **Sources → Ajouter une source** : fichier M3U, adresse M3U/M3U8, Jellyfin, portail MAG.

### Jellyfin (NAS)

Adresse du serveur (ex. `http://192.168.1.10:8096`) et une clé API (Tableau de bord Jellyfin → Clés API).
Indiquez l'utilisateur Jellyfin dont la reprise de lecture et les épisodes vus doivent être synchronisés
(par défaut, le premier administrateur). Les vidéos sont lues par `/Videos/{id}/stream`, en lecture directe
si le navigateur sait les lire, sinon converties à la volée (H.264/AAC).

### Portail MAG (abonnement payant)

Adresse du portail, **une seule** adresse MAC (préfixe `00:1A:79`) et le modèle de boîtier émulé.
La MAC doit être celle que votre fournisseur a enregistrée sur votre abonnement. À la création, Vidéoflix peut
en proposer une (bouton « Proposer une MAC ») que vous transmettez au fournisseur ; il n'en génère jamais d'autre
et n'en essaie jamais plusieurs. La MAC et l'adresse du portail sont masquées dans les journaux.

## Fonctionnement

- **Fusion des doublons** : une chaîne ou un titre n'apparaît qu'une fois (même tvg-id ou même nom normalisé :
  sans accents, majuscules, mentions HD/FHD/1080p, langue ni année entre crochets).
- **Choix du flux** : tous les flux sont gardés. Par défaut : la version NAS, puis la meilleure qualité
  (4K, FHD, HD, SD) parmi les flux qui répondent. Un autre flux peut être choisi depuis la fiche.
- **Test des flux** : à la main (écran Sources) ou automatiquement (Paramètres). Les flux morts sont écartés.
  Les flux du NAS et du portail MAG ne sont pas sondés un par un (le portail n'aime pas les rafales de liens).
- **Onglets** : group-title et nom d'abord (Films/Cinéma/Movies → Films ; Séries/S01E02 → Séries),
  puis l'adresse (.m3u8/.ts → TV en direct ; .mp4/.mkv → Films ou Séries). Les listes de chaînes suggérées
  vont toujours dans TV en direct.
- **Fiches TMDB** en français, mises en cache, corrigeables à la main (« Corriger la fiche »).
- **Catégories** à partir des genres TMDB (ou Jellyfin) ; « Films anciens » = avant 1970 et Archive.org.

Pluto TV, Plex, Tubi et Samsung TV Plus ne sont pas pris en charge : aucun flux officiel n'est lisible hors
de leurs applis.

## Développement

```sh
npm ci
npm test      # tests (node:test)
npm start     # http://localhost:8100
```
