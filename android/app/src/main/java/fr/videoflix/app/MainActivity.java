package fr.videoflix.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PictureInPictureParams;
import android.app.UiModeManager;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.util.Rational;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.TextView;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Appli Android de Vidéoflix : affiche l'interface du serveur Vidéoflix du NAS.
 * Mode « automatique » : le serveur de la maison (Wi-Fi) s'il répond, sinon l'accès à distance (Tailscale).
 */
public class MainActivity extends Activity {

    static final String MAISON_DEFAUT = "http://192.168.1.49:8100";
    static final String DISTANT_DEFAUT = "http://messienas.taile42fb1.ts.net:8100";
    static final int CHOIX_FICHIER = 42;

    private SharedPreferences prefs;
    private FrameLayout racine;
    private WebView web;
    private TextView attente;
    private View pleinEcran;
    private WebChromeClient.CustomViewCallback pleinEcranFin;
    private WebChromeClient chrome;
    private ValueCallback<Uri[]> choixFichier;
    private AlertDialog dialogue;
    private String serveur;          // adresse actuellement affichée
    private String lieu = "";        // « maison », « à distance » ou « perso »
    private volatile boolean enLecture;
    private int recherche;
    private Cast cast;               // cast vers la TV (Chromecast intégré)
    private final Relais relais = new Relais(() -> serveur != null ? serveur : maison());
    private android.os.PowerManager.WakeLock verrouRelais;
    private android.net.wifi.WifiManager.WifiLock wifiRelais;           // numéro de la dernière détection (les anciennes sont ignorées)

    // ------------------------------------------------------------------------------------------
    // Cycle de vie
    // ------------------------------------------------------------------------------------------
    @Override
    protected void onCreate(Bundle etat) {
        super.onCreate(etat);
        prefs = getSharedPreferences("videoflix", MODE_PRIVATE);

        racine = new FrameLayout(this);
        racine.setBackgroundColor(Color.parseColor("#0e0f13"));
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0e0f13"));
        racine.addView(web, new FrameLayout.LayoutParams(-1, -1));

        attente = new TextView(this);
        attente.setTextColor(Color.parseColor("#9aa1b2"));
        attente.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        attente.setGravity(Gravity.CENTER);
        attente.setText("Connexion à Vidéoflix…");
        racine.addView(attente, new FrameLayout.LayoutParams(-1, -1));
        setContentView(racine);
        bordABord();

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        // Sur une TV (Android TV, ex. Sony Bravia) la page se pilote à la télécommande (déplacement aux flèches, focus visible).
        s.setUserAgentString(s.getUserAgentString() + " VideoflixAndroid/" + versionAppli() + (estTv() ? " VideoflixTV" : ""));
        cast = new Cast(this, new Cast.Page() {
            @Override public void envoyer(org.json.JSONObject m) {
                runOnUiThread(() -> web.evaluateJavascript("window.vfxCast&&window.vfxCast(" + m + ")", null));
            }
            // TV sur le même réseau que le NAS : elle lit directement sur le NAS. Sinon (autre Wi-Fi, NAS joint
            // par Tailscale), le téléphone relaie les flux pour elle.
            @Override public String baseServeur(java.net.InetAddress tv) {
                if (memeReseauQueNas(tv)) { arreterRelais(); return maison(); }
                // Ouverture du port du relais hors du fil principal (Android y interdit le réseau).
                final String[] r = new String[1];
                Thread t = new Thread(() -> { try { r[0] = relais.demarrer(tv); } catch (Exception ignore) { } });
                t.start();
                try { t.join(3000); } catch (InterruptedException ignore) { }
                if (r[0] != null) { garderRelais(true); return r[0]; }
                return maison();
            }
            @Override public void finCast() { arreterRelais(); }
        });
        web.addJavascriptInterface(new Pont(), "VideoflixAndroid");
        web.setWebViewClient(new Client());
        chrome = new Chrome();
        web.setWebChromeClient(chrome);

        if (etat != null && web.restoreState(etat) != null && etat.getString("serveur") != null) {
            serveur = etat.getString("serveur");
            lieu = etat.getString("lieu", "");
            attente.setVisibility(View.GONE);
        } else {
            trouverServeur(null);
        }
    }

    /** L'appli tourne sur une TV (accueil Android TV) et non sur un téléphone. */
    private boolean estTv() {
        UiModeManager ui = (UiModeManager) getSystemService(UI_MODE_SERVICE);
        return ui != null && ui.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION;
    }

    @Override
    protected void onSaveInstanceState(Bundle etat) {
        super.onSaveInstanceState(etat);
        web.saveState(etat);
        etat.putString("serveur", serveur);
        etat.putString("lieu", lieu);
    }

    @Override
    protected void onStart() {
        super.onStart();
        web.onResume();
        // Retour dans l'appli en mode automatique : si on a changé de réseau, on rebascule.
        if (serveur != null && "auto".equals(mode()) && !enLecture) {
            final String actuel = serveur;
            final int n = ++recherche;
            new Thread(() -> {
                if (joignable(actuel, 2000)) return;
                runOnUiThread(() -> { if (n == recherche) trouverServeur(routeActuelle()); });
            }).start();
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (Build.VERSION.SDK_INT < 26 || !isInPictureInPictureMode()) web.onPause();
    }

    @Override
    protected void onDestroy() {
        if (dialogue != null) dialogue.dismiss();
        if (cast != null) cast.liberer();
        arreterRelais();
        web.destroy();
        super.onDestroy();
    }

    /** Une vidéo en cours et on quitte l'appli : elle continue en petite fenêtre. */
    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (enLecture && Build.VERSION.SDK_INT >= 26) {
            try {
                enterPictureInPictureMode(new PictureInPictureParams.Builder()
                        .setAspectRatio(new Rational(16, 9)).build());
            } catch (IllegalStateException ignore) { /* PiP désactivé par l'utilisateur */ }
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean pip, Configuration conf) {
        super.onPictureInPictureModeChanged(pip, conf);
        web.evaluateJavascript("document.documentElement.classList.toggle('vfx-pip'," + pip + ")", null);
    }

    @Override
    public void onBackPressed() {
        if (pleinEcran != null) { chrome.onHideCustomView(); return; }
        String js = "(function(){var p=document.getElementById('player');"
                + "if(p&&!p.hidden){var c=document.getElementById('player-close');if(c){c.click();return 'ok';}}"
                + "var d=document.querySelector('dialog[open]');if(d){d.close();return 'ok';}return '';})()";
        web.evaluateJavascript(js, v -> {
            if (v != null && v.contains("ok")) return;
            if (web.canGoBack()) web.goBack(); else moveTaskToBack(true);
        });
    }

    @Override
    protected void onActivityResult(int code, int resultat, Intent donnees) {
        if (code == CHOIX_FICHIER && choixFichier != null) {
            choixFichier.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultat, donnees));
            choixFichier = null;
            return;
        }
        super.onActivityResult(code, resultat, donnees);
    }

    // ------------------------------------------------------------------------------------------
    // Choix du serveur
    // ------------------------------------------------------------------------------------------
    private String mode() { return prefs.getString("mode", "auto"); }
    private String maison() { return propre(prefs.getString("maison", MAISON_DEFAUT)); }
    private String distant() { return propre(prefs.getString("distant", DISTANT_DEFAUT)); }

    private static String propre(String url) {
        String u = url == null ? "" : url.trim();
        if (u.isEmpty()) return u;
        if (!u.startsWith("http://") && !u.startsWith("https://")) u = "http://" + u;
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        return u;
    }

    /** Cherche le serveur selon le mode choisi, puis l'affiche en gardant la page (route) demandée. */
    private void trouverServeur(String route) {
        final int n = ++recherche;
        final String m = mode();
        final String maison = maison(), distant = distant();
        if (serveur == null) attente.setVisibility(View.VISIBLE);
        attente.setText("Connexion à Vidéoflix…");
        new Thread(() -> {
            String trouve = null, ou = "";
            if (m.equals("maison")) { if (joignable(maison, 4000)) { trouve = maison; ou = "maison"; } }
            else if (m.equals("distant")) { if (joignable(distant, 8000)) { trouve = distant; ou = "à distance"; } }
            else {
                if (joignable(maison, 1500)) { trouve = maison; ou = "maison"; }
                else if (joignable(distant, 8000)) { trouve = distant; ou = "à distance"; }
            }
            final String t = trouve, o = ou;
            runOnUiThread(() -> {
                if (n != recherche || isFinishing()) return;
                if (t == null) { afficherErreur(); return; }
                lieu = o;
                charger(t, route);
            });
        }).start();
    }

    private static boolean joignable(String base, int delai) {
        if (base == null || base.isEmpty()) return false;
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + "/manifest.webmanifest").openConnection();
            c.setConnectTimeout(delai);
            c.setReadTimeout(delai);
            c.setUseCaches(false);
            return c.getResponseCode() == 200;
        } catch (Exception e) {
            return false;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private void charger(String base, String route) {
        if (dialogue != null) { dialogue.dismiss(); dialogue = null; }
        serveur = base;
        web.loadUrl(base + "/" + (route == null ? "" : route));
    }

    /** « #/movies/… » de la page affichée, pour y revenir après un changement de serveur. */
    private String routeActuelle() {
        String u = web.getUrl();
        if (u == null) return null;
        int i = u.indexOf('#');
        return i < 0 ? null : u.substring(i);
    }

    private void afficherErreur() {
        attente.setText("Vidéoflix ne répond pas.");
        attente.setVisibility(serveur == null ? View.VISIBLE : View.GONE);
        if (dialogue != null && dialogue.isShowing()) return;
        String m = mode();
        String detail = m.equals("maison") ? "Le serveur de la maison (" + maison() + ") ne répond pas. Es-tu sur le Wi-Fi de la maison ?"
                : m.equals("distant") ? "Le serveur à distance (" + distant() + ") ne répond pas. Tailscale est-il allumé sur le téléphone ?"
                : "Ni le serveur de la maison (" + maison() + ") ni l'accès à distance (" + distant()
                  + ") ne répondent.\n\nHors de la maison, allume Tailscale sur le téléphone.";
        dialogue = new AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                .setTitle("Impossible de joindre Vidéoflix")
                .setMessage(detail)
                .setCancelable(false)
                .setPositiveButton("Réessayer", (d, w) -> { dialogue = null; trouverServeur(routeActuelle()); })
                .setNeutralButton("Adresse du serveur", (d, w) -> { dialogue = null; ouvrirReglages(); })
                .show();
    }

    private void ouvrirReglages() {
        if (dialogue != null) { dialogue.dismiss(); dialogue = null; }
        int pad = dp(20);
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setPadding(pad, dp(8), pad, 0);

        TextView info = new TextView(this);
        info.setText(serveur == null ? "Pas encore connecté." : "Connecté " + (lieu.isEmpty() ? "" : "(" + lieu + ") ") + "à " + serveur);
        info.setPadding(0, 0, 0, dp(10));
        l.addView(info);

        RadioGroup g = new RadioGroup(this);
        RadioButton auto = radio("Automatique : maison, sinon à distance", 1);
        RadioButton maison = radio("Toujours la maison (Wi-Fi)", 2);
        RadioButton distant = radio("Toujours à distance (Tailscale)", 3);
        g.addView(auto); g.addView(maison); g.addView(distant);
        String m = mode();
        g.check(m.equals("maison") ? 2 : m.equals("distant") ? 3 : 1);
        l.addView(g);

        EditText champMaison = champ(l, "Adresse à la maison", maison());
        EditText champDistant = champ(l, "Adresse à distance (Tailscale)", distant());

        dialogue = new AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                .setTitle("Serveur Vidéoflix")
                .setView(l)
                .setPositiveButton("Enregistrer", (d, w) -> {
                    int c = g.getCheckedRadioButtonId();
                    String vm = propre(champMaison.getText().toString());
                    String vd = propre(champDistant.getText().toString());
                    prefs.edit()
                            .putString("mode", c == 2 ? "maison" : c == 3 ? "distant" : "auto")
                            .putString("maison", vm.isEmpty() ? MAISON_DEFAUT : vm)
                            .putString("distant", vd.isEmpty() ? DISTANT_DEFAUT : vd)
                            .apply();
                    dialogue = null;
                    trouverServeur(routeActuelle());
                })
                .setNegativeButton("Annuler", (d, w) -> {
                    dialogue = null;
                    if (serveur == null) afficherErreur();
                })
                .setNeutralButton("Valeurs d'origine", (d, w) -> {
                    prefs.edit().clear().apply();
                    dialogue = null;
                    trouverServeur(routeActuelle());
                })
                .show();
    }

    private RadioButton radio(String texte, int id) {
        RadioButton r = new RadioButton(this);
        r.setText(texte);
        r.setId(id);
        return r;
    }

    private EditText champ(LinearLayout l, String titre, String valeur) {
        TextView t = new TextView(this);
        t.setText(titre);
        t.setPadding(0, dp(12), 0, 0);
        l.addView(t);
        EditText e = new EditText(this);
        e.setSingleLine(true);
        e.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        e.setText(valeur);
        l.addView(e);
        return e;
    }

    private static void copier(InputStream in, ByteArrayOutputStream out) throws java.io.IOException {
        try (InputStream i = in) {
            byte[] b = new byte[16384];
            for (int n; (n = i.read(b)) > 0; ) out.write(b, 0, n);
        }
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private String versionAppli() {
        try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionName; }
        catch (Exception e) { return "?"; }
    }

    // ------------------------------------------------------------------------------------------
    // Écran : bord à bord (Android 15), plein écran vidéo, écran allumé pendant la lecture
    // ------------------------------------------------------------------------------------------
    private void bordABord() {
        if (Build.VERSION.SDK_INT < 30) return; // avant Android 11 : fenêtre classique, rien à faire
        getWindow().setDecorFitsSystemWindows(false);
        racine.setOnApplyWindowInsetsListener((v, insets) -> {
            if (pleinEcran != null) { v.setPadding(0, 0, 0, 0); return insets; }
            Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime()
                    | WindowInsets.Type.displayCutout());
            v.setPadding(i.left, i.top, i.right, i.bottom);
            return WindowInsets.CONSUMED;
        });
    }

    private void barresSysteme(boolean visibles) {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c == null) return;
            if (visibles) c.show(WindowInsets.Type.systemBars());
            else {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(visibles ? 0
                    : View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        }
        racine.requestApplyInsets();
    }

    // ------------------------------------------------------------------------------------------
    // Relais de cast (TV sur un autre réseau que le NAS)
    // ------------------------------------------------------------------------------------------
    /** La TV est-elle sur le réseau du NAS (adresse « maison », même /24) ? */
    private boolean memeReseauQueNas(java.net.InetAddress tv) {
        if (!(tv instanceof java.net.Inet4Address)) return false;
        try {
            String h = Uri.parse(maison()).getHost();
            if (h == null || !h.matches("\\d+\\.\\d+\\.\\d+\\.\\d+")) return false;
            byte[] a = java.net.InetAddress.getByName(h).getAddress(), b = tv.getAddress();
            return a[0] == b[0] && a[1] == b[1] && a[2] == b[2];
        } catch (Exception e) { return false; }
    }

    /** Pendant le relais, le téléphone garde le Wi-Fi et le processeur éveillés (écran éteint compris). */
    private void garderRelais(boolean oui) {
        try {
            if (oui) {
                if (verrouRelais == null) {
                    verrouRelais = ((android.os.PowerManager) getSystemService(POWER_SERVICE))
                            .newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "videoflix:relais-cast");
                    verrouRelais.setReferenceCounted(false);
                    wifiRelais = ((android.net.wifi.WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE))
                            .createWifiLock(android.net.wifi.WifiManager.WIFI_MODE_FULL_HIGH_PERF, "videoflix:relais-cast");
                    wifiRelais.setReferenceCounted(false);
                }
                verrouRelais.acquire(4 * 60 * 60 * 1000L);
                wifiRelais.acquire();
            } else {
                if (verrouRelais != null && verrouRelais.isHeld()) verrouRelais.release();
                if (wifiRelais != null && wifiRelais.isHeld()) wifiRelais.release();
            }
        } catch (Exception ignore) { }
    }

    private void arreterRelais() {
        relais.arreter();
        garderRelais(false);
    }

    private void garderEcranAllume(boolean oui) {
        if (oui) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    // ------------------------------------------------------------------------------------------
    // Ce que la page peut demander à l'appli
    // ------------------------------------------------------------------------------------------
    private class Pont {
        @JavascriptInterface
        public void reglages() { runOnUiThread(MainActivity.this::ouvrirReglages); }

        @JavascriptInterface
        public void lecture(boolean oui) {
            enLecture = oui;
            runOnUiThread(() -> garderEcranAllume(oui));
        }

        @JavascriptInterface
        public String lieu() { return lieu; }

        // Cast vers la TV
        @JavascriptInterface
        public boolean castDispo() { return !estTv() && cast != null && cast.dispo(); }

        @JavascriptInterface
        public String castEtat() { return cast != null ? cast.etatTexte : "{}"; }

        @JavascriptInterface
        public void castChoisir() { runOnUiThread(() -> cast.choisir()); }

        @JavascriptInterface
        public void castCharger(String json) { runOnUiThread(() -> cast.charger(json)); }

        @JavascriptInterface
        public void castCommande(String cmd) { runOnUiThread(() -> cast.commande(cmd)); }
    }

    /** Ajouté à chaque page : bouton « Serveur » dans l'en-tête, suivi de la lecture, petite fenêtre. */
    private static final String INJECTION = "(function(){"
            + "if(window.__vfxAndroid)return;window.__vfxAndroid=1;"
            + "var de=document.documentElement;de.classList.add('vfx-android');"
            // Le clavier reste ouvert pendant la frappe : la page ne reprend pas le focus (anciennes versions du NAS),
            // il se ferme sur « Entrée » ou quand on touche / fait défiler les résultats.
            + "var foc=HTMLElement.prototype.focus;HTMLElement.prototype.focus=function(o){"
            + "var a=document.activeElement;if(this.id==='view'&&a&&a.id==='search-input')return;return foc.call(this,o);};"
            + "document.addEventListener('submit',function(e){if(e.target&&e.target.id==='search-form'){"
            + "var i=document.getElementById('search-input');if(i)setTimeout(function(){i.blur();},0);}},true);"
            + "var st=document.createElement('style');"
            + "st.textContent='.vfx-pip .player-bar,.vfx-pip #player-seek{display:none!important}"
            + ".vfx-pip #player video{object-fit:contain}';document.head.appendChild(st);"
            + "function bouton(){var t=document.querySelector('.tools');"
            + "if(!t||document.getElementById('vfx-serveur'))return;"
            + "var a=document.createElement('a');a.id='vfx-serveur';a.href='#';"
            + "var l=VideoflixAndroid.lieu();a.textContent=l==='à distance'?'Serveur : à distance':'Serveur : maison';"
            + "a.title='Adresse du serveur (appli Android)';"
            + "a.addEventListener('click',function(e){e.preventDefault();VideoflixAndroid.reglages();});t.appendChild(a);}"
            + "function molette(){var top=document.querySelector('.top');if(!top||document.getElementById('vfx-molette'))return;"
            + "var m=document.createElement('button');m.type='button';m.id='vfx-molette';m.setAttribute('aria-label','Réglages');"
            + "m.innerHTML='<svg width=\"20\" height=\"20\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\">"
            + "<circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z\"/></svg>';"
            + "m.addEventListener('click',function(e){e.stopPropagation();de.classList.toggle('vfx-menu');});top.appendChild(m);}"
            + "document.addEventListener('click',function(e){if(!de.classList.contains('vfx-menu'))return;"
            + "var t=document.querySelector('.tools');var dans=t&&t.contains(e.target);"
            + "if(!dans||(e.target.closest&&e.target.closest('a,button')))setTimeout(function(){de.classList.remove('vfx-menu');},0);});"
            + "function etatMag(){var t=document.querySelector('.tabs a[data-tab=\"live\"]');"
            + "if(t&&t.textContent!=='TV')t.textContent='TV';}"
            + "function sansInvite(){document.querySelectorAll('#view p.empty').forEach(function(p){"
            + "if(/^Choisis (un|une) /.test(p.textContent))p.remove();});"
            + "if(/^#\\/(live|series|movies)(\\?|$)/.test(location.hash))"
            + "document.querySelectorAll('#view > .page-head').forEach(function(h){h.remove();});}"
            + "function majEntete(){bouton();molette();etatMag();sansInvite();}"
            + "majEntete();new MutationObserver(majEntete).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['class']});"
            + "function suivi(){var v=document.querySelector('video');"
            + "VideoflixAndroid.lecture(!!(v&&!v.paused&&!v.ended));}"
            + "document.addEventListener('touchstart',function(e){var a=document.activeElement;"
            + "if(a&&/^(INPUT|TEXTAREA)$/.test(a.tagName)&&!e.target.closest('input,textarea,select,label,button,dialog'))a.blur();},{capture:true,passive:true});"
            + "var vue=document.getElementById('view'),fin;function charge(c){de.classList.toggle('vfx-charge',c);"
            + "if(!c)document.querySelectorAll('.vfx-ouvre').forEach(function(x){x.classList.remove('vfx-ouvre');});}"
            + "document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[href^=\"#/\"]');"
            + "if(!a||a.getAttribute('href')===location.hash)return;if(a.classList.contains('card'))a.classList.add('vfx-ouvre');"
            + "charge(true);clearTimeout(fin);fin=setTimeout(function(){charge(false);},20000);},true);"
            + "if(vue)new MutationObserver(function(){clearTimeout(fin);charge(false);}).observe(vue,{childList:true});"
            + "['play','playing','pause','ended','emptied'].forEach(function(n){document.addEventListener(n,suivi,true);});"
            + "})();";

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
            Uri u = req.getUrl();
            if (serveur != null && u.toString().startsWith(serveur)) return false;
            try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (ActivityNotFoundException ignore) { }
            return true;
        }

        /** style.css du serveur + mobile.css embarqué : mise en page téléphone sans attendre le NAS. */
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
            Uri u = req.getUrl();
            String base = serveur;
            if (base == null || !u.toString().startsWith(base)) return null;
            // mobile.css du NAS remplacé par celui de l'APK (le plus récent pour l'appli).
            if ("/mobile.css".equals(u.getPath())) {
                try { return new WebResourceResponse("text/css", "UTF-8", getAssets().open("mobile.css")); }
                catch (Exception e) { return null; }
            }
            if (!"/style.css".equals(u.getPath())) return null;
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(u.toString()).openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(15000);
                if (c.getResponseCode() != 200) return null;
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                copier(c.getInputStream(), out);
                out.write("\n".getBytes("UTF-8"));
                copier(getAssets().open("mobile.css"), out);
                return new WebResourceResponse("text/css", "UTF-8", new ByteArrayInputStream(out.toByteArray()));
            } catch (Exception e) {
                return null; // la WebView chargera style.css normalement
            } finally {
                if (c != null) c.disconnect();
            }
        }

        @Override
        public void onPageFinished(WebView v, String url) {
            if (serveur != null && url != null && url.startsWith(serveur)) {
                attente.setVisibility(View.GONE);
                v.evaluateJavascript(INJECTION, null);
            }
        }

        @Override
        public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
            if (!req.isForMainFrame()) return;
            v.loadUrl("about:blank");
            String route = null;
            String u = req.getUrl().toString();
            int i = u.indexOf('#');
            if (i >= 0) route = u.substring(i);
            serveur = null;
            final String r = route;
            // Le réseau a peut-être changé (Wi-Fi ↔ 4G) : on recherche avant d'afficher l'erreur.
            trouverServeur(r);
        }
    }

    private class Chrome extends WebChromeClient {
        @Override
        public void onShowCustomView(View vue, CustomViewCallback fin) {
            if (pleinEcran != null) { fin.onCustomViewHidden(); return; }
            pleinEcran = vue;
            pleinEcranFin = fin;
            vue.setBackgroundColor(Color.BLACK);
            racine.addView(vue, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            web.setVisibility(View.GONE);
            barresSysteme(false);
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        }

        @Override
        public void onHideCustomView() {
            if (pleinEcran == null) return;
            racine.removeView(pleinEcran);
            pleinEcran = null;
            web.setVisibility(View.VISIBLE);
            barresSysteme(true);
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            if (pleinEcranFin != null) pleinEcranFin.onCustomViewHidden();
            pleinEcranFin = null;
        }

        @Override
        public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> rappel, FileChooserParams params) {
            if (choixFichier != null) choixFichier.onReceiveValue(null);
            choixFichier = rappel;
            try {
                startActivityForResult(params.createIntent(), CHOIX_FICHIER);
            } catch (ActivityNotFoundException e) {
                choixFichier = null;
                return false;
            }
            return true;
        }
    }
}
