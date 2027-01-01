package com.brl26.freebuffhost;

import android.os.Handler;
import android.os.Looper;

import java.util.concurrent.CopyOnWriteArrayList;

/** Process-wide host state shared by the service and the activity. */
public final class AppState {
    public static final String IDLE = "idle";
    public static final String PREPARING = "preparing";
    public static final String STARTING = "starting";
    public static final String READY = "ready";
    public static final String STOPPING = "stopping";
    public static final String STOPPED = "stopped";
    public static final String ERROR = "error";

    public static volatile String state = IDLE;
    public static volatile String message = "";
    public static volatile int progress = -1;
    public static volatile int panelPort = 0;
    public static volatile String lastError = null;

    private static final StringBuffer LOG = new StringBuffer();
    private static final CopyOnWriteArrayList<Runnable> LISTENERS = new CopyOnWriteArrayList<>();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private AppState() {}

    public static synchronized void appendLog(String chunk) {
        if (chunk == null) return;
        LOG.append(chunk);
        if (LOG.length() > 8000) {
            LOG.delete(0, LOG.length() - 8000);
        }
    }

    public static synchronized String logTail() {
        return LOG.toString();
    }

    public static synchronized void clearLog() {
        LOG.setLength(0);
    }

    public static void set(String newState, String newMessage, int newProgress, int port, String error) {
        state = newState;
        message = newMessage == null ? "" : newMessage;
        progress = newProgress;
        panelPort = port;
        lastError = error;
        for (final Runnable listener : LISTENERS) {
            MAIN.post(listener);
        }
    }

    public static void addListener(Runnable listener) {
        LISTENERS.addIfAbsent(listener);
    }

    public static void removeListener(Runnable listener) {
        LISTENERS.remove(listener);
    }
}
