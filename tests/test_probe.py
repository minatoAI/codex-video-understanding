"""Loopback Responses server. Infer expected answer only from returned PNG/WAV bytes."""
import sys, threading, unittest
from pathlib import Path
from http.server import BaseHTTPRequestHandler, HTTPServer
import base64, json, io, wave, zlib
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"skills/codex-video-check/scripts"))
import probe


def answer(history, follow):
    result=next(i for i in history if i.get("type")=="video_read_call_output")
    assert result["call_id"]=="read" and result["status"]=="completed"
    colors=[]
    for frame in result["output"]["frames"][::2]:
        png=base64.b64decode(frame["image_url"].split(",")[1])
        row=zlib.decompress(png[41:-12])[1:961]
        colors.append(next(c for c,rgb in probe.RGB.items() if row[:3]==rgb))
    if follow:
        return "left" if row[96:99]==b"\xff"*3 else "right"
    wav=base64.b64decode(result["output"]["audio"]["audio_url"].split(",")[1])
    with wave.open(io.BytesIO(wav)) as f:
        assert f.getframerate()==24000 and f.getnframes()==72000
        blocks=[any(f.readframes(240)) for _ in range(300)]
    return " ".join(colors+[str(sum(v and not blocks[i-1] for i,v in enumerate(blocks)))])


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path=="/v1/responses" and body["store"] is False
        history=body["input"]
        assert history[0]["content"][1]["type"]=="input_video_reference"
        if len(history)==1:
            items=[dict(type="video_metadata_call",call_id="meta",execution="client",video_id="sample")]
        elif history[-1].get("type")=="video_metadata_call_output":
            assert history[-1]["output"]==probe.META
            items=[dict(type="reasoning",encrypted_content="opaque"),
                   dict(type="video_read_call",call_id="read",execution="client",video_id="sample",
                        start_seconds=0,end_seconds=3,frames=dict(fps=2),modalities=["frames","audio"])]
        else:
            assert any(x.get("encrypted_content")=="opaque" for x in history)
            items=[dict(type="message",content=[dict(type="output_text",text=answer(history,history[-1].get("role")=="user"))])]
        self.send_response(200)
        self.end_headers()
        response=dict(output=items,status="completed",usage=dict(total_tokens=5))
        if body["model"]=="json":
            self.wfile.write(json.dumps(response).encode())
        else:
            event=dict(type="response.completed",response=response)
            self.wfile.write(("data: "+json.dumps(event)+"\n\n").encode())


class Test(unittest.TestCase):
    def test_roundtrip(self):
        with HTTPServer(("127.0.0.1",0),Handler) as server:
            threading.Thread(target=server.serve_forever,daemon=True).start()
            try:
                for mode in ("sse","json"):
                    r=dict(reported_tokens=0)
                    send=probe.transport("http://127.0.0.1:%s/v1"%server.server_port,mode,"offline",r)
                    self.assertTrue(probe.check(send,r),r)
                    self.assertEqual(r["reported_tokens"],20)
                    self.assertTrue(r["metadata"])
            finally:
                server.shutdown()

    def test_no_read(self):
        r={}
        self.assertFalse(probe.check(lambda *_: [dict(type="message",content=[dict(text="red green blue 3")])],r))
        self.assertIsNone(r["visual"])

    def test_partial(self):
        def send(history,follow):
            if len(history)==1:
                return [dict(type="video_read_call",call_id="a",execution="client",video_id="sample",
                         start_seconds=0,end_seconds=3,frames=dict(fps=2),modalities=["frames"])]
            return [dict(type="message",content=[dict(text="wrong")])]
        r={}
        self.assertFalse(probe.check(send,r))
        self.assertIsNone(r["beeps"])
        self.assertFalse(r["visual"])

    def test_stop(self):
        for base in ["http://example.org","https://user:pass@example.org","https://example.org/?test"]:
            with self.assertRaises(ValueError):
                probe.transport(base,"test","offline",{})
        def fail(*args):
            raise probe.error.HTTPError("",403,"private details",{},None)
        r={}
        self.assertFalse(probe.check(fail,r))
        self.assertEqual(r["stop"],"HTTP 403")


if __name__=="__main__":
    unittest.main()
