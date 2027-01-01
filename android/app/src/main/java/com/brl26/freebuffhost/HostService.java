package com.brl26.freebuffhost;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Foreground service that owns the Linux container while the host is on.
 * It unpacks the bundled Debian rootfs (first run / after an app update), starts
 * proot + the Node panel server, and stops everything again when the user
 * switches the host off, closes the app from recents, or taps Quit.
 */
public class HostService extends Service {
    private static final String TAG = "FreebuffHost";
    private static final String CHANNEL_ID = "freebuff-host";
    private static final int NOTIF_ID = 1;
    public static final String ACTION_START = "com.brl26.freebuffhost.action.START";
    public static final String ACTION_STOP = "com.brl26.freebuffhost.action.STOP";

    private static final Pattern PANEL_RE = Pattern.compile("Panel: http://127\\.0\\.0\\.1:(\\d+)/");
    private static final String TEXT_PREPARING = "Preparing the container…";
    private static final String TEXT_STARTING = "Starting the local panel…";
    private static final String TEXT_READY = "Running · tap to open the panel";
    private static final String TEXT_STOPPING = "Stopping…";

    private final ExecutorService worker = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "fbh-worker");
        t.setDaemon(true);
        return t;
    });
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean started = new AtomicBoolean(false);
    private final AtomicBoolean stopRequested = new AtomicBoolean(false);
    private final AtomicInteger generation = new AtomicInteger(0);

    private volatile CountDownLatch panelLatch = new CountDownLatch(1);
    private volatile boolean panelSeen = false;
    private volatile int panelPort = 0;
    private volatile int activeStartId = 0;
    private volatile Process process;
    private volatile AndroidBridge bridge;
    private volatile Thread startupThread;
    private volatile String versionName = "2.0.3";

    public static void start(Context context) {
        Intent intent = new Intent(context, HostService.class).setAction(ACTION_START);
        context.startForegroundService(intent);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        try {
            versionName = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception ignored) {
            // Keep the default.
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            requestStop();
            return START_NOT_STICKY;
        }

        // Must call startForeground quickly after startForegroundService().
        startForeground(NOTIF_ID, buildNotification(currentNotificationText()));

        String state = AppState.state;
        boolean fresh = !started.get()
                || AppState.IDLE.equals(state)
                || AppState.STOPPED.equals(state)
                || AppState.ERROR.equals(state);
        if (fresh) {
            int gen = generation.incrementAndGet();
            activeStartId = startId;
            started.set(true);
            stopRequested.set(false);
            panelSeen = false;
            panelPort = 0;
            panelLatch = new CountDownLatch(1);
            process = null;
            bridge = null;
            AppState.clearLog();
            AppState.set(AppState.PREPARING, TEXT_PREPARING, -1, 0, null);
            worker.execute(() -> startup(gen));
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        requestStop();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        generation.incrementAndGet();
        stopRequested.set(true);
        panelLatch.countDown();
        Process p = process;
        process = null;
        if (p != null) {
            try {
                p.destroy();
            } catch (Exception ignored) {
                // ignore
            }
        }
        AndroidBridge b = bridge;
        bridge = null;
        if (b != null) {
            try {
                b.close();
            } catch (Exception ignored) {
                // ignore
            }
        }
        worker.shutdownNow();
        started.set(false);
        super.onDestroy();
    }

    private void startup(int gen) {
        startupThread = Thread.currentThread();
        try {
            Container.prepare(this, (message, percent) -> {
                if (gen != generation.get() || stopRequested.get()) return;
                AppState.set(AppState.PREPARING, message, percent, 0, null);
            }, () -> gen != generation.get() || stopRequested.get());

            if (gen != generation.get() || stopRequested.get()) return;

            AppState.set(AppState.STARTING, "Starting Freebuff Host…", -1, 0, null);
            postNotification(TEXT_STARTING);

            AndroidBridge b = new AndroidBridge(this, randomToken());
            bridge = b;
            if (gen != generation.get() || stopRequested.get()) return;

            ProcessBuilder pb = Container.serverProcessBuilder(this, b, versionName);
            pb.redirectErrorStream(true);
            Process p = pb.start();
            process = p;
            CountDownLatch latch = panelLatch;
            Thread reader = new Thread(() -> readOutput(gen, p, latch), "fbh-output");
            reader.setDaemon(true);
            reader.start();

            latch.await(60, TimeUnit.SECONDS);
            if (gen != generation.get() || stopRequested.get()) return;
            if (!panelSeen && process == p && p.isAlive()) {
                fail(gen, "The panel did not start within 60 seconds.");
            }
            // Otherwise the output thread already reported the process exit.
        } catch (Container.Cancelled e) {
            // Stopped while preparing; the stop thread sets the final state.
        } catch (Throwable t) {
            if (gen != generation.get() || stopRequested.get()) return;
            Log.e(TAG, "startup failed", t);
            String msg = t.getMessage();
            fail(gen, "Could not start the container" + (msg != null && !msg.isEmpty() ? ": " + msg : "."));
        } finally {
            if (startupThread == Thread.currentThread()) startupThread = null;
        }
    }

    private void readOutput(int gen, Process p, CountDownLatch latch) {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (gen != generation.get()) break;
                AppState.appendLog(line + "\n");
                if (!panelSeen) {
                    Matcher matcher = PANEL_RE.matcher(line);
                    if (matcher.find()) {
                        int port = Integer.parseInt(matcher.group(1));
                        panelPort = port;
                        panelSeen = true;
                        if (!stopRequested.get()) {
                            AppState.set(AppState.READY, "Running. Open the panel to control Freebuff.", -1, port, null);
                            postNotification(TEXT_READY);
                        }
                        latch.countDown();
                    }
                }
            }
        } catch (Exception ignored) {
            // Stream closed.
        }
        int code = -1;
        try {
            code = p.waitFor();
        } catch (InterruptedException ignored) {
            // Keep the default.
        }
        onProcessExit(gen, p, code);
    }

    private void onProcessExit(int gen, Process p, int code) {
        if (gen != generation.get()) return;
        if (process == p) process = null;
        closeBridge();
        panelLatch.countDown();
        if (stopRequested.get()) return; // The stop thread sets the final state.
        if (panelSeen && code == 0) {
            // The panel's Quit button (or /api/shutdown) ended the server.
            AppState.set(AppState.STOPPED, "Freebuff Host has stopped.", -1, 0, null);
        } else if (panelSeen) {
            AppState.set(AppState.ERROR, "The local server stopped unexpectedly.", -1, 0,
                    "The local server stopped unexpectedly (exit code " + code + ").");
        } else {
            AppState.set(AppState.ERROR, "The local server stopped before the panel opened.", -1, 0,
                    "The local server exited with code " + code + " before the panel was ready.");
        }
        shutdownService(gen);
    }

    private void requestStop() {
        if (!started.get()) {
            mainHandler.post(() -> {
                try {
                    stopForeground(true);
                } catch (Exception ignored) {
                    // ignore
                }
                stopSelf();
            });
            return;
        }
        String state = AppState.state;
        if (AppState.STOPPED.equals(state) || AppState.ERROR.equals(state)) {
            shutdownService(generation.get());
            return;
        }
        if (!stopRequested.compareAndSet(false, true)) return;
        final int gen = generation.get();
        final int port = panelPort;
        AppState.set(AppState.STOPPING, "Stopping Freebuff Host…", -1, port, null);
        postNotification(TEXT_STOPPING);
        Thread t = new Thread(() -> doStop(gen, port), "fbh-stop");
        t.setDaemon(true);
        t.start();
    }

    private void doStop(int gen, int port) {
        // Wake a startup that is waiting for the panel line, and let it abort if it is still unpacking.
        panelLatch.countDown();
        Process p = (gen == generation.get()) ? process : null;
        if (p == null) {
            Thread st = startupThread;
            if (st != null && st != Thread.currentThread()) {
                try {
                    st.join(15000);
                } catch (InterruptedException ignored) {
                    // Keep going.
                }
            }
            p = (gen == generation.get()) ? process : null;
        }
        if (p != null && p.isAlive()) {
            if (port > 0) {
                try {
                    httpPost("http://127.0.0.1:" + port + "/api/shutdown", "{}", 1500, 1500);
                } catch (Exception ignored) {
                    // Fall back to signals below.
                }
            }
            try {
                if (!p.waitFor(12, TimeUnit.SECONDS)) {
                    p.destroy();
                    if (!p.waitFor(4, TimeUnit.SECONDS)) p.destroyForcibly();
                }
            } catch (InterruptedException ignored) {
                p.destroyForcibly();
            }
        }
        if (gen != generation.get()) return;
        process = null;
        closeBridge();
        AppState.set(AppState.STOPPED, "Freebuff Host has stopped.", -1, 0, null);
        shutdownService(gen);
    }

    private void fail(int gen, String message) {
        if (gen != generation.get()) return;
        stopRequested.set(true);
        Process p = process;
        process = null;
        if (p != null) {
            try {
                p.destroy();
                if (!p.waitFor(2, TimeUnit.SECONDS)) p.destroyForcibly();
            } catch (Exception ignored) {
                try {
                    p.destroyForcibly();
                } catch (Exception ignored2) {
                    // ignore
                }
            }
        }
        closeBridge();
        panelLatch.countDown();
        AppState.set(AppState.ERROR, "Could not start Freebuff Host.", -1, 0, message);
        shutdownService(gen);
    }

    private void shutdownService(final int gen) {
        mainHandler.post(() -> {
            if (gen != generation.get()) return;
            started.set(false);
            try {
                stopForeground(true);
            } catch (Exception ignored) {
                // ignore
            }
            stopSelf(activeStartId);
        });
    }

    private void closeBridge() {
        AndroidBridge b = bridge;
        bridge = null;
        if (b != null) {
            try {
                b.close();
            } catch (Exception ignored) {
                // ignore
            }
        }
    }

    private void postNotification(final String text) {
        mainHandler.post(() -> {
            if (!started.get()) return;
            try {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIF_ID, buildNotification(text));
            } catch (Exception ignored) {
                // ignore
            }
        });
    }

    private String currentNotificationText() {
        String state = AppState.state;
        if (AppState.READY.equals(state)) return TEXT_READY;
        if (AppState.PREPARING.equals(state)) {
            return AppState.message == null || AppState.message.isEmpty() ? TEXT_PREPARING : AppState.message;
        }
        if (AppState.STARTING.equals(state)) return TEXT_STARTING;
        if (AppState.STOPPING.equals(state)) return TEXT_STOPPING;
        return TEXT_PREPARING;
    }

    private void createChannel() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Freebuff Host", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Shows when the Freebuff Host container is running.");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent stop = new Intent(this, HostService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID);
        builder.setSmallIcon(R.drawable.ic_notification)
                .setContentTitle("Freebuff Host")
                .setContentText(text)
                .setContentIntent(openPi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .addAction(new Notification.Action.Builder(android.R.drawable.ic_menu_close_clear_cancel, "Quit", stopPi).build());
        return builder.build();
    }

    private static void httpPost(String url, String body, int connectMs, int readMs) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(connectMs);
        conn.setReadTimeout(readMs);
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json");
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        conn.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream out = conn.getOutputStream()) {
            out.write(bytes);
        }
        int code = conn.getResponseCode();
        InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
        if (in != null) {
            try (InputStream stream = in) {
                byte[] buf = new byte[1024];
                while (stream.read(buf) >= 0) {
                    // Drain the body so the server can finish its reply.
                }
            }
        }
        conn.disconnect();
    }

    private static String randomToken() {
        byte[] data = new byte[16];
        new SecureRandom().nextBytes(data);
        StringBuilder sb = new StringBuilder(32);
        for (byte b : data) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }
}
