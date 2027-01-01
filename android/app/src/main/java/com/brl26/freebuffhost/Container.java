package com.brl26.freebuffhost;

import android.content.Context;
import android.content.res.AssetManager;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.system.Os;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.BooleanSupplier;

/**
 * Installs and launches the bundled Linux container:
 *   filesDir/proot        Termux proot + loader + libraries (bionic)
 *   filesDir/node/node    Linux arm64 Node.js runtime (bound into the guest)
 *   filesDir/app          Freebuff Host Node server + panel UI (bound into the guest)
 *   filesDir/container/rootfs   Debian root filesystem (unpacked from the APK)
 *
 * Nothing here needs Termux or any other installed app.
 */
final class Container {
    static final String ROOTFS_VERSION = "debian-trixie-aarch64-pd-4.29.0";
    static final String NODE_VERSION = "node-v20.18.1-linux-arm64";
    static final String NODE_BINARY_MIN_SIZE = "90000000";
    private static final int ROOTFS_FILES_EXPECTED = 6500;
    private static final String[] SU_PATHS = {
            "/system/bin/su", "/system/xbin/su", "/sbin/su", "/su/bin/su",
            "/system/sbin/su", "/vendor/bin/su", "/data/adb/ksu/bin/su", "/data/adb/magisk/su"
    };

    interface StepListener {
        void onStep(String message, int percent);
    }

    static final class Cancelled extends RuntimeException {
        Cancelled() {
            super("cancelled");
        }
    }

    private Container() {}

    static void prepare(Context context, StepListener steps, BooleanSupplier cancelled) throws IOException {
        File filesDir = context.getFilesDir();
        AssetManager assets = context.getAssets();

        File prootDir = new File(filesDir, "proot");
        File libDir = new File(prootDir, "lib");
        File tmpDir = new File(prootDir, "tmp");
        File l2sDir = new File(prootDir, "l2s");
        mkdirs(prootDir);
        mkdirs(libDir);
        mkdirs(tmpDir);
        mkdirs(l2sDir);

        steps.onStep("Unpacking app files…", -1);
        checkCancel(cancelled);
        copyAsset(assets, "proot/proot", new File(prootDir, "proot"), true, cancelled);
        copyAsset(assets, "proot/loader", new File(prootDir, "loader"), true, cancelled);
        copyAsset(assets, "proot/lib/libtalloc.so.2", new File(libDir, "libtalloc.so.2"), false, cancelled);
        copyAsset(assets, "proot/lib/libandroid-shmem.so", new File(libDir, "libandroid-shmem.so"), false, cancelled);
        copyAssetTree(assets, "app", new File(filesDir, "app"), cancelled);

        File nodeDir = new File(filesDir, "node");
        mkdirs(nodeDir);
        File nodeFile = new File(nodeDir, "node");
        File nodeMarker = new File(nodeDir, ".version");
        String currentNode = readSmall(nodeMarker);
        long minNodeSize = Long.parseLong(NODE_BINARY_MIN_SIZE);
        if (!NODE_VERSION.equals(currentNode) || !nodeFile.isFile() || nodeFile.length() < minNodeSize) {
            steps.onStep("Installing Node runtime…", -1);
            copyAsset(assets, "node/node", nodeFile, true, cancelled);
            writeSmall(nodeMarker, NODE_VERSION);
        }
        checkCancel(cancelled);

        File containerDir = new File(filesDir, "container");
        mkdirs(containerDir);
        File rootfs = new File(containerDir, "rootfs");
        File marker = new File(containerDir, "rootfs.version");
        String currentRootfs = readSmall(marker);
        boolean usable = ROOTFS_VERSION.equals(currentRootfs)
                && new File(rootfs, "usr/bin/bash").isFile()
                && new File(rootfs, "etc/debian_version").isFile()
                && new File(rootfs, "usr/lib/ld-linux-aarch64.so.1").exists();
        if (!usable) {
            // New app version (or a broken/partial previous unpack): start fresh.
            steps.onStep("Unpacking Debian container…", 0);
            deleteTree(rootfs);
            mkdirs(rootfs);
            try (InputStream in = assets.open("container/rootfs.tar.gz")) {
                TarGzExtractor.extractGz(in, rootfs, 1, Collections.singleton("dev"), (count, path) -> {
                    checkCancel(cancelled);
                    int pct = Math.min(96, (int) ((long) count * 100L / ROOTFS_FILES_EXPECTED));
                    steps.onStep("Unpacking Debian container… " + pct + "%", pct);
                });
            }
            writeSmall(marker, ROOTFS_VERSION);
        }
        checkCancel(cancelled);

        writeRuntimeConfig(context, rootfs);
        steps.onStep("Container is ready.", 100);
    }

    /** Creates mount points, /dev, /proc and /sys helpers plus network and APT settings. */
    static void writeRuntimeConfig(Context context, File rootfs) throws IOException {
        String[] dirs = {
                "opt", "opt/node", "opt/node/bin", "opt/freebuff-host", "opt/freebuff-state",
                "storage", "sdcard", "proc", "sys", "sys/fs", "sys/fs/selinux",
                "sys/.empty", "tmp", "root", "dev", "etc/apt/apt.conf.d", "var/lib/dbus", ".l2s"
        };
        for (String dir : dirs) {
            mkdirs(new File(rootfs, dir));
        }
        // Persistent POSIX state for Electron/Freebuff (kept across app updates, not on shared storage).
        File stateDir = new File(context.getFilesDir(), "state");
        for (String sub : new String[]{"config", "cache", "data", "profile"}) {
            mkdirs(new File(stateDir, sub));
        }

        File proc = new File(rootfs, "proc");
        writeText(new File(proc, ".loadavg"), "0.12 0.07 0.02 2/165 765\n");
        writeText(new File(proc, ".stat"),
                "cpu  1957 0 2877 93280 262 342 254 87 0 0\n"
                        + "cpu0 31 0 226 12027 82 10 4 9 0 0\n"
                        + "cpu1 28 0 141 11698 34 6 1 8 0 0\n"
                        + "intr 0\nctxt 140223\nbtime 1680020856\nprocesses 772\nprocs_running 2\nprocs_blocked 0\n");
        writeText(new File(proc, ".uptime"), "124.08 932.80\n");
        writeText(new File(proc, ".version"), "#1 SMP PREEMPT_DYNAMIC Freebuff Host\n");
        writeText(new File(proc, ".vmstat"),
                "nr_free_pages 100000\nnr_zone_inactive_anon 0\nnr_zone_active_anon 0\n"
                        + "nr_zone_inactive_file 0\nnr_zone_active_file 0\nnr_zone_unevictable 0\n"
                        + "nr_zone_write_pending 0\nnr_mlock 0\nnr_page_table_pages 0\nnr_kernel_stack 0\n"
                        + "nr_bounce 0\nnr_zspages 0\nnr_free_cma 0\nnuma_hit 0\nnuma_miss 0\n"
                        + "numa_foreign 0\nnuma_interleave 0\nnuma_local 0\nnuma_other 0\n"
                        + "nr_inactive_anon 0\nnr_active_anon 0\nnr_inactive_file 0\nnr_active_file 0\n"
                        + "nr_unevictable 0\nnr_slab_reclaimable 0\nnr_slab_unreclaimable 0\n"
                        + "nr_isolated_anon 0\nnr_isolated_file 0\nnr_shmem 0\nnr_dirtied 0\nnr_written 0\n");
        writeText(new File(rootfs, "sys/.sysctl_entry_cap_last_cap"), "40\n");
        writeText(new File(rootfs, "sys/.sysctl_inotify_max_user_watches"), "8192\n");

        writeText(new File(rootfs, "etc/resolv.conf"), buildResolvConf(context));
        writeText(new File(rootfs, "etc/hosts"),
                "127.0.0.1\tlocalhost\n::1\t\tlocalhost ip6-localhost ip6-loopback\n"
                        + "ff02::1\t\tip6-allnodes\nff02::2\t\tip6-allrouters\n");

        File machineId = new File(rootfs, "etc/machine-id");
        String id = readSmall(machineId).trim();
        if (id.isEmpty()) {
            id = randomHex(16);
            writeText(machineId, id + "\n");
        }
        File dbusId = new File(rootfs, "var/lib/dbus/machine-id");
        if (readSmall(dbusId).trim().isEmpty()) {
            writeText(dbusId, id + "\n");
        }

        // apt inside proot cannot use the "sanitize" sandbox user.
        writeText(new File(rootfs, "etc/apt/apt.conf.d/99freebuff-host"),
                "APT::Sandbox::User \"root\";\n");

        // /tmp must be world-writable for apt, X11 and the panel server (fake root uid 0).
        try {
            Os.chmod(new File(rootfs, "tmp").getAbsolutePath(), 0777);
        } catch (Exception ignored) {
            // Non-fatal.
        }
    }

    private static String buildResolvConf(Context context) {
        Set<String> servers = new LinkedHashSet<>();
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                Network network = cm.getActiveNetwork();
                if (network != null) {
                    LinkProperties lp = cm.getLinkProperties(network);
                    if (lp != null) {
                        for (InetAddress address : lp.getDnsServers()) {
                            if (address == null) continue;
                            String host = address.getHostAddress();
                            if (host == null) continue;
                            int scope = host.indexOf('%');
                            if (scope >= 0) host = host.substring(0, scope);
                            if (host.isEmpty()) continue;
                            if (host.startsWith("fe80:") || host.startsWith("FE80:")) continue;
                            servers.add(host);
                        }
                    }
                }
            }
        } catch (Exception ignored) {
            // Fall back to public resolvers below.
        }
        servers.add("8.8.8.8");
        servers.add("1.1.1.1");
        servers.add("2606:4700:4700::1111");
        StringBuilder sb = new StringBuilder("# Written by Freebuff Host\n");
        int count = 0;
        for (String server : servers) {
            if (count++ >= 6) break;
            sb.append("nameserver ").append(server).append('\n');
        }
        sb.append("options timeout:2 attempts:2\n");
        return sb.toString();
    }

    /** Builds the proot command line that starts the Node panel server inside Debian. */
    static ProcessBuilder serverProcessBuilder(Context context, AndroidBridge bridge, String versionName) {
        File filesDir = context.getFilesDir();
        File rootfs = new File(filesDir, "container/rootfs");
        File proot = new File(filesDir, "proot/proot");
        File loader = new File(filesDir, "proot/loader");
        File libDir = new File(filesDir, "proot/lib");
        File tmpDir = new File(filesDir, "proot/tmp");
        // proot's --link2symlink store. It must live inside the rootfs and be
        // bound to itself at the same path (see the bind below); the old
        // proot/l2s location stays bound too so links made by 2.0.x keep working.
        File legacyL2sDir = new File(filesDir, "proot/l2s");
        File l2sDir = new File(rootfs, ".l2s");
        if (!l2sDir.isDirectory()) {
            //noinspection ResultOfMethodCallIgnored
            l2sDir.mkdirs();
        }
        File appDir = new File(filesDir, "app");
        File stateDir = new File(filesDir, "state");
        File nodeFile = new File(filesDir, "node/node");

        List<String> cmd = new ArrayList<>();
        cmd.add(proot.getAbsolutePath());
        cmd.add("-L");
        cmd.add("--kernel-release=6.2.1");
        cmd.add("--link2symlink");
        cmd.add("--sysvipc");
        cmd.add("--kill-on-exit");
        cmd.add("--rootfs=" + rootfs.getAbsolutePath());
        cmd.add("--root-id");
        cmd.add("--cwd=/root");
        cmd.add("--bind=/dev");
        cmd.add("--bind=/dev/urandom:/dev/random");
        cmd.add("--bind=/proc");
        cmd.add("--bind=/proc/self/fd:/dev/fd");
        cmd.add("--bind=/sys");
        cmd.add("--bind=" + rootfs.getAbsolutePath() + "/proc/.loadavg:/proc/loadavg");
        cmd.add("--bind=" + rootfs.getAbsolutePath() + "/proc/.stat:/proc/stat");
        cmd.add("--bind=" + rootfs.getAbsolutePath() + "/proc/.uptime:/proc/uptime");
        cmd.add("--bind=" + rootfs.getAbsolutePath() + "/proc/.version:/proc/version");
        cmd.add("--bind=" + rootfs.getAbsolutePath() + "/proc/.vmstat:/proc/vmstat");
        cmd.add("--bind=" + rootfs.getAbsolutePath() + "/sys/.sysctl_entry_cap_last_cap:/proc/sys/kernel/cap_last_cap");
        cmd.add("--bind=" + rootfs.getAbsolutePath() + "/sys/.sysctl_inotify_max_user_watches:/proc/sys/fs/inotify/max_user_watches");
        cmd.add("--bind=" + rootfs.getAbsolutePath() + "/sys/.empty:/sys/fs/selinux");
        cmd.add("--bind=" + rootfs.getAbsolutePath() + "/tmp:/dev/shm");
        // Fake hard links are symlinks to an absolute host path under PROOT_L2S_DIR.
        // The guest must see that directory at the very same path, or tools like
        // dpkg fail ("error setting ownership of ... .dpkg-new: No such file or directory").
        cmd.add("--bind=" + l2sDir.getAbsolutePath() + ":" + l2sDir.getAbsolutePath());
        if (legacyL2sDir.isDirectory()) {
            cmd.add("--bind=" + legacyL2sDir.getAbsolutePath() + ":" + legacyL2sDir.getAbsolutePath());
        }
        cmd.add("--bind=" + appDir.getAbsolutePath() + ":/opt/freebuff-host");
        cmd.add("--bind=" + stateDir.getAbsolutePath() + ":/opt/freebuff-state");
        cmd.add("--bind=" + nodeFile.getAbsolutePath() + ":/opt/node/bin/node");
        if (new File("/storage").exists()) {
            cmd.add("--bind=/storage");
        }
        if (new File("/storage/emulated/0").exists()) {
            cmd.add("--bind=/storage/emulated/0:/sdcard");
        }
        cmd.add("/usr/bin/env");
        cmd.add("-i");
        cmd.add("HOME=/root");
        cmd.add("USER=root");
        cmd.add("LANG=C.UTF-8");
        cmd.add("PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/node/bin");
        cmd.add("TERM=xterm-256color");
        cmd.add("TMPDIR=/tmp");
        cmd.add("FBH_APP=1");
        cmd.add("FBH_APP_VERSION=" + versionName);
        cmd.add("FBH_SU_AVAILABLE=" + (hasSu() ? "1" : "0"));
        cmd.add("FBH_BRIDGE_URL=" + bridge.getUrl());
        cmd.add("FBH_BRIDGE_TOKEN=" + bridge.getToken());
        cmd.add("/opt/node/bin/node");
        cmd.add("/opt/freebuff-host/server.js");
        cmd.add("--host");
        cmd.add("127.0.0.1");

        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.directory(filesDir);
        Map<String, String> env = pb.environment();
        env.clear();
        env.put("PROOT_LOADER", loader.getAbsolutePath());
        env.put("PROOT_TMP_DIR", tmpDir.getAbsolutePath());
        env.put("PROOT_L2S_DIR", l2sDir.getAbsolutePath());
        env.put("LD_LIBRARY_PATH", libDir.getAbsolutePath());
        env.put("PATH", "/system/bin:/system/xbin:/sbin:/vendor/bin");
        env.put("HOME", filesDir.getAbsolutePath());
        copyEnv(env, "ANDROID_ROOT");
        copyEnv(env, "ANDROID_DATA");
        copyEnv(env, "ANDROID_ART_ROOT");
        copyEnv(env, "ANDROID_I18N_ROOT");
        copyEnv(env, "ANDROID_RUNTIME_ROOT");
        copyEnv(env, "ANDROID_TZDATA_ROOT");
        copyEnv(env, "BOOTCLASSPATH");
        return pb;
    }

    static boolean hasSu() {
        for (String path : SU_PATHS) {
            File f = new File(path);
            if (f.exists() && f.canExecute()) return true;
        }
        return false;
    }

    private static void copyEnv(Map<String, String> env, String key) {
        String value = System.getenv(key);
        if (value != null && !value.isEmpty()) env.put(key, value);
    }

    private static void checkCancel(BooleanSupplier cancelled) {
        if (cancelled != null && cancelled.getAsBoolean()) throw new Cancelled();
    }

    private static void copyAsset(AssetManager assets, String path, File dest, boolean executable, BooleanSupplier cancelled) throws IOException {
        File parent = dest.getParentFile();
        if (parent != null) mkdirs(parent);
        File tmp = new File(parent, dest.getName() + ".tmp");
        try (InputStream in = assets.open(path); OutputStream out = new BufferedOutputStream(new FileOutputStream(tmp), 65536)) {
            copyStream(in, out, cancelled);
        }
        if (dest.exists() && !dest.delete()) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new IOException("Cannot replace " + dest);
        }
        if (!tmp.renameTo(dest)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new IOException("Cannot write " + dest);
        }
        applyPerms(dest, executable);
    }

    private static void copyAssetTree(AssetManager assets, String assetPath, File dest, BooleanSupplier cancelled) throws IOException {
        String[] children = assets.list(assetPath);
        if (children == null || children.length == 0) {
            copyAsset(assets, assetPath, dest, false, cancelled);
            return;
        }
        mkdirs(dest);
        Arrays.sort(children);
        for (String child : children) {
            checkCancel(cancelled);
            copyAssetTree(assets, assetPath + "/" + child, new File(dest, child), cancelled);
        }
    }

    private static void copyStream(InputStream in, OutputStream out, BooleanSupplier cancelled) throws IOException {
        byte[] buf = new byte[65536];
        int n;
        int blocks = 0;
        while ((n = in.read(buf)) >= 0) {
            out.write(buf, 0, n);
            if ((++blocks & 0x3f) == 0) checkCancel(cancelled);
        }
    }

    static void applyPerms(File file, boolean executable) {
        //noinspection ResultOfMethodCallIgnored
        file.setReadable(true, true);
        //noinspection ResultOfMethodCallIgnored
        file.setWritable(true, true);
        if (executable) {
            //noinspection ResultOfMethodCallIgnored
            file.setExecutable(true, true);
        }
    }

    static String readSmall(File file) {
        if (!file.isFile() || file.length() > 4096) return "";
        try (InputStream in = new FileInputStream(file)) {
            byte[] data = new byte[(int) file.length()];
            int off = 0;
            while (off < data.length) {
                int n = in.read(data, off, data.length - off);
                if (n < 0) break;
                off += n;
            }
            return new String(data, 0, off, StandardCharsets.UTF_8);
        } catch (IOException e) {
            return "";
        }
    }

    static void writeSmall(File file, String text) throws IOException {
        writeText(file, text);
    }

    static void writeText(File file, String text) throws IOException {
        File parent = file.getParentFile();
        if (parent != null) mkdirs(parent);
        try (OutputStream out = new FileOutputStream(file, false)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    static void mkdirs(File dir) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) {
            throw new IOException("Cannot create folder " + dir);
        }
    }

    static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteTree(child);
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    private static String randomHex(int bytes) {
        byte[] data = new byte[bytes];
        new SecureRandom().nextBytes(data);
        StringBuilder sb = new StringBuilder(bytes * 2);
        for (byte b : data) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }
}
