package com.brl26.freebuffhost;

import android.content.Context;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.Reader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Local HTTP bridge that runs "android <command>" lines for the server.
 * It listens on 127.0.0.1 only and requires the per-run token.
 * Commands run as the app's normal Android user through /system/bin/sh,
 * so "su -c ..." works only when the user types it and root allows it.
 */
public final class AndroidBridge {
    private final String token;
    private final File cacheDir;
    private final ServerSocket server;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Set<Process> active = Collections.synchronizedSet(new HashSet<Process>());
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final Object writeLock = new Object();

    public AndroidBridge(Context context, String token) throws IOException {
        this.token = token;
        this.cacheDir = context.getCacheDir();
        this.server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        Thread accept = new Thread(this::acceptLoop, "fbh-bridge-accept");
        accept.setDaemon(true);
        accept.start();
    }

    public int getPort() {
        return server.getLocalPort();
    }

    public String getUrl() {
        return "http://127.0.0.1:" + getPort();
    }

    public String getToken() {
        return token;
    }

    private void acceptLoop() {
        while (!closed.get()) {
            try {
                final Socket socket = server.accept();
                pool.execute(() -> handle(socket));
            } catch (IOException e) {
                if (closed.get()) break;
            } catch (RuntimeException e) {
                if (closed.get()) break;
            }
        }
    }

    private void handle(Socket socket) {
        try (Socket s = socket) {
            s.setSoTimeout(30000);
            InputStream in = new BufferedInputStream(s.getInputStream());
            OutputStream out = s.getOutputStream();

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                sendJson(out, 400, "Bad request.");
                return;
            }
            String method = parts[0];
            String path = parts[1];
            Map<String, String> headers = new HashMap<>();
            String line;
            int headerCount = 0;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                if (++headerCount > 100) {
                    sendJson(out, 431, "Too many headers.");
                    return;
                }
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(Locale.US), line.substring(colon + 1).trim());
                }
            }
            if (!"POST".equals(method) || !"/run".equals(path)) {
                sendJson(out, 404, "Not found.");
                return;
            }
            String given = headers.get("x-fbh-token");
            if (given == null || !MessageDigest.isEqual(given.getBytes(StandardCharsets.UTF_8), token.getBytes(StandardCharsets.UTF_8))) {
                sendJson(out, 403, "Bad bridge token.");
                return;
            }
            int length;
            try {
                length = Integer.parseInt(headers.getOrDefault("content-length", "0"));
            } catch (NumberFormatException e) {
                sendJson(out, 400, "Bad Content-Length.");
                return;
            }
            if (length < 0 || length > 512 * 1024) {
                sendJson(out, 413, "Request too large.");
                return;
            }
            byte[] body = readExactly(in, length);
            JSONObject json;
            try {
                json = new JSONObject(new String(body, StandardCharsets.UTF_8));
            } catch (Exception e) {
                sendJson(out, 400, "Invalid JSON body.");
                return;
            }
            runCommand(out, json.optString("command", ""), json.optString("cwd", ""));
        } catch (Exception e) {
            // The client (Node server) went away; nothing to report.
        }
    }

    private void runCommand(OutputStream out, String command, String cwd) {
        boolean started = false;
        try {
            out.write("HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
            out.flush();
            if (command.trim().isEmpty()) {
                writeEvent(out, "{\"type\":\"exit\",\"code\":1,\"signal\":null}\n");
                return;
            }
            ProcessBuilder pb = new ProcessBuilder("/system/bin/sh", "-c", command);
            File dir = new File(cwd);
            if (cwd.startsWith("/") && dir.isDirectory()) {
                pb.directory(dir);
            } else {
                pb.directory(new File("/"));
            }
            Map<String, String> env = pb.environment();
            env.put("PATH", "/sbin:/system/sbin:/system/xbin:/system/bin:/vendor/bin:/product/bin:/data/local/bin");
            env.put("HOME", pb.directory().getAbsolutePath());
            env.put("TMPDIR", cacheDir.getAbsolutePath());
            final Process process;
            try {
                process = pb.start();
            } catch (IOException e) {
                writeEvent(out, "{\"type\":\"error\",\"error\":" + JSONObject.quote("Could not start the command: " + e.getMessage()) + "}\n");
                return;
            }
            started = true;
            active.add(process);
            final AtomicBoolean clientGone = new AtomicBoolean(false);
            Thread stdout = pump(process.getInputStream(), "out", out, clientGone);
            Thread stderr = pump(process.getErrorStream(), "err", out, clientGone);
            int code = -1;
            try {
                while (!process.waitFor(200, java.util.concurrent.TimeUnit.MILLISECONDS)) {
                    if (clientGone.get() || closed.get()) {
                        process.destroy();
                        process.waitFor(2000, java.util.concurrent.TimeUnit.MILLISECONDS);
                        if (process.isAlive()) process.destroyForcibly();
                        break;
                    }
                }
                code = process.isAlive() ? -1 : process.exitValue();
                stdout.join(2000);
                stderr.join(2000);
            } catch (InterruptedException e) {
                process.destroy();
                Thread.currentThread().interrupt();
            }
            if (!clientGone.get()) {
                try {
                    writeEvent(out, "{\"type\":\"exit\",\"code\":" + code + ",\"signal\":null}\n");
                } catch (IOException ignored) {
                    // Client went away right at the end.
                }
            }
            active.remove(process);
        } catch (IOException e) {
            // Client disconnected.
            if (!started) {
                try {
                    writeEvent(out, "{\"type\":\"error\",\"error\":" + JSONObject.quote("Bridge write failed: " + e.getMessage()) + "}\n");
                } catch (IOException ignored) {
                    // give up
                }
            }
        }
    }

    private Thread pump(final InputStream in, final String type, final OutputStream out, final AtomicBoolean clientGone) {
        Thread t = new Thread(() -> {
            char[] buf = new char[2048];
            try (Reader reader = new InputStreamReader(in, StandardCharsets.UTF_8)) {
                int n;
                while ((n = reader.read(buf)) >= 0) {
                    if (n == 0) continue;
                    String text = new String(buf, 0, n);
                    try {
                        writeEvent(out, "{\"type\":\"" + type + "\",\"data\":" + JSONObject.quote(text) + "}\n");
                    } catch (IOException e) {
                        clientGone.set(true);
                        break;
                    }
                }
            } catch (IOException ignored) {
                // Stream closed.
            }
        }, "fbh-bridge-" + type);
        t.setDaemon(true);
        t.start();
        return t;
    }

    private void writeEvent(OutputStream out, String line) throws IOException {
        synchronized (writeLock) {
            out.write(line.getBytes(StandardCharsets.UTF_8));
            out.flush();
        }
    }

    private static void sendJson(OutputStream out, int status, String message) throws IOException {
        String text = status >= 400 ? "{\"error\":" + JSONObject.quote(message) + "}" : "{}";
        byte[] body = text.getBytes(StandardCharsets.UTF_8);
        String reason = status == 400 ? "Bad Request" : status == 403 ? "Forbidden" : status == 404 ? "Not Found" : status == 413 ? "Payload Too Large" : status == 431 ? "Request Header Fields Too Large" : "OK";
        String head = "HTTP/1.1 " + status + " " + reason + "\r\nContent-Type: application/json\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n";
        synchronized (out) {
            out.write(head.getBytes(StandardCharsets.US_ASCII));
            out.write(body);
            out.flush();
        }
    }

    private static String readLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int b;
        while ((b = in.read()) >= 0) {
            if (b == '\n') break;
            if (b != '\r') sb.append((char) b);
            if (sb.length() > 8192) throw new IOException("Header line too long.");
        }
        if (b < 0 && sb.length() == 0) return null;
        return sb.toString();
    }

    private static byte[] readExactly(InputStream in, int length) throws IOException {
        byte[] data = new byte[length];
        int off = 0;
        while (off < length) {
            int n = in.read(data, off, length - off);
            if (n < 0) throw new IOException("Truncated request body.");
            off += n;
        }
        return data;
    }

    public void close() {
        if (!closed.compareAndSet(false, true)) return;
        try {
            server.close();
        } catch (IOException ignored) {
            // ignore
        }
        synchronized (active) {
            for (Process p : active) {
                try {
                    p.destroy();
                } catch (Exception ignored) {
                    // ignore
                }
            }
            active.clear();
        }
        pool.shutdownNow();
    }
}
