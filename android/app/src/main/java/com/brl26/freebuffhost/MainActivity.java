package com.brl26.freebuffhost;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * Single-screen app: shows status while the container starts and then the
 * bundled panel UI in a WebView. Everything else lives inside the panel.
 */
public class MainActivity extends Activity {
    private static final int REQ_STORAGE = 101;
    private static final int C_BG = Color.parseColor("#0b1220");
    private static final int C_CARD = Color.parseColor("#141f36");
    private static final int C_TEXT = Color.parseColor("#e6eefc");
    private static final int C_MUTED = Color.parseColor("#93a4c3");
    private static final int C_ACCENT = Color.parseColor("#6d9bff");

    private WebView webView;
    private ScrollView overlay;
    private LinearLayout overlayContent;
    private TextView titleView;
    private TextView statusView;
    private ProgressBar progressView;
    private TextView hintView;
    private ScrollView detailScroll;
    private TextView detailView;
    private LinearLayout buttonRow;
    private Button primaryBtn;
    private Button secondaryBtn;

    private int loadedPort = -1;
    private boolean startRequested = false;
    private boolean showingPermission = false;
    private String busyState = "";

    private final Runnable stateListener = this::render;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        window.setStatusBarColor(C_BG);
        window.setNavigationBarColor(C_BG);
        buildUi();
        setContentView(overlayHolder);
        AppState.addListener(stateListener);
        render();
    }

    private FrameLayout overlayHolder;

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    private void buildUi() {
        overlayHolder = new FrameLayout(this);
        overlayHolder.setBackgroundColor(C_BG);

        webView = new WebView(this);
        webView.setBackgroundColor(C_BG);
        webView.setVisibility(View.INVISIBLE);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(false);
        ws.setSupportZoom(false);
        ws.setBuiltInZoomControls(false);
        ws.setTextZoom(100);
        ws.setMediaPlaybackRequiresUserGesture(false);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url == null) return true;
                if (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:")) return false;
                if (url.startsWith("http://") || url.startsWith("https://")) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                    } catch (Exception ignored) {
                        // No browser installed.
                    }
                }
                return true;
            }
        });
        overlayHolder.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        overlay = new ScrollView(this);
        overlay.setBackgroundColor(C_BG);
        overlay.setFillViewport(true);
        overlay.setVisibility(View.GONE);
        overlayContent = new LinearLayout(this);
        overlayContent.setOrientation(LinearLayout.VERTICAL);
        overlayContent.setGravity(Gravity.CENTER_HORIZONTAL | Gravity.CENTER_VERTICAL);
        overlayContent.setPadding(dp(26), dp(28), dp(26), dp(28));

        titleView = new TextView(this);
        titleView.setText("Freebuff Host");
        titleView.setTextColor(C_TEXT);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 28);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setGravity(Gravity.CENTER);
        overlayContent.addView(titleView);

        statusView = new TextView(this);
        statusView.setTextColor(C_ACCENT);
        statusView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        statusView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams statusLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        statusLp.topMargin = dp(14);
        overlayContent.addView(statusView, statusLp);

        progressView = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressView.setIndeterminate(true);
        progressView.setMax(100);
        LinearLayout.LayoutParams progressLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(8));
        progressLp.topMargin = dp(18);
        overlayContent.addView(progressView, progressLp);

        hintView = new TextView(this);
        hintView.setTextColor(C_MUTED);
        hintView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        hintView.setGravity(Gravity.CENTER);
        hintView.setLineSpacing(dp(2), 1f);
        LinearLayout.LayoutParams hintLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hintLp.topMargin = dp(14);
        overlayContent.addView(hintView, hintLp);

        detailScroll = new ScrollView(this);
        detailScroll.setBackgroundColor(C_CARD);
        detailScroll.setVisibility(View.GONE);
        detailScroll.setPadding(dp(12), dp(12), dp(12), dp(12));
        detailView = new TextView(this);
        detailView.setTextColor(Color.parseColor("#b9c6de"));
        detailView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        detailView.setTypeface(Typeface.MONOSPACE);
        detailView.setTextIsSelectable(true);
        detailScroll.addView(detailView);
        LinearLayout.LayoutParams detailLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(180));
        detailLp.topMargin = dp(16);
        overlayContent.addView(detailScroll, detailLp);

        buttonRow = new LinearLayout(this);
        buttonRow.setOrientation(LinearLayout.HORIZONTAL);
        buttonRow.setGravity(Gravity.CENTER);
        primaryBtn = makeButton(true);
        secondaryBtn = makeButton(false);
        buttonRow.addView(primaryBtn);
        buttonRow.addView(secondaryBtn);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.topMargin = dp(20);
        overlayContent.addView(buttonRow, rowLp);

        overlay.addView(overlayContent, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        overlayHolder.addView(overlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private Button makeButton(boolean primary) {
        Button button = new Button(this);
        button.setAllCaps(false);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        button.setTextColor(primary ? Color.WHITE : C_TEXT);
        button.setBackgroundColor(primary ? C_ACCENT : C_CARD);
        button.setPadding(dp(20), dp(10), dp(20), dp(10));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(6), 0, dp(6), 0);
        button.setLayoutParams(lp);
        return button;
    }

    private boolean hasStorageAccess() {
        if (Build.VERSION.SDK_INT >= 30) {
            return Environment.isExternalStorageManager();
        }
        return checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    private void requestStorageAccess() {
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                Intent intent = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:" + getPackageName()));
                startActivity(intent);
            } catch (Exception e) {
                try {
                    startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
                } catch (Exception ignored) {
                    // Nothing else we can open.
                }
            }
        } else {
            requestPermissions(new String[]{
                    Manifest.permission.WRITE_EXTERNAL_STORAGE,
                    Manifest.permission.READ_EXTERNAL_STORAGE
            }, REQ_STORAGE);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_STORAGE) {
            render();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        render();
    }

    @Override
    protected void onDestroy() {
        AppState.removeListener(stateListener);
        if (webView != null) {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) parent.removeView(webView);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    private void render() {
        String state = AppState.state;

        if (AppState.READY.equals(state)) {
            int port = AppState.panelPort;
            if (port <= 0) return;
            overlay.setVisibility(View.GONE);
            webView.setVisibility(View.VISIBLE);
            if (port != loadedPort) {
                loadedPort = port;
                webView.loadUrl("http://127.0.0.1:" + port + "/");
            }
            return;
        }

        if (AppState.PREPARING.equals(state) || AppState.STARTING.equals(state) || AppState.STOPPING.equals(state)) {
            showBusy(state);
            return;
        }

        if (AppState.IDLE.equals(state) || (!hasStorageAccess() && (AppState.STOPPED.equals(state) || AppState.ERROR.equals(state)))) {
            if (!hasStorageAccess()) {
                showPermission();
                return;
            }
            if (AppState.IDLE.equals(state)) {
                // First launch with storage access: bring the host up.
                showBusy(AppState.PREPARING);
                if (!startRequested) {
                    startRequested = true;
                    HostService.start(this);
                }
                return;
            }
        }

        if (AppState.STOPPED.equals(state)) {
            showStopped();
        } else if (AppState.ERROR.equals(state)) {
            showError();
        }
    }

    private void prepareOverlay() {
        overlay.setVisibility(View.VISIBLE);
        if (webView != null) webView.setVisibility(View.INVISIBLE);
    }

    private void setButtons(String primary, View.OnClickListener primaryClick, String secondary, View.OnClickListener secondaryClick) {
        if (primary == null && secondary == null) {
            buttonRow.setVisibility(View.GONE);
            return;
        }
        buttonRow.setVisibility(View.VISIBLE);
        if (primary != null) {
            primaryBtn.setVisibility(View.VISIBLE);
            primaryBtn.setText(primary);
            primaryBtn.setOnClickListener(primaryClick);
        } else {
            primaryBtn.setVisibility(View.GONE);
        }
        if (secondary != null) {
            secondaryBtn.setVisibility(View.VISIBLE);
            secondaryBtn.setText(secondary);
            secondaryBtn.setOnClickListener(secondaryClick);
        } else {
            secondaryBtn.setVisibility(View.GONE);
        }
    }

    private void showPermission() {
        showingPermission = true;
        busyState = "";
        prepareOverlay();
        loadedPort = -1;
        titleView.setText("Storage access needed");
        statusView.setText("Freebuff Host keeps your data in a folder on your phone, not in app data.");
        progressView.setVisibility(View.GONE);
        hintView.setText("Allow all files access so the app can use /storage/emulated/0/FreebuffHost and any folder you pick. Nothing is uploaded.");
        detailScroll.setVisibility(View.GONE);
        setButtons("Open settings", v -> requestStorageAccess(), "Close", v -> finishAndRemoveTask());
    }

    private void showBusy(String state) {
        showingPermission = false;
        busyState = state;
        prepareOverlay();
        String message = AppState.message == null || AppState.message.isEmpty() ? "Preparing the container…" : AppState.message;
        if (AppState.PREPARING.equals(state)) {
            titleView.setText("Freebuff Host");
            statusView.setText(message);
            progressView.setVisibility(View.VISIBLE);
            int pct = AppState.progress;
            if (pct >= 0) {
                progressView.setIndeterminate(false);
                progressView.setProgress(Math.max(0, Math.min(100, pct)));
            } else {
                progressView.setIndeterminate(true);
            }
            hintView.setText("The first start unpacks the bundled Debian container. This can take a minute. Later starts are much faster.");
        } else if (AppState.STARTING.equals(state)) {
            titleView.setText("Freebuff Host");
            statusView.setText("Starting Freebuff Host…");
            progressView.setVisibility(View.VISIBLE);
            progressView.setIndeterminate(true);
            hintView.setText("Starting the local panel server inside the container.");
        } else {
            titleView.setText("Freebuff Host");
            statusView.setText("Stopping Freebuff Host…");
            progressView.setVisibility(View.VISIBLE);
            progressView.setIndeterminate(true);
            hintView.setText("Shutting down Freebuff and the container.");
        }
        detailScroll.setVisibility(View.GONE);
        setButtons(null, null, null, null);
    }

    private void showStopped() {
        showingPermission = false;
        busyState = "";
        prepareOverlay();
        loadedPort = -1;
        titleView.setText("Freebuff Host");
        statusView.setText("Freebuff Host has stopped.");
        progressView.setVisibility(View.GONE);
        hintView.setText("Everything is shut down. Start it again whenever you need it.");
        detailScroll.setVisibility(View.GONE);
        setButtons("Start again", v -> startAgain(), "Close", v -> finishAndRemoveTask());
    }

    private void showError() {
        showingPermission = false;
        busyState = "";
        prepareOverlay();
        loadedPort = -1;
        titleView.setText("Freebuff Host");
        statusView.setText("Could not start Freebuff Host.");
        progressView.setVisibility(View.GONE);
        String error = AppState.lastError == null || AppState.lastError.isEmpty()
                ? "Something went wrong while starting the container." : AppState.lastError;
        hintView.setText(error);
        String log = AppState.logTail();
        if (log != null) {
            log = log.trim();
            if (log.length() > 3000) log = log.substring(log.length() - 3000);
        }
        if (log != null && !log.isEmpty()) {
            detailView.setText(log);
            detailScroll.setVisibility(View.VISIBLE);
        } else {
            detailScroll.setVisibility(View.GONE);
        }
        setButtons("Try again", v -> startAgain(), "Close", v -> finishAndRemoveTask());
    }

    private void startAgain() {
        if (!hasStorageAccess()) {
            showPermission();
            return;
        }
        loadedPort = -1;
        HostService.start(this);
    }
}
