"""Three-second virtual video. No file input, config writes or SDK dependencies."""
import argparse, base64, io, json, math, os, random, struct, wave, zlib
from urllib import request, error, parse

META = dict(duration_seconds=3, width=320, height=180, source_fps=2, has_audio=True)
RGB = dict(red=b"\xff\0\0", green=b"\0\xff\0", blue=b"\0\0\xff", yellow=b"\xff\xff\0")
PROMPT = ("Use video_read to get metadata then read seconds 0 to 3 at 2 fps, original size, "
          "frames and audio together. Return just three background colors in order "
          "(red green blue yellow), then the number of short beeps, e.g. COLOR COLOR COLOR N.")
FOLLOW = "Using only previous frames, which side has the white vertical stripe? Reply left or right."


def data(mime, buf):
    return "data:" + mime + ";base64," + base64.b64encode(buf).decode()


def image(color, side):
    def chunk(tag, b):
        return struct.pack(">I", len(b)) + tag + b + struct.pack(">I", zlib.crc32(tag+b))
    left = 32 if side == "left" else 264
    row = b"\0" + RGB[color]*left + b"\xff"*72 + RGB[color]*(296-left)
    return data("image/png", b"\x89PNG\r\n\x1a\n" +
                chunk(b"IHDR", struct.pack(">IIBBBBB",320,180,8,2,0,0,0)) +
                chunk(b"IDAT", zlib.compress(row*180)) + chunk(b"IEND", b""))


def sound(n):
    buf = io.BytesIO()
    with wave.open(buf,"wb") as w:
        w.setparams((1,2,24000,0,"NONE",""))
        pcm = bytearray(144000)
        for j in range(n):
            start = round(72000*(j+1)/(n+1))
            for k in range(4800):
                struct.pack_into("<h",pcm,(start+k)*2,int(14000*math.sin(math.tau*700*k/24000)))
        w.writeframes(pcm)
    return data("audio/wav",buf.getvalue())


def fixture():
    rng = random.SystemRandom()
    colors = rng.sample(list(RGB),3)
    side, count = rng.choice(["left","right"]), rng.randint(1,4)
    frames = [dict(timestamp_seconds=i/2,image_url=image(colors[i//2],side)) for i in range(6)]
    return dict(frames=frames,audio=dict(start_seconds=0,audio_url=sound(count))), colors, count, side


def run(send, report):
    media, colors, count, side = fixture()
    history = [dict(role="user",content=[dict(type="input_text",text=PROMPT),
                dict(type="input_video_reference",execution="client",video_id="sample")])]
    follow = False
    seen = set()
    for _ in range(6):  # Diagnostic cost ceiling, including the follow-up.
        items = send(history, follow)
        report["completed"] += 1
        history.extend(items)
        calls = [x for x in items if x["type"] in ("video_metadata_call","video_read_call")]
        if not calls:
            answer = " ".join(p.get("text","") for x in items if x["type"]=="message"
                              for p in x["content"]).lower().strip(" .\n").replace(","," ").split()
            if follow:
                report["history"] = answer == [side]
                return
            if not report["frames"]:
                report["stop"]="no full frame read"
                return
            report["visual"] = answer[:3] == colors
            if report["audio"]:
                report["beeps"] = answer[3:] == [str(count)]
            if side in answer:
                report["stop"]="follow-up answer already disclosed"
                return
            history.append(dict(role="user",content=[dict(type="input_text",text=FOLLOW)]))
            follow = True
            continue
        if follow or len(seen)+len(calls)>6:
            report["stop"]="unexpected re-read or call budget"
            return
        for c in calls:
            cid = c["call_id"]
            if not cid or cid in seen or c["video_id"]!="sample" or c["execution"]!="client":
                raise ValueError("unexpected call")
            seen.add(cid)
            result = dict(type=c["type"]+"_output",execution="client",call_id=cid)
            if c["type"]=="video_metadata_call":
                result["output"]=META
                report["metadata"]=True
            else:
                result["status"]="completed"
                f=c.get("frames") or {}
                mods=c["modalities"]
                output={}
                if c["start_seconds"]==0 and c["end_seconds"]==3:
                    if "frames" in mods and f.get("fps")==2 and not f.get("crop") and (
                        not f.get("size") or f["size"]==dict(width=320,height=180)):
                        output["frames"]=media["frames"]
                        report["frames"]=True
                    if "audio" in mods:
                        output["audio"]=media["audio"]
                        report["audio"]=True
                result["output"]=output or "Test fixture requires full [0,3) at 2 fps, 320x180, no crop."
            history.append(result)
    report["stop"]="round budget"


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def transport(base, model, key, report):
    url=parse.urlsplit(base)
    if (not url.hostname or url.username is not None or url.query or url.fragment or
        not (url.scheme=="https" or (url.scheme=="http" and url.hostname in ("127.0.0.1","::1")))):
        raise ValueError("invalid endpoint")
    opener=request.build_opener(NoRedirect)
    def send(history, follow):
        body=dict(model=model,stream=True,store=False,input=history,
                  instructions="Answer the user's media test briefly and exactly.",
                  include=["reasoning.encrypted_content"],
                  tools=[] if follow else [dict(type="video_read",execution="client")])
        req=request.Request(base.rstrip("/")+"/responses",json.dumps(body).encode(),
            {"Authorization":"Bearer "+key,"Content-Type":"application/json","Accept":"text/event-stream"})
        with opener.open(req,timeout=45) as response:
            raw=response.read(4*1024*1024+1)
        if len(raw)>4*1024*1024:
            raise ValueError("test response too large")
        if raw.lstrip().startswith(b"{"):
            final=json.loads(raw)
            if final.get("status")!="completed":
                raise ValueError("incomplete")
        else:
            events=[json.loads(line[5:]) for line in raw.splitlines()
                    if line.startswith(b"data:") and line[5:].strip() not in (b"",b"[DONE]")]
            final=next(e["response"] for e in events if e["type"]=="response.completed")
            if not final.get("output"):
                final["output"]=[e["item"] for e in events if e["type"]=="response.output_item.done"]
        report["reported_tokens"]+=(final.get("usage") or {}).get("total_tokens",0)
        return final["output"]
    return send


def check(send, report):
    report.update(completed=0,metadata=False,frames=False,audio=False,visual=None,beeps=None,history=None)
    try:
        run(send,report)
    except error.HTTPError as e:
        e.close()
        report["stop"]="HTTP "+str(e.code)
    except Exception as e:
        report["stop"]=type(e).__name__
    return all(report[k] for k in ("visual","beeps","history"))


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--online",action="store_true")
    p.add_argument("--base-url")
    p.add_argument("--model")
    p.add_argument("--key-env",default="OPENAI_API_KEY")
    args=p.parse_args()
    if not args.online:
        sample,*_=fixture()
        print("Offline fixture only. Frames:",len(sample["frames"]),"Audio: WAV. Provider untested.")
        raise SystemExit(0)
    if not args.model or not args.base_url or not os.getenv(args.key_env):
        p.error("Set --model, --base-url and a populated --key-env")
    report={"reported_tokens":0}
    try:
        send=transport(args.base_url,args.model,os.environ[args.key_env],report)
    except ValueError:
        p.error("Use HTTPS or numeric loopback HTTP without credentials, query or fragment")
    ok=check(send,report)
    print(json.dumps(report))
    raise SystemExit(0 if ok else 2)
