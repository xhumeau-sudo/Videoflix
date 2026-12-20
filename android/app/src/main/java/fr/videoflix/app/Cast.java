package fr.videoflix.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.widget.ArrayAdapter;

import androidx.mediarouter.media.MediaRouteSelector;
import androidx.mediarouter.media.MediaRouter;

import com.google.android.gms.cast.CastMediaControlIntent;
import com.google.android.gms.cast.MediaInfo;
import com.google.android.gms.cast.MediaLoadRequestData;
import com.google.android.gms.cast.MediaMetadata;
import com.google.android.gms.cast.MediaSeekOptions;
import com.google.android.gms.cast.MediaStatus;
import com.google.android.gms.cast.framework.CastContext;
import com.google.android.gms.cast.framework.CastSession;
import com.google.android.gms.cast.framework.SessionManager;
import com.google.android.gms.cast.framework.SessionManagerListener;
import com.google.android.gms.cast.framework.media.RemoteMediaClient;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Cast vers la TV (Chromecast intégré, ex. TV Sony sous Android TV) avec le récepteur par défaut de Google.
 * La page choisit quoi lire (adresse préparée par le serveur Vidéoflix : son AAC, directs en HLS) ; ici on
 * trouve la TV, on lui envoie l'adresse et on renvoie à la page l'état de la lecture sur la TV.
 */
class Cast {
    interface Page {
        void envoyer(JSONObject message);
        /** Adresse du serveur pour la TV : le NAS lui-même, ou le relais du téléphone si la TV ne le joint pas. */
        String baseServeur(java.net.InetAddress tv);
        /** Plus de TV connectée : le relais peut s'arrêter. */
        void finCast();
    }

    private final Activity act;
    private final Page page;
    private CastContext contexte;
    private MediaRouter routeur;
    private MediaRouteSelector selecteur;
    private CastSession session;
    private AlertDialog choix;
    /** Dernier état de la connexion, lisible par la page sans passer par le fil principal. */
    volatile String etatTexte = "{\"connecte\":false}";

    Cast(Activity act, Page page) {
        this.act = act;
        this.page = page;
        try {
            contexte = CastContext.getSharedInstance(act);
            routeur = MediaRouter.getInstance(act);
            selecteur = new MediaRouteSelector.Builder()
                    .addControlCategory(CastMediaControlIntent.categoryForCast(CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID))
                    .build();
            contexte.getSessionManager().addSessionManagerListener(ecoute, CastSession.class);
            session = contexte.getSessionManager().getCurrentCastSession();
            if (session != null) suivre(session);
            etatTexte = etat().toString();
            // Recherche discrète des TV en arrière-plan : la liste est prête quand on appuie sur « TV ».
            routeur.addCallback(selecteur, rappelRoutes, 0);
        } catch (Throwable e) {
            contexte = null;   // Services Google Play absents : pas de cast
        }
    }

    boolean dispo() { return contexte != null; }

    JSONObject etat() {
        JSONObject o = new JSONObject();
        try {
            boolean c = session != null && session.isConnected();
            o.put("connecte", c);
            if (c && session.getCastDevice() != null) o.put("nom", session.getCastDevice().getFriendlyName());
        } catch (Exception ignore) { }
        return o;
    }

    void liberer() {
        if (contexte == null) return;
        routeur.removeCallback(rappelRoutes);
        contexte.getSessionManager().removeSessionManagerListener(ecoute, CastSession.class);
        if (choix != null) choix.dismiss();
    }

    // ------------------------------------------------------------------------------------------
    // Choix de la TV
    // ------------------------------------------------------------------------------------------
    private final List<MediaRouter.RouteInfo> trouvees = new ArrayList<>();
    private ArrayAdapter<String> liste;

    private final MediaRouter.Callback rappelRoutes = new MediaRouter.Callback() {
        @Override public void onRouteAdded(MediaRouter r, MediaRouter.RouteInfo route) { majListe(); }
        @Override public void onRouteRemoved(MediaRouter r, MediaRouter.RouteInfo route) { majListe(); }
        @Override public void onRouteChanged(MediaRouter r, MediaRouter.RouteInfo route) { majListe(); }
    };

    private void majListe() {
        if (liste == null) return;
        trouvees.clear();
        liste.clear();
        for (MediaRouter.RouteInfo r : routeur.getRoutes()) {
            if (r.isDefault() || !r.isEnabled() || !r.matchesSelector(selecteur)) continue;
            trouvees.add(r);
            liste.add(r.getName());
        }
        if (trouvees.isEmpty()) liste.add("Recherche des TV sur le Wi-Fi…");
        liste.notifyDataSetChanged();
    }

    void choisir() {
        if (contexte == null) return;
        if (session != null && session.isConnected()) {
            String nom = session.getCastDevice() != null ? session.getCastDevice().getFriendlyName() : "la TV";
            choix = new AlertDialog.Builder(act, android.R.style.Theme_Material_Dialog_Alert)
                    .setTitle("Connecté à « " + nom + " »")
                    .setPositiveButton("Arrêter le cast", (d, w) -> finir())
                    .setNegativeButton("Fermer", null)
                    .show();
            return;
        }
        liste = new ArrayAdapter<>(act, android.R.layout.simple_list_item_1, new ArrayList<>());
        routeur.addCallback(selecteur, rappelRoutes, MediaRouter.CALLBACK_FLAG_PERFORM_ACTIVE_SCAN | MediaRouter.CALLBACK_FLAG_REQUEST_DISCOVERY);
        majListe();
        choix = new AlertDialog.Builder(act, android.R.style.Theme_Material_Dialog_Alert)
                .setTitle("Caster sur la TV")
                .setAdapter(liste, (d, i) -> {
                    if (i < trouvees.size()) routeur.selectRoute(trouvees.get(i));
                })
                .setNegativeButton("Annuler", null)
                .setOnDismissListener(d -> {
                    liste = null;
                    routeur.addCallback(selecteur, rappelRoutes, 0);   // fin de la recherche active
                })
                .show();
    }

    void finir() {
        if (contexte != null) contexte.getSessionManager().endCurrentSession(true);
    }

    // ------------------------------------------------------------------------------------------
    // Lecture sur la TV
    // ------------------------------------------------------------------------------------------
    void charger(String json) {
        RemoteMediaClient rmc = session != null && session.isConnected() ? session.getRemoteMediaClient() : null;
        if (rmc == null) { erreur("La TV n'est plus connectée. Appuyez sur « TV » pour la retrouver."); return; }
        try {
            JSONObject o = new JSONObject(json);
            String chemin = o.getString("path");
            java.net.InetAddress tv = session.getCastDevice() != null ? session.getCastDevice().getInetAddress() : null;
            String url = chemin.startsWith("http") ? chemin : page.baseServeur(tv) + chemin;
            boolean direct = o.optBoolean("live");
            MediaMetadata md = new MediaMetadata(direct ? MediaMetadata.MEDIA_TYPE_GENERIC : MediaMetadata.MEDIA_TYPE_MOVIE);
            md.putString(MediaMetadata.KEY_TITLE, o.optString("title", "Vidéoflix"));
            md.putString(MediaMetadata.KEY_SUBTITLE, "Vidéoflix");
            MediaInfo.Builder mi = new MediaInfo.Builder(url)
                    .setStreamType(direct ? MediaInfo.STREAM_TYPE_LIVE : MediaInfo.STREAM_TYPE_BUFFERED)
                    .setContentType(o.optString("contentType", "video/mp4"))
                    .setMetadata(md);
            long dur = o.optLong("durationSec", 0);
            if (!direct && dur > 0) mi.setStreamDuration(dur * 1000);
            MediaLoadRequestData req = new MediaLoadRequestData.Builder()
                    .setMediaInfo(mi.build())
                    .setAutoplay(true)
                    .setCurrentTime(o.optLong("startSec", 0) * 1000)
                    .build();
            rmc.load(req).setResultCallback(r -> {
                if (!r.getStatus().isSuccess()) erreur("La TV n'a pas pu lire ce flux (code " + r.getStatus().getStatusCode() + "). Essayez une autre version.");
            });
        } catch (Exception e) {
            erreur("Envoi à la TV impossible : " + e.getMessage());
        }
    }

    void commande(String cmd) {
        RemoteMediaClient rmc = session != null && session.isConnected() ? session.getRemoteMediaClient() : null;
        if ("fin".equals(cmd)) { finir(); return; }
        if (rmc == null) return;
        if ("pause".equals(cmd)) rmc.pause();
        else if ("lecture".equals(cmd)) rmc.play();
        else if ("stop-media".equals(cmd)) rmc.stop();
        else if (cmd.startsWith("seek:")) {
            long s = Long.parseLong(cmd.substring(5));
            rmc.seek(new MediaSeekOptions.Builder().setPosition(s * 1000).build());
        }
    }

    private void erreur(String msg) {
        JSONObject o = new JSONObject();
        try { o.put("type", "media"); o.put("erreur", msg); } catch (Exception ignore) { }
        page.envoyer(o);
    }

    // ------------------------------------------------------------------------------------------
    // Suivi de la session et de la lecture
    // ------------------------------------------------------------------------------------------
    private final RemoteMediaClient.Callback rappelMedia = new RemoteMediaClient.Callback() {
        @Override public void onStatusUpdated() { envoyerEtat(); }
    };
    private final RemoteMediaClient.ProgressListener progression = (pos, dur) -> envoyerEtat();

    private void suivre(CastSession s) {
        session = s;
        RemoteMediaClient rmc = s.getRemoteMediaClient();
        if (rmc != null) {
            rmc.registerCallback(rappelMedia);
            rmc.addProgressListener(progression, 1000);
        }
    }

    private void lacher(CastSession s) {
        RemoteMediaClient rmc = s != null ? s.getRemoteMediaClient() : null;
        if (rmc != null) {
            rmc.unregisterCallback(rappelMedia);
            rmc.removeProgressListener(progression);
        }
        if (session == s) session = null;
    }

    private void envoyerSession() {
        JSONObject o = etat();
        etatTexte = o.toString();
        try { o.put("type", "session"); } catch (Exception ignore) { }
        page.envoyer(o);
    }

    private void envoyerEtat() {
        RemoteMediaClient rmc = session != null ? session.getRemoteMediaClient() : null;
        MediaStatus st = rmc != null ? rmc.getMediaStatus() : null;
        if (st == null) return;
        JSONObject o = new JSONObject();
        try {
            o.put("type", "media");
            String e;
            switch (st.getPlayerState()) {
                case MediaStatus.PLAYER_STATE_PLAYING: e = "PLAYING"; break;
                case MediaStatus.PLAYER_STATE_PAUSED: e = "PAUSED"; break;
                case MediaStatus.PLAYER_STATE_BUFFERING: e = "BUFFERING"; break;
                case MediaStatus.PLAYER_STATE_LOADING: e = "LOADING"; break;
                default: e = "IDLE";
            }
            o.put("etat", e);
            o.put("pos", rmc.getApproximateStreamPosition() / 1000.0);
            if (st.getPlayerState() == MediaStatus.PLAYER_STATE_IDLE && st.getIdleReason() == MediaStatus.IDLE_REASON_ERROR) {
                o.put("erreur", "La TV n'arrive pas à lire ce flux. Essayez une autre version depuis la fiche.");
            }
        } catch (Exception ignore) { }
        page.envoyer(o);
    }

    private final SessionManagerListener<CastSession> ecoute = new SessionManagerListener<CastSession>() {
        @Override public void onSessionStarted(CastSession s, String id) { suivre(s); envoyerSession(); }
        @Override public void onSessionResumed(CastSession s, boolean b) { suivre(s); envoyerSession(); }
        @Override public void onSessionEnded(CastSession s, int err) { lacher(s); page.finCast(); envoyerSession(); }
        @Override public void onSessionStartFailed(CastSession s, int err) {
            lacher(s);
            erreur("Connexion à la TV impossible (code " + err + "). La TV et le téléphone sont-ils sur le même Wi-Fi ?");
            envoyerSession();
        }
        @Override public void onSessionResumeFailed(CastSession s, int err) { lacher(s); envoyerSession(); }
        @Override public void onSessionSuspended(CastSession s, int raison) { }
        @Override public void onSessionStarting(CastSession s) { }
        @Override public void onSessionEnding(CastSession s) { }
        @Override public void onSessionResuming(CastSession s, String id) { }
    };
}
