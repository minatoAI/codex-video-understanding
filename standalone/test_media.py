"""Offline: python -I -B standalone/test_media.py"""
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
        def call(file, name="analyze_video", **extra):
            return server.dispatch("tools/call", dict(name=name, arguments=dict(path=str(file), question="inspect", **extra)))
        with patch.object(server,"PROJECT",root), patch.object(server.Session,"ask",return_value=dict(answer="ok")):
            self.assertTrue(call(path)["isError"])
            self.assertTrue(call(path, project=False)["isError"])
            self.assertTrue(call(root/".."/path.name)["isError"])
            self.assertTrue(call(Path(str(root)+"-other")/path.name)["isError"])
            self.assertTrue(call(Path("relative.mp4"))["isError"])
            self.assertEqual([t["name"] for t in server.dispatch("tools/list",{})["tools"]],["analyze_video","ask_video"])
            self.assertTrue(call(path,"attach_video")["isError"])
            self.assertTrue(call(inside, workspace=str(path.parent))["isError"])
            import json
            key = json.loads(call(inside)["content"][0]["text"])["session_id"]
            self.addCleanup(server.sessions.clear)
            with self.assertRaises(server.OutsideProject):
                server.project_file(inside, Path(inside.anchor))
            link = root / "link.mkv"
            link.hardlink_to(inside)
            self.assertTrue(call(link)["isError"])
            with self.assertRaises(server.OutsideProject):
                server.sessions[key].verify()

    def test_endpoint(self):
        import json
        import os
        import time
        import server
        from unittest.mock import patch
        env = dict(VIDEO_MODEL="fixture", VIDEO_API_KEY="fixture", VIDEO_BASE_URL="http://127.0.0.1:9000/v1/")
        with patch.dict(os.environ, env), patch.object(server.http.client, "HTTPConnection") as http:
            conn = http.return_value
            res = conn.getresponse.return_value
            res.status = 200
            res.__iter__.return_value = [b'data: {"type":"response.completed","response":{"output":[]}}']
            self.assertEqual(server.post([], "thread", time.monotonic()+10), [])
            http.assert_called_once()
            method, path, data, headers = conn.request.call_args.args
            self.assertEqual((method, path), ("POST", "/v1/responses"))
            self.assertEqual(json.loads(data)["tools"], [dict(type="video_read", execution="client")])
            self.assertEqual(json.loads(data)["model"], "fixture")
            self.assertEqual(headers["thread-id"], "thread")
            os.environ["VIDEO_BASE_URL"] = "http://example.invalid/v1"
            with self.assertRaises(server.Failure):
                server.post([], "thread", time.monotonic()+10)
            http.assert_called_once()

    def test_history(self):
        import server
        from unittest.mock import patch
        with patch.object(server,"PROJECT",self.video.path.parent), patch.object(server,"post") as post:
            session = server.Session(self.video.path)
            call = dict(type="video_metadata_call", execution="client", video_id="clip", call_id="a")
            reasoning = dict(type="reasoning",encrypted_content="opaque")
            answer = dict(type="message",content=[dict(type="output_text",text="ok")])
            with patch.object(server,"post",return_value=[answer]), self.assertRaises(server.Failure):
                session.ask("no observations")
            self.assertEqual(session.history,[])
            read = dict(call, type="video_read_call", call_id="r", start_seconds=0, end_seconds=1,
                        modalities=["audio"])
            post.side_effect = [[reasoning,call,read],[answer],[call],[dict(call,video_id="other",call_id="b")],[answer]]
            session.ask("first")
            self.assertIn(reasoning,session.history)
            self.assertEqual(session.history[4]["output"],self.video.meta)
            for question in ("duplicate","wrong video"):
                with self.assertRaises(server.Failure):
                    session.ask(question)
            session.ask("next")
            self.assertEqual([i["content"][-1]["text"] for i in session.history if i.get("role")=="user"],["first","next"])
            self.assertRaises(server.Failure,server.run,"ask_video",dict(session_id="bad",question="test"))

    def test_vfr_crop_resize(self):
        frames = self.video.frames(.15,.9,dict(fps=10,crop=dict(x=32,y=0,width=32,height=32),
                                                size=dict(width=20,height=10)))
        self.assertEqual([f["timestamp_seconds"] for f in frames],[.3,.4,.8])
        im = Image.open(io.BytesIO(base64.b64decode(frames[0]["image_url"].split(",")[1])))
        self.assertEqual(im.size,(20,10))
        self.assertGreater(im.getpixel((10,5))[2],240)

    def test_fractional_frame_boundaries(self):
        import json
        for rate in (Fraction(30), Fraction(30000,1001)):
            path = self.video.path.with_name(f"fractional-{rate.numerator}.mp4")
            with av.open(str(path), "w") as c:
                s = c.add_stream("mpeg4", rate=rate)
                s.cctx.width, s.cctx.height = 64, 32
                s.cctx.pix_fmt = "yuv420p"
                for pts in range(12):
                    f = av.VideoFrame.from_image(Image.new("RGB",(64,32),"blue"))
                    f.pts, f.time_base = pts, 1/rate
                    c.mux(s.encode(f))
                c.mux(s.encode())
            video = Video(path)
            # A final frame just inside the exclusive end can round up to it.
            end = round(float((2 if rate == 30 else 1)/rate),9)
            tail = video.frames(0,end,dict(fps=60))
            self.assertEqual(len(tail),3 if rate == 30 else 2)
            self.assertLess(tail[-1]["timestamp_seconds"],end)
            for i in (1,2):
                start = float(i/rate)
                end = float((i+3)/rate)+1e-10
                with self.subTest(rate=rate, start=start):
                    result = video.read(dict(start_seconds=start,end_seconds=end,
                        frames=dict(fps=float(rate)),modalities=["frames"]))
                    frames = json.loads(json.dumps(result))["frames"]
                    times = [f["timestamp_seconds"] for f in frames]
                    self.assertEqual(len(times),3)
                    self.assertEqual(times,sorted(set(times)))
                    self.assertTrue(all(start <= t < end for t in times),times)
                    for frame in frames:
                        prefix, data = frame["image_url"].split(",",1)
                        self.assertEqual(prefix,"data:image/jpeg;base64")
                        with Image.open(io.BytesIO(base64.b64decode(data,validate=True))) as im:
                            im.load()
                            self.assertEqual(im.format,"JPEG")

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
