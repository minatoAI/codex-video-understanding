"""Bounded local decoder. No filenames or decoder diagnostics in protocol errors."""
import base64
import io
import json
import math
import wave
from pathlib import Path

import av
from av.stream import Disposition

MIB = 1 << 20
# Shared with bridge/video.ts. Leave space below the 110 MiB child stdout cap.
MEDIA_BYTES = 108*MIB
RATE = 24000


class Limit(ValueError):
    pass


def number(v, low=0):
    if type(v) not in (int, float) or not math.isfinite(v) or v < low:
        raise Limit("Invalid numeric field.")
    return v


def integer(v, low=1):
    if type(v) is not int or v < low:
        raise Limit("Invalid pixel coordinates.")
    return v


def local_path(raw):
    p = Path(raw)
    if not p.is_absolute() or p.drive.startswith("\\\\") or ":" in p.as_posix()[2:]:
        raise Limit("Use an absolute local video path.")
    p = p.resolve(strict=True)
    if p.drive.startswith("\\\\") or not p.is_file() or p.suffix.lower() not in {
        ".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".ts", ".mts", ".m2ts", ".flv", ".mpg", ".mpeg"
    }:
        raise Limit("Unsupported local video file.")
    return p


def url(mime, blob):
    if len(blob) > 50*MIB or not blob:
        raise Limit("Media item too large or empty. Request a smaller read.")
    return "data:" + mime + ";base64," + base64.b64encode(blob).decode("ascii")


def geometry(f, width, height):
    crop = f.get("crop") or dict(x=0, y=0, width=width, height=height)
    x, y = integer(crop["x"], 0), integer(crop["y"], 0)
    w, h = integer(crop["width"]), integer(crop["height"])
    if x+w > width or y+h > height:
        raise Limit("Crop exceeds source dimensions.")
    size = f.get("size") or dict(width=w, height=h)
    shape = integer(size["width"]), integer(size["height"])
    if max(shape) > 16384 or math.prod(shape) > 16777216:
        raise Limit("Request smaller frame dimensions.")
    return (x, y, x+w, y+h), shape


class Video:
    def __init__(self, path):
        self.path = local_path(path)
        self.identity = self.stat()
        with self.open() as c:
            videos = [v for v in c.streams.video if not v.disposition & Disposition.attached_pic]
            def preferred(streams):
                return next((v for v in streams if v.disposition & Disposition.default), streams[0])
            s = preferred(videos)
            self.vi = s.index
            self.ai = preferred(c.streams.audio).index if c.streams.audio else None
            rate = float(s.average_rate or s.guessed_rate or 0)
            self.origin = (c.start_time or 0) / av.time_base
            duration = c.duration / av.time_base if c.duration else float(s.duration*s.time_base)
            if not 0 < duration < math.inf or not 0 < rate < math.inf:
                raise Limit("Missing duration or frame rate.")
            first = next(c.decode(s))
            w, h = first.width, first.height
            self.rotation = first.rotation % 360
            if self.rotation % 90:
                raise Limit("Unsupported display rotation.")
            w = max(1, round(w * (s.sample_aspect_ratio or 1)))
            if w*h > 48000000:
                raise Limit("Source dimensions too large.")
            self.display = (w,h)
            if self.rotation % 180:
                w, h = h, w
            self.meta = dict(width=w, height=h, source_fps=rate,
                             duration_seconds=duration, has_audio=bool(c.streams.audio))

    def stat(self):
        st = self.path.stat()
        return st.st_ino, st.st_size, st.st_mtime_ns

    def open(self):
        if self.stat() != self.identity:
            raise Limit("Source changed during read.")
        # Only allow self-contained containers. No playlists or nested network URLs.
        return av.open(str(self.path), options={"protocol_whitelist": "file",
            "format_whitelist": "mov,matroska,avi,mpegts,mpeg,flv", "enable_drefs": "0"})

    def seek(self, c, start):
        if start > 0:
            c.seek(int((self.origin+start)*av.time_base), backward=True)

    def frames(self, a, b, opts, budget=MEDIA_BYTES):
        fps = number(opts["fps"])
        if not fps or not math.isfinite((b-a)*fps):
            raise Limit("Request a finite positive frame rate.")
        box, shape = geometry(opts, self.meta["width"], self.meta["height"])
        result, n, total = [], 0, 0
        with self.open() as c:
            self.seek(c, a)
            stream = c.streams[self.vi]
            last = -1
            for frame in c.decode(stream):
                if frame.pts is None:
                    raise Limit("Missing frame timestamp.")
                t = float(frame.pts*frame.time_base)-self.origin
                if t >= b or a+n/fps >= b-1e-9:
                    break
                if t < a or t <= last or t+float(stream.time_base)/2 < a+n/fps:
                    continue
                # Keep historical replay digests stable unless rounding moves
                # a valid PTS outside [a,b) or breaks strict ordering.
                stamp = round(t, 9)
                if not a <= stamp < b or (result and stamp <= result[-1]["timestamp_seconds"]):
                    stamp = t
                total += self.append(result, stamp, frame, box, shape)
                if total > budget:
                    raise Limit("Local media byte budget exceeded. Reduce interval, fps or dimensions.")
                last = t
                n = max(n+1, math.floor((t-a)*fps)+1)
                if n/fps+a-t > 5 and n/fps+a < b:
                    self.seek(c, a+n/fps-0.5)
        return result

    def append(self, out, t, frame, box, shape):
        if out and out[-1]["timestamp_seconds"] >= t:
            return 0
        im = frame.to_image()
        if im.size != self.display:
            im = im.resize(self.display)
        if self.rotation:
            im = im.rotate(self.rotation, expand=True)
        im = im.crop(box)
        if im.size != shape:
            im = im.resize(shape)
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=90)
        data = url("image/jpeg", buf.getvalue())
        out.append(dict(timestamp_seconds=t, image_url=data))
        return len(json.dumps(out[-1], separators=(",",":"))) + 1

    def audio(self, a, b):
        length = round((b-a)*RATE)
        if length < 300 or 22+4*math.ceil((44+length*2)/3) > 50*MIB:
            raise Limit("Audio must be at least 12.5 ms and fit a 50 MiB data URL.")
        data = bytearray(2*length)
        with self.open() as c:
            self.seek(c, max(0, a-1))
            resample = av.AudioResampler(format="s16", layout="mono", rate=RATE)
            def insert(f):
                if f.pts is None:
                    return
                i = round((float(f.pts*f.time_base)-self.origin-a)*RATE)
                lo, hi = max(i, 0), min(length, i+f.samples)
                if hi > lo:
                    data[2*lo:2*hi] = bytes(f.planes[0])[2*(lo-i):2*(hi-i)]
            for frame in c.decode(c.streams[self.ai]):
                if frame.pts is not None and float(frame.pts*frame.time_base)-self.origin >= b+0.1:
                    break
                for f in resample.resample(frame):
                    insert(f)
            for f in resample.resample(None):
                insert(f)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wav:
            wav.setparams((1, 2, RATE, 0, "NONE", "NONE"))
            wav.writeframes(data)
        return dict(start_seconds=a, audio_url=url("audio/wav", buf.getvalue()))

    def read(self, call):
        a = number(call["start_seconds"])
        b = min(number(call["end_seconds"]), self.meta["duration_seconds"])
        mods = call["modalities"]
        if not isinstance(mods, list) or not mods or set(mods)-{"frames", "audio"} or a >= b:
            raise Limit("Invalid interval or modalities.")
        out = {}
        if "audio" in mods and self.meta["has_audio"]:
            out["audio"] = self.audio(a, b)
        if "frames" in mods:
            # Compact JSON is ASCII. The last frame also reserves a comma.
            overhead = len(json.dumps(dict(out, frames=[]), separators=(",",":")))
            frames = self.frames(a, b, call["frames"], MEDIA_BYTES - overhead)
            if not frames:
                raise Limit("No frame in interval. Try a wider window.")
            out = {"frames": frames, **out}  # Preserve replay digest field order.
        if not out:
            raise Limit("Requested media unavailable. Check the interval and audio track.")
        return out
