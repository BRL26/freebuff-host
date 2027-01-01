package com.brl26.freebuffhost;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermission;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.EnumSet;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.zip.GZIPInputStream;

/**
 * Small tar.gz extractor for the bundled Debian root filesystem.
 *
 * Supports ustar, PAX extended headers (path/linkpath/size), GNU long names and
 * links, directories, regular files, symlinks and hard links (copied when the
 * filesystem does not allow links). It strips the top archive folder, skips
 * device entries and never writes outside the destination folder.
 *
 * Pure java.io / java.nio code so it can also be tested on a desktop JVM.
 */
public final class TarGzExtractor {
    public interface ProgressListener {
        void onProgress(int entries, String currentPath);
    }

    private static final int BLOCK = 512;

    private TarGzExtractor() {}

    public static int extractGz(InputStream gzIn, File destDir, int stripComponents, Collection<String> skipTopDirs, ProgressListener listener) throws IOException {
        try (GZIPInputStream gz = new GZIPInputStream(new BufferedInputStream(gzIn, 65536), 65536)) {
            return extract(gz, destDir, stripComponents, skipTopDirs, listener);
        }
    }

    public static int extract(InputStream in, File destDir, int stripComponents, Collection<String> skipTopDirs, ProgressListener listener) throws IOException {
        if (!destDir.isDirectory() && !destDir.mkdirs()) {
            throw new IOException("Cannot create folder " + destDir);
        }
        Path root = destDir.toPath().toAbsolutePath().normalize();
        Map<Path, Integer> dirModes = new LinkedHashMap<>();
        byte[] header = new byte[BLOCK];
        int count = 0;

        String paxPath = null;
        String paxLink = null;
        long paxSize = -1;
        String gnuName = null;
        String gnuLink = null;

        try (InputStream raw = in) {
            while (true) {
                if (!readBlock(raw, header)) {
                    break; // clean end of stream
                }
                if (isZero(header)) {
                    break; // end-of-archive marker
                }
                verifyChecksum(header);

                char type = (char) (header[156] & 0xff);
                if (type == 0) type = '0';
                long size = parseNumber(header, 124, 12);
                String name = readString(header, 0, 100);
                String link = readString(header, 157, 100);
                int mode = (int) parseNumber(header, 100, 8);
                String magic = readString(header, 257, 6);
                if (magic.startsWith("ustar")) {
                    String prefix = readString(header, 345, 155);
                    if (!prefix.isEmpty() && !name.startsWith("/")) {
                        name = prefix + "/" + name;
                    }
                }

                if (type == 'x' || type == 'X' || type == 'g') {
                    byte[] data = readData(raw, size);
                    if (type != 'g') {
                        Map<String, String> pax = parsePax(data);
                        if (pax.containsKey("path")) paxPath = pax.get("path");
                        if (pax.containsKey("linkpath")) paxLink = pax.get("linkpath");
                        if (pax.containsKey("size")) {
                            try {
                                paxSize = Long.parseLong(pax.get("size"));
                            } catch (NumberFormatException ignored) {
                                paxSize = -1;
                            }
                        }
                    }
                    continue;
                }
                if (type == 'L') {
                    gnuName = new String(readData(raw, size), StandardCharsets.UTF_8);
                    if (gnuName.endsWith("\0")) gnuName = gnuName.substring(0, gnuName.length() - 1);
                    continue;
                }
                if (type == 'K') {
                    gnuLink = new String(readData(raw, size), StandardCharsets.UTF_8);
                    if (gnuLink.endsWith("\0")) gnuLink = gnuLink.substring(0, gnuLink.length() - 1);
                    continue;
                }

                if (paxPath != null) name = paxPath;
                if (paxLink != null) link = paxLink;
                if (gnuName != null) name = gnuName;
                if (gnuLink != null) link = gnuLink;
                if (paxSize >= 0) size = paxSize;
                paxPath = null;
                paxLink = null;
                paxSize = -1;
                gnuName = null;
                gnuLink = null;

                String stripped = strip(name, stripComponents);
                boolean regular = type == '0' || type == '7';
                boolean skip = stripped == null || stripped.isEmpty();
                Path target = null;
                if (!skip) {
                    target = root.resolve(stripped).normalize();
                    if (target.equals(root) || !target.startsWith(root)) {
                        throw new IOException("Unsafe path in archive: " + name);
                    }
                    if (skipTopDirs != null) {
                        int slash = stripped.indexOf('/');
                        String top = slash < 0 ? stripped : stripped.substring(0, slash);
                        if (skipTopDirs.contains(top)) skip = true;
                    }
                }
                if (skip) {
                    skipFully(raw, regular ? size + padding(size) : 0);
                    continue;
                }

                if (type == '5') {
                    Files.createDirectories(target);
                    dirModes.put(target, mode);
                } else if (type == '2') {
                    Path parent = target.getParent();
                    if (parent != null) Files.createDirectories(parent);
                    deleteTarget(target);
                    try {
                        Files.createSymbolicLink(target, Paths.get(link));
                    } catch (UnsupportedOperationException | IOException e) {
                        // A symlink is not possible on this filesystem; leave a placeholder.
                        Files.write(target, link.getBytes(StandardCharsets.UTF_8));
                    }
                } else if (type == '1') {
                    String linkStripped = strip(link, stripComponents);
                    if (linkStripped != null && !linkStripped.isEmpty()) {
                        Path existing = root.resolve(linkStripped).normalize();
                        if (existing.startsWith(root) && Files.isRegularFile(existing, LinkOption.NOFOLLOW_LINKS)) {
                            Path parent = target.getParent();
                            if (parent != null) Files.createDirectories(parent);
                            deleteTarget(target);
                            try {
                                Files.createLink(target, existing);
                            } catch (Exception e) {
                                Files.copy(existing, target, StandardCopyOption.REPLACE_EXISTING);
                            }
                        }
                    }
                } else if (regular) {
                    Path parent = target.getParent();
                    if (parent != null) Files.createDirectories(parent);
                    deleteTarget(target);
                    try (OutputStream os = new BufferedOutputStream(
                            Files.newOutputStream(target, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE), 65536)) {
                        copyExact(raw, os, size);
                    }
                    skipFully(raw, padding(size));
                    applyFileMode(target, mode);
                } else {
                    // Device nodes, FIFOs and other special entries are not extracted.
                    skipFully(raw, size + padding(size));
                    continue;
                }
                count++;
                if (listener != null && (count % 20 == 0)) {
                    listener.onProgress(count, stripped);
                }
            }
        }

        // Directory modes are applied last so read-only folders do not block extraction.
        List<Path> dirs = new ArrayList<>(dirModes.keySet());
        dirs.sort((a, b) -> b.toString().length() - a.toString().length());
        for (Path dir : dirs) {
            if (Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)) {
                applyDirMode(dir, dirModes.get(dir));
            }
        }
        if (listener != null) listener.onProgress(count, "");
        return count;
    }

    private static String strip(String name, int components) {
        if (name == null) return null;
        String clean = name.replace('\\', '/');
        if (clean.startsWith("/")) return null;
        String[] parts = clean.split("/");
        List<String> kept = new ArrayList<>();
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part)) continue;
            if ("..".equals(part)) return null;
            kept.add(part);
        }
        if (kept.size() <= components) return null;
        StringBuilder sb = new StringBuilder();
        for (int i = components; i < kept.size(); i++) {
            if (sb.length() > 0) sb.append('/');
            sb.append(kept.get(i));
        }
        return sb.toString();
    }

    private static boolean readBlock(InputStream in, byte[] block) throws IOException {
        int off = 0;
        while (off < block.length) {
            int n = in.read(block, off, block.length - off);
            if (n < 0) {
                if (off == 0) return false;
                throw new IOException("Truncated archive.");
            }
            off += n;
        }
        return true;
    }

    private static boolean isZero(byte[] block) {
        for (byte b : block) {
            if (b != 0) return false;
        }
        return true;
    }

    private static void verifyChecksum(byte[] header) throws IOException {
        long stored = parseNumber(header, 148, 8);
        long unsigned = 0;
        long signed = 0;
        for (int i = 0; i < header.length; i++) {
            int v = (i >= 148 && i < 156) ? ' ' : (header[i] & 0xff);
            unsigned += v;
            signed += (i >= 148 && i < 156) ? ' ' : header[i];
        }
        if (stored != unsigned && stored != signed) {
            throw new IOException("Bad tar header checksum.");
        }
    }

    private static long parseNumber(byte[] buf, int off, int len) throws IOException {
        if ((buf[off] & 0x80) != 0) {
            // GNU base-256 (positive numbers only here)
            long value = 0;
            for (int i = off + 1; i < off + len; i++) {
                value = (value << 8) | (buf[i] & 0xffL);
            }
            return value;
        }
        int i = off;
        int end = off + len;
        while (i < end && (buf[i] == ' ' || buf[i] == 0)) i++;
        long value = 0;
        boolean any = false;
        while (i < end && buf[i] >= '0' && buf[i] <= '7') {
            value = (value << 3) | (buf[i] - '0');
            any = true;
            i++;
        }
        if (!any) {
            // All spaces/NULs: zero (size fields of non-regular entries are often blank).
            for (int j = off; j < end; j++) {
                if (buf[j] != 0 && buf[j] != ' ') {
                    throw new IOException("Invalid number in tar header.");
                }
            }
            return 0;
        }
        return value;
    }

    private static String readString(byte[] buf, int off, int len) {
        int end = off;
        int limit = off + len;
        while (end < limit && buf[end] != 0) end++;
        return new String(buf, off, end - off, StandardCharsets.UTF_8);
    }

    private static long padding(long size) {
        long rem = size % BLOCK;
        return rem == 0 ? 0 : BLOCK - rem;
    }

    private static byte[] readData(InputStream in, long size) throws IOException {
        if (size < 0 || size > 16L * 1024 * 1024) {
            throw new IOException("Unsupported tar metadata size: " + size);
        }
        byte[] data = new byte[(int) size];
        int off = 0;
        while (off < data.length) {
            int n = in.read(data, off, data.length - off);
            if (n < 0) throw new IOException("Truncated archive.");
            off += n;
        }
        skipFully(in, padding(size));
        return data;
    }

    private static Map<String, String> parsePax(byte[] data) {
        Map<String, String> out = new HashMap<>();
        int pos = 0;
        while (pos < data.length) {
            int sp = pos;
            while (sp < data.length && data[sp] != ' ') sp++;
            if (sp >= data.length) break;
            int len;
            try {
                len = Integer.parseInt(new String(data, pos, sp - pos, StandardCharsets.US_ASCII));
            } catch (NumberFormatException e) {
                break;
            }
            if (len <= 0 || pos + len > data.length) break;
            int recEnd = pos + len;
            int eq = sp + 1;
            while (eq < recEnd && data[eq] != '=') eq++;
            if (eq < recEnd) {
                String key = new String(data, sp + 1, eq - (sp + 1), StandardCharsets.UTF_8);
                int valEnd = recEnd;
                if (valEnd > eq + 1 && data[valEnd - 1] == '\n') valEnd--;
                String value = new String(data, eq + 1, valEnd - (eq + 1), StandardCharsets.UTF_8);
                out.put(key, value);
            }
            pos = recEnd;
        }
        return out;
    }

    private static void copyExact(InputStream in, OutputStream out, long size) throws IOException {
        byte[] buf = new byte[65536];
        long left = size;
        while (left > 0) {
            int want = (int) Math.min(buf.length, left);
            int n = in.read(buf, 0, want);
            if (n < 0) throw new IOException("Truncated archive.");
            out.write(buf, 0, n);
            left -= n;
        }
    }

    private static void skipFully(InputStream in, long count) throws IOException {
        long left = count;
        byte[] buf = new byte[8192];
        while (left > 0) {
            int n = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (n < 0) throw new IOException("Truncated archive.");
            left -= n;
        }
    }

    private static void deleteTarget(Path target) throws IOException {
        if (Files.exists(target, LinkOption.NOFOLLOW_LINKS)) {
            Files.delete(target);
        }
    }

    private static Set<PosixFilePermission> perms(int mode) {
        Set<PosixFilePermission> set = EnumSet.noneOf(PosixFilePermission.class);
        if ((mode & 0400) != 0) set.add(PosixFilePermission.OWNER_READ);
        if ((mode & 0200) != 0) set.add(PosixFilePermission.OWNER_WRITE);
        if ((mode & 0100) != 0) set.add(PosixFilePermission.OWNER_EXECUTE);
        if ((mode & 0040) != 0) set.add(PosixFilePermission.GROUP_READ);
        if ((mode & 0020) != 0) set.add(PosixFilePermission.GROUP_WRITE);
        if ((mode & 0010) != 0) set.add(PosixFilePermission.GROUP_EXECUTE);
        if ((mode & 0004) != 0) set.add(PosixFilePermission.OTHERS_READ);
        if ((mode & 0002) != 0) set.add(PosixFilePermission.OTHERS_WRITE);
        if ((mode & 0001) != 0) set.add(PosixFilePermission.OTHERS_EXECUTE);
        return set;
    }

    private static void applyFileMode(Path file, int tarMode) {
        int mode = (tarMode & 0777) | 0600;
        if ((tarMode & 0111) != 0) mode |= 0100;
        try {
            Files.setPosixFilePermissions(file, perms(mode));
        } catch (Exception e) {
            try {
                File f = file.toFile();
                f.setReadable(true, true);
                f.setWritable(true, true);
                if ((mode & 0100) != 0) f.setExecutable(true, true);
            } catch (Exception ignored) {
                // Best effort only.
            }
        }
    }

    private static void applyDirMode(Path dir, int tarMode) {
        int mode = (tarMode & 0777) | 0700;
        try {
            Files.setPosixFilePermissions(dir, perms(mode));
        } catch (Exception e) {
            try {
                File f = dir.toFile();
                f.setReadable(true, false);
                f.setWritable(true, true);
                f.setExecutable(true, false);
            } catch (Exception ignored) {
                // Best effort only.
            }
        }
    }
}
