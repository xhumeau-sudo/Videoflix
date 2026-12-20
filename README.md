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
Chaque jour, une sauvegarde (réglages, sources, favoris, flux choisis, positions de lecture) est écrite dans
`sauvegardes/` (14 jours gardés) ; on la restaure depuis **Paramètres → Sauvegarde**.

### Mise à jour automatique (sans PC)

À chaque modification de `main`, GitHub Actions (workflow « Image Docker ») teste et publie l'image
`ghcr.io/xhumeau-sudo/videoflix:latest`. Sur le NAS, `update.sh` (tâche DSM « videoflix-update », en root) :

- avec une clé GitHub (classic, droit `read:packages` seul) saisie dans **Paramètres → Mise à jour automatique**
  (rangée dans `maj/ghcr-token`) : récupère l'image et relance Vidéoflix si elle a changé ;
- sans clé : reconstruit l'image à partir des fichiers du dossier, comme avant.

Planifiée toutes les 15 minutes, la tâche ne fait rien tant qu'il n'y a pas de nouvelle version (journal : `maj/maj.log`,
détail de la dernière relance : `update.log`).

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
- **Reprise de lecture** pour toutes les sources : position enregistrée toutes les 15 s, bandeau « Continuer à regarder »
  en tête de Films et Séries, épisode suivant lancé tout seul 10 s après la fin d'un épisode (annulable).
  Les titres Jellyfin gardent en plus leur reprise synchronisée avec Jellyfin.

Pluto TV, Plex, Tubi et Samsung TV Plus ne sont pas pris en charge : aucun flux officiel n'est lisible hors
de leurs applis.

## Appli Android

Le dossier `android/` contient une petite appli Android (Java, sans dépendance) qui affiche l'interface du serveur Vidéoflix :

- **Mode automatique** : serveur de la maison (`http://192.168.1.49:8100`) s'il répond, sinon accès à distance par Tailscale (`http://messienas.taile42fb1.ts.net:8100`). Le bouton « Serveur » de l'en-tête permet de changer de mode ou d'adresse.
- Plein écran en paysage, écran qui reste allumé pendant la lecture, petite fenêtre (PiP) quand on quitte l'appli pendant une vidéo, bouton retour qui ferme le lecteur puis revient à la page précédente.
- L'interface s'adapte au téléphone grâce à `web/mobile.css` (aussi dans un navigateur mobile).
- **Cast vers la TV** (Chromecast intégré) depuis le lecteur ; si la TV n'est pas sur le réseau du NAS, le téléphone relaie la vidéo.
- **Android TV** (ex. TV Sony) : la même appli s'installe sur la TV et apparaît sur son accueil. Tout se pilote à la
  télécommande (`web/tv.js`) : flèches pour se déplacer, OK pour ouvrir, et dans le lecteur gauche/droite = −10 s/+10 s,
  OK = pause, haut = boutons du lecteur, chaîne +/− pour zapper. Pour essayer sur un ordinateur : ajouter `?tv=1` à l'adresse.

L'APK est compilé par GitHub Actions (workflow « Appli Android ») à chaque modification de `android/` : publié dans la release
GitHub `android` (`Videoflix.apk`) depuis `main`, et en pré-version `android-test` depuis une branche de travail.
Il est signé avec la clé fixe du dépôt (`android/app/videoflix-debug.keystore`), sauf si les secrets `VFX_KEYSTORE_B64` et
`VFX_KEYSTORE_PASSWORD` sont définis. Garder toujours la même clé, sinon Android refuse d'installer la mise à jour par-dessus l'appli existante.

## Développement

```sh
npm ci
npm test      # tests (node:test)
npm start     # http://localhost:8100
```
