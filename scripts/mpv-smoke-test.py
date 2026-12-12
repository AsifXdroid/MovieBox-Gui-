#!/usr/bin/env python3
"""Headless smoke test for the bundled mpv + JSON IPC path.

Proves, against the REAL mpv binary that ships in the AppImage/exe:
  * a dual-audio (hin+eng) MKV loads and plays (time-pos advances)
  * track-list reports both audio tracks with their languages
  * Hindi is auto-selected (--alang=hin,hi,eng,en, as the app passes)
  * aid switching to English and back to Hindi works live
  * volume up/down changes the volume property
  * pause + seek work, duration is known
  * optionally: the same file plays over local HTTP with Range
    requests (the shape of the torrent local-server stream), and a
    screenshot/frame capture produces a non-empty image.

Usage:
  mpv-smoke-test.py --mpv /path/to/mpv [--workdir DIR] [--http]
                    [--screenshot] [--ld-library-path DIR]

Exits non-zero on the first failed assertion. Needs ffmpeg to
generate the dual-audio test file.
"""

import argparse
import http.server
import json
import os
import socket
import subprocess
import sys
import threading
import time

FAILURES = []


def check(name, ok, detail=""):
    status = "PASS" if ok else "FAIL"
    print(f"[{status}] {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        FAILURES.append(name)
    return ok


def make_test_file(path):
    """8s testsrc video + hin sine + eng sine + eng subtitle, in MKV."""
    sub = path + ".srt"
    with open(sub, "w") as f:
        f.write("1\n00:00:00,500 --> 00:00:07,500\nSmoke test subtitle\n")
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=8",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=8",
        "-f", "lavfi", "-i", "sine=frequency=880:duration=8",
        "-i", sub,
        "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s",
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-c:s", "srt",
        "-metadata:s:a:0", "language=hin", "-metadata:s:a:0", "title=Hindi",
        "-metadata:s:a:1", "language=eng", "-metadata:s:a:1", "title=English",
        "-metadata:s:s:0", "language=eng",
        path,
    ]
    subprocess.run(cmd, check=True)


class RangeHandler(http.server.BaseHTTPRequestHandler):
    file_path = None
    saw_range = False

    def log_message(self, *args):
        pass

    def do_GET(self):
        size = os.path.getsize(self.file_path)
        start, end = 0, size - 1
        range_header = self.headers.get("Range")
        if range_header and range_header.startswith("bytes="):
            RangeHandler.saw_range = True
            spec = range_header[6:].split(",")[0]
            lo, _, hi = spec.partition("-")
            if lo:
                start = int(lo)
            if hi:
                end = min(int(hi), size - 1)
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            self.send_response(200)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Type", "video/x-matroska")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        with open(self.file_path, "rb") as f:
            f.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                chunk = f.read(min(65536, remaining))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    break
                remaining -= len(chunk)


class MpvIpc:
    def __init__(self, endpoint):
        self.endpoint = endpoint
        self.seq = 0

    def command(self, *args):
        self.seq += 1
        rid = self.seq
        payload = json.dumps({"command": list(args), "request_id": rid}) + "\n"
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(5)
            sock.connect(self.endpoint)
            sock.sendall(payload.encode())
            buf = b""
            while True:
                chunk = sock.recv(65536)
                if not chunk:
                    raise RuntimeError("mpv IPC closed without reply")
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if not line.strip():
                        continue
                    msg = json.loads(line)
                    if msg.get("request_id") == rid:
                        if msg.get("error") != "success":
                            raise RuntimeError(f"mpv IPC error: {msg.get('error')}")
                        return msg.get("data")

    def get(self, prop):
        return self.command("get_property", prop)

    def set(self, prop, value):
        return self.command("set_property", prop, value)


def wait_for(predicate, timeout=10.0, interval=0.2):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            last = predicate()
            if last:
                return last
        except Exception:
            pass
        time.sleep(interval)
    return last


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mpv", required=True)
    ap.add_argument("--workdir", default="/tmp/moviebox-mpv-smoke")
    ap.add_argument("--http", action="store_true", help="also test HTTP+Range playback")
    ap.add_argument("--screenshot", action="store_true", help="require a non-empty screenshot")
    ap.add_argument("--ld-library-path", default=None)
    ap.add_argument("--vo", default="null", help="mpv video output (gpu under xvfb for screenshots)")
    args = ap.parse_args()

    os.makedirs(args.workdir, exist_ok=True)
    test_file = os.path.join(args.workdir, "dual-audio.mkv")
    if not os.path.exists(test_file):
        make_test_file(test_file)
    print(f"test file: {test_file} ({os.path.getsize(test_file)} bytes)")

    env0 = dict(os.environ)
    if args.ld_library_path:
        env0["LD_LIBRARY_PATH"] = args.ld_library_path + ":" + env0.get("LD_LIBRARY_PATH", "")
    version = subprocess.run([args.mpv, "--version"], capture_output=True, text=True, env=env0)
    print("mpv:", (version.stdout or version.stderr).splitlines()[0] if (version.stdout or version.stderr) else "?")

    endpoint = os.path.join(args.workdir, "mpv.sock")
    if os.path.exists(endpoint):
        os.unlink(endpoint)
    env = dict(os.environ)
    if args.ld_library_path:
        env["LD_LIBRARY_PATH"] = args.ld_library_path + ":" + env.get("LD_LIBRARY_PATH", "")

    proc = subprocess.Popen(
        [
            args.mpv,
            f"--vo={args.vo}", "--ao=null",
            "--no-config", "--idle=yes",
            "--alang=hin,hi,eng,en",
            f"--input-ipc-server={endpoint}",
            test_file,
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        ipc = MpvIpc(endpoint)
        ready = wait_for(lambda: os.path.exists(endpoint) and ipc.get("duration"))
        if not check("mpv starts + IPC + duration known", bool(ready), f"duration={ready}"):
            return 1

        tracks = ipc.get("track-list")
        audio = [t for t in tracks if t.get("type") == "audio"]
        subs = [t for t in tracks if t.get("type") == "sub"]
        langs = sorted(t.get("lang") for t in audio)
        check("track-list has hin+eng audio", langs == ["eng", "hin"], f"langs={langs}")
        check("track-list has subtitle track", len(subs) >= 1, f"subs={len(subs)}")

        hin = next(t for t in audio if t.get("lang") == "hin")
        eng = next(t for t in audio if t.get("lang") == "eng")
        check("Hindi auto-selected via alang", hin.get("selected") is True,
              f"aid={ipc.get('aid')} hin_id={hin['id']}")

        pos1 = wait_for(lambda: ipc.get("time-pos") or None)
        time.sleep(1.2)
        pos2 = ipc.get("time-pos")
        check("playback advances (time-pos)", pos2 > (pos1 or 0),
              f"{pos1} -> {pos2}")

        ipc.set("aid", eng["id"])
        check("aid switch to English", ipc.get("aid") == eng["id"])
        ipc.set("aid", hin["id"])
        check("aid switch back to Hindi", ipc.get("aid") == hin["id"])

        if subs:
            ipc.set("sid", subs[0]["id"])
            check("sid switch to subtitle", ipc.get("sid") == subs[0]["id"])
            ipc.set("sid", "no")
            check("sid off", ipc.get("sid") in (False, "no", None))

        vol0 = ipc.get("volume")
        ipc.set("volume", vol0 + 20)
        check("volume up", abs(ipc.get("volume") - (vol0 + 20)) < 0.5,
              f"{vol0} -> {ipc.get('volume')}")
        ipc.set("volume", vol0)
        check("volume down/restore", abs(ipc.get("volume") - vol0) < 0.5)

        ipc.set("pause", True)
        paused_pos = ipc.get("time-pos")
        time.sleep(0.8)
        check("pause holds position",
              ipc.get("pause") is True and abs(ipc.get("time-pos") - paused_pos) < 0.3,
              f"pos={paused_pos}")
        ipc.command("seek", 2, "relative")
        seeked = wait_for(lambda: ipc.get("time-pos") > paused_pos + 1.5)
        check("seek +2s while paused", bool(seeked), f"pos={ipc.get('time-pos')}")
        ipc.set("pause", False)

        if args.screenshot:
            shot = os.path.join(args.workdir, "frame.png")
            try:
                ipc.command("screenshot-to-file", shot, "video")
                ok = os.path.exists(shot) and os.path.getsize(shot) > 0
                check("screenshot non-empty", ok,
                      f"{os.path.getsize(shot) if os.path.exists(shot) else 0} bytes")
            except Exception as e:
                check("screenshot non-empty", False, str(e))

        if args.http:
            RangeHandler.file_path = test_file
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RangeHandler)
            port = server.server_address[1]
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                ipc.command("loadfile", f"http://127.0.0.1:{port}/dual-audio.mkv")
                dur = wait_for(lambda: ipc.get("duration"))
                check("HTTP stream loads (duration known)", bool(dur), f"duration={dur}")
                ipc.set("pause", False)
                p1 = wait_for(lambda: ipc.get("time-pos") or None)
                time.sleep(1.0)
                p2 = ipc.get("time-pos")
                check("HTTP stream plays (time-pos advances)", p2 > (p1 or 0),
                      f"{p1} -> {p2}")
                ipc.command("seek", 5, "absolute")
                seeked = wait_for(lambda: ipc.get("time-pos") > 4.5)
                check("HTTP seek works", bool(seeked), f"pos={ipc.get('time-pos')}")
                check("server saw Range requests", RangeHandler.saw_range)
                tracks2 = ipc.get("track-list")
                langs2 = sorted(t.get("lang") for t in tracks2 if t.get("type") == "audio")
                check("HTTP track-list hin+eng", langs2 == ["eng", "hin"], f"{langs2}")
            finally:
                server.shutdown()

        ipc.command("quit")
    finally:
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()

    if FAILURES:
        print(f"\nSMOKE TEST FAILED: {FAILURES}")
        return 1
    print("\nSMOKE TEST PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
