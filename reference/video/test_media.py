"""Offline: python -I -B video/test_media.py"""
import base64
import io
import sys
import tempfile
import unittest
import wave
from fractions import Fraction
from pathlib import Path

root = Path(__file__).resolve().parent
sys.path[:0] = [str(root/".packages"),str(root)]
import av
from PIL import Image
from media import Video, Limit


class Media(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / "测试.mkv"
        with av.open(str(path), "w") as c:
            s = c.add_stream("ffv1", rate=10)
            s.cctx.width, s.cctx.height = 64, 32
            s.cctx.pix_fmt = "yuv420p"
            audio = c.add_stream("pcm_s16le", rate=24000)
            audio.cctx.layout = "mono"
            for pts in [0,1,3,4,8,9]:
                im = Image.new("RGB",(64,32),"red")
                im.paste("blue",(32,0,64,32))
                f = av.VideoFrame.from_image(im)
                f.pts, f.time_base = pts, Fraction(1,10)
                c.mux(s.encode(f))
            c.mux(s.encode())
            a = av.AudioFrame(format="s16",layout="mono",samples=24000)
            a.sample_rate, a.pts, a.time_base = 24000,0,Fraction(1,24000)
            a.planes[0].update(bytes(12000)+b"\x11\x11"*12000+bytes(12000))
            c.mux(audio.encode(a))
            c.mux(audio.encode())
        self.video = Video(path)

    def test_project_approval_scope(self):
        import server
        from unittest.mock import patch
        path = self.video.path
        root = path.parent / "project"
        sub = root / "nested"
        sub.mkdir(parents=True)
        inside = sub / path.name
        inside.write_bytes(path.read_bytes())
        def call(file, name="attach_project_video", **extra):
            return server.dispatch("tools/call", dict(name=name, arguments=dict(path=str(file), **extra)))
        with patch.object(server,"PROJECT",root), patch.object(server,"STATE",path.parent/"state"):
            self.assertTrue(call(path)["isError"])
            self.assertTrue(call(path, project=False)["isError"])
            self.assertTrue(call(root/".."/path.name)["isError"])
            self.assertTrue(call(Path(str(root)+"-other")/path.name)["isError"])
            self.assertTrue(call(Path("relative.mp4"))["isError"])
            self.assertEqual([t["name"] for t in server.dispatch("tools/list",{})["tools"]],["attach_project_video"])
            with self.assertRaises(ValueError):
                call(path,"attach_video")
            self.assertTrue(call(inside, workspace=str(path.parent))["isError"])
            marker = call(inside)["content"][0]["text"]
            key = marker.split(":")[1].split()[0]
            with patch.object(server,"PROJECT",path.parent):
                self.assertEqual(server.decode(key,{"type":"video_metadata_call"}),self.video.meta)
                self.assertNotIn("isError",call(path))
            with self.assertRaises(server.OutsideProject):
                server.project_file(inside, Path(inside.anchor))
            link = root / "link.mkv"
            link.hardlink_to(inside)
            self.assertTrue(call(link)["isError"])
            with self.assertRaises(server.OutsideProject):
                server.decode(key,{"type":"video_metadata_call"})

    def test_vfr_crop_resize(self):
        frames = self.video.frames(.15,.9,dict(fps=10,crop=dict(x=32,y=0,width=32,height=32),
                                                size=dict(width=20,height=10)))
        self.assertEqual([f["timestamp_seconds"] for f in frames],[.3,.4,.8])
        im = Image.open(io.BytesIO(base64.b64decode(frames[0]["image_url"].split(",")[1])))
        self.assertEqual(im.size,(20,10))
        self.assertGreater(im.getpixel((10,5))[2],240)

    def test_audio(self):
        wav = self.video.audio(.125,.875)
        with wave.open(io.BytesIO(base64.b64decode(wav["audio_url"].split(",")[1]))) as f:
            self.assertEqual(f.getnframes(),18000)
            self.assertEqual(f.readframes(18000), bytes(6000)+b"\x11\x11"*12000+bytes(6000))

    def test_long_read_and_bytes(self):
        path = self.video.path.with_name("long.mkv")
        with av.open(str(path), "w") as c:
            stream = c.add_stream("ffv1", rate=30)
            stream.cctx.width, stream.cctx.height = 64, 32
            stream.cctx.pix_fmt = "yuv420p"
            im = Image.new("RGB", (64, 32), "blue")
            for _ in range(540):
                c.mux(stream.encode(av.VideoFrame.from_image(im)))
            c.mux(stream.encode())
        frames = Video(path).read(dict(start_seconds=0,end_seconds=18,
                                       modalities=["frames"],frames=dict(fps=30)))["frames"]
        self.assertEqual(len(frames),540)
        self.assertAlmostEqual(frames[-1]["timestamp_seconds"],539/30,places=3)
        with self.assertRaisesRegex(Limit, "byte budget"):
            self.video.frames(0,1,dict(fps=10),budget=20)
        from unittest.mock import patch
        with patch("media.MEDIA_BYTES", 65000), self.assertRaisesRegex(Limit,"byte budget"):
            self.video.read(dict(start_seconds=0,end_seconds=1,modalities=["frames","audio"],frames=dict(fps=10)))

    def test_limits(self):
        for fps in [0,-1,float("inf"),float("nan"),True]:
            with self.assertRaises(Limit):
                self.video.frames(0,1,dict(fps=fps))
        with self.assertRaises(Limit):
            self.video.audio(0,.01)
        with self.assertRaises(Limit):
            self.video.frames(0,1,dict(fps=1,crop=dict(x=60,y=0,width=10,height=10)))
        with self.assertRaises(Limit):
            self.video.read(dict(start_seconds=1,end_seconds=0,modalities=["audio"]))


if __name__=="__main__":
    unittest.main()
