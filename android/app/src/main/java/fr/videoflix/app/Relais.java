package fr.videoflix.app;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Relais de cast : la TV ne joint pas le NAS (autre réseau Wi-Fi, pas de Tailscale), le téléphone si.
 * Le téléphone sert donc à la TV, sur le Wi-Fi qu'ils partagent, les flux préparés par Vidéoflix
 * (directs HLS, films au son AAC) en les relayant depuis le serveur. Seules les adresses de lecture
 * sont relayées (/api/cast/hls/, /api/remux/, /api/proxy/), jamais le reste de Vidéoflix.
 */
class Relais {
    interface Source { String serveur(); }

    private final Source source;
    private ServerSocket ecoute;
    private volatile boolean actif;

    Relais(Source source) { this.source = source; }

    /** Démarre le relais (si besoin) et rend son adresse vue par la TV, ou null si le téléphone n'a pas d'adresse Wi-Fi. */
    synchronized String demarrer(InetAddress tv) throws IOException {
        String ip = adresseLocale(tv);
        if (ip == null) return null;
        return "http://" + ip + ":" + ouvrir();
    }

    /** Ouvre le port du relais (une seule fois) et rend son numéro. */
    synchronized int ouvrir() throws IOException {
        if (ecoute == null || ecoute.isClosed()) {
            ecoute = new ServerSocket();
            ecoute.setReuseAddress(true);
            ecoute.bind(new InetSocketAddress(0));
            actif = true;
            final ServerSocket s = ecoute;
            Thread t = new Thread(() -> boucle(s), "relais-cast");
            t.setDaemon(true);
            t.start();
        }
        return ecoute.getLocalPort();
    }

    synchronized void arreter() {
        actif = false;
        if (ecoute != null) try { ecoute.close(); } catch (IOException ignore) { }
        ecoute = null;
    }

    /** Adresse IPv4 du téléphone sur le même réseau que la TV (sinon la première adresse Wi-Fi / locale). */
    static String adresseLocale(InetAddress tv) {
        String repli = null;
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback() || ni.isVirtual()) continue;
                String nom = ni.getName().toLowerCase(Locale.ROOT);
                if (nom.startsWith("tun") || nom.startsWith("rmnet") || nom.startsWith("ccmni") || nom.startsWith("dummy")) continue;
                for (java.net.InterfaceAddress ia : ni.getInterfaceAddresses()) {
                    InetAddress a = ia.getAddress();
                    if (!(a instanceof Inet4Address) || !a.isSiteLocalAddress()) continue;
                    if (tv instanceof Inet4Address && memeReseau(a, tv, ia.getNetworkPrefixLength())) return a.getHostAddress();
                    if (repli == null || nom.startsWith("wlan")) repli = a.getHostAddress();
                }
            }
        } catch (Exception ignore) { }
        return repli;
    }

    private static boolean memeReseau(InetAddress a, InetAddress b, int prefixe) {
        byte[] x = a.getAddress(), y = b.getAddress();
        int bits = Math.max(0, Math.min(32, prefixe));
        for (int i = 0; i < 4; i++) {
            int masque = bits >= 8 ? 0xff : bits <= 0 ? 0 : (0xff << (8 - bits)) & 0xff;
            if ((x[i] & masque) != (y[i] & masque)) return false;
            bits -= 8;
        }
        return true;
    }

    private void boucle(ServerSocket s) {
        while (actif && !s.isClosed()) {
            try {
                Socket c = s.accept();
                Thread t = new Thread(() -> servir(c), "relais-cast-requete");
                t.setDaemon(true);
                t.start();
            } catch (IOException e) {
                if (!actif) return;
            }
        }
    }

    private static String ligne(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int ch;
        while ((ch = in.read()) != -1) {
            if (ch == '\n') break;
            if (ch != '\r') sb.append((char) ch);
            if (sb.length() > 8192) throw new IOException("ligne trop longue");
        }
        return ch == -1 && sb.length() == 0 ? null : sb.toString();
    }

    private void servir(Socket c) {
        HttpURLConnection up = null;
        try (Socket client = c) {
            client.setSoTimeout(60000);
            InputStream in = new BufferedInputStream(client.getInputStream());
            OutputStream out = client.getOutputStream();
            String req = ligne(in);
            if (req == null) return;
            String[] p = req.split(" ");
            Map<String, String> entetes = new LinkedHashMap<>();
            String l;
            while ((l = ligne(in)) != null && !l.isEmpty()) {
                int i = l.indexOf(':');
                if (i > 0) entetes.put(l.substring(0, i).trim().toLowerCase(Locale.ROOT), l.substring(i + 1).trim());
            }
            String methode = p.length > 0 ? p[0] : "";
            String chemin = p.length > 1 ? p[1] : "/";
            String cors = "Access-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n";
            if ("OPTIONS".equals(methode)) {
                ecrire(out, "HTTP/1.1 204 No Content\r\n" + cors + "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n"
                        + "Access-Control-Allow-Headers: Range, Content-Type\r\nAccess-Control-Max-Age: 86400\r\nConnection: close\r\n\r\n");
                return;
            }
            boolean autorise = chemin.startsWith("/api/cast/hls/") || chemin.startsWith("/api/remux/") || chemin.startsWith("/api/proxy/");
            if (!("GET".equals(methode) || "HEAD".equals(methode)) || !autorise || chemin.contains("..")) {
                ecrire(out, "HTTP/1.1 404 Not Found\r\n" + cors + "Content-Length: 0\r\nConnection: close\r\n\r\n");
                return;
            }
            String base = source.serveur();
            up = (HttpURLConnection) new URL(base + chemin).openConnection();
            up.setRequestMethod(methode);
            up.setConnectTimeout(15000);
            up.setReadTimeout(60000);
            up.setInstanceFollowRedirects(true);
            up.setRequestProperty("Accept-Encoding", "identity");
            if (entetes.containsKey("range")) up.setRequestProperty("Range", entetes.get("range"));
            int code = up.getResponseCode();
            StringBuilder h = new StringBuilder("HTTP/1.1 ").append(code).append(' ').append(code < 400 ? "OK" : "Erreur").append("\r\n");
            for (String nom : new String[] { "Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Cache-Control", "Last-Modified" }) {
                String v = up.getHeaderField(nom);
                if (v != null) h.append(nom).append(": ").append(v).append("\r\n");
            }
            h.append(cors).append("Connection: close\r\n\r\n");
            ecrire(out, h.toString());
            if ("HEAD".equals(methode)) return;
            InputStream corps = code >= 400 ? up.getErrorStream() : up.getInputStream();
            if (corps == null) return;
            byte[] buf = new byte[64 * 1024];
            int n;
            try (InputStream b = corps) {
                while ((n = b.read(buf)) != -1) out.write(buf, 0, n);
            }
            out.flush();
        } catch (IOException ignore) {
            // TV partie (changement de chaîne, arrêt) ou serveur injoignable : on lâche la connexion.
        } finally {
            if (up != null) up.disconnect();
        }
    }

    private static void ecrire(OutputStream out, String s) throws IOException {
        out.write(s.getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }
}
