#!/usr/bin/env python3
"""从审片视频音频流提取按句/半句切分的时间轴口播（优先复用本机离线缓存的 faster-whisper 模型）。"""
import argparse
import json
import os
import re
import sys
import wave

SPLIT_PUNCT = set("，。！？；：,.!?;:")
HARD_END_PUNCT = set("。！？.!?")


def clean_sentence(text: str) -> str:
    s = re.sub(r"\s+", " ", (text or "").strip())
    s = s.strip("，、, ")
    return s


def split_segment_words(seg) -> list[dict]:
    words = getattr(seg, "words", None) or []
    valid_words = [w for w in words if (w.word or "").strip()]
    if not valid_words:
        txt = clean_sentence(seg.text)
        if not txt:
            return []
        return [{
            "start": round(max(0.0, float(seg.start)), 2),
            "end": round(max(float(seg.start) + 0.1, float(seg.end)), 2),
            "text": txt,
        }]

    out = []
    buf = []
    cur_start = float(valid_words[0].start)
    prev_end = cur_start

    def flush(end_ts: float):
        nonlocal buf, cur_start
        txt = clean_sentence("".join(buf))
        buf = []
        if txt:
            s = round(max(0.0, cur_start), 2)
            e = round(max(s + 0.12, end_ts), 2)
            out.append({"start": s, "end": e, "text": txt})

    for idx, w in enumerate(valid_words):
        token = w.word or ""
        w_start = float(w.start)
        w_end = float(w.end)
        gap = w_start - prev_end if buf else 0.0
        cur_len = sum(len(x.strip()) for x in buf)

        # 明显停顿且当前已有完整短句时自动断句
        if buf and gap >= 0.42 and cur_len >= 6:
            flush(prev_end)
            cur_start = w_start

        if not buf:
            cur_start = w_start
        buf.append(token)
        prev_end = w_end

        new_len = sum(len(x.strip()) for x in buf)
        stripped = token.rstrip()
        last_ch = stripped[-1] if stripped else ""
        has_more = idx + 1 < len(valid_words)

        if last_ch in HARD_END_PUNCT and new_len >= 3:
            flush(w_end)
        elif last_ch in SPLIT_PUNCT and new_len >= 8 and has_more:
            flush(w_end)
        elif new_len >= 26 and has_more:
            flush(w_end)

    if buf:
        flush(prev_end)
    return out


def load_model(model_name: str):
    from faster_whisper import WhisperModel

    try:
        return WhisperModel(model_name, device="cpu", compute_type="int8", local_files_only=True)
    except Exception:
        if os.environ.get("WORKBENCH_OFFLINE_ASR") == "1":
            raise
        return WhisperModel(model_name, device="cpu", compute_type="int8", local_files_only=False)


def load_audio_input(path: str):
    import numpy as np

    if path.lower().endswith(".wav"):
        with wave.open(path, "rb") as wf:
            if wf.getnchannels() == 1 and wf.getsampwidth() == 2 and wf.getframerate() == 16000:
                raw = wf.readframes(wf.getnframes())
                return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    return path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audio", required=True, help="音频或视频文件路径")
    parser.add_argument("--model", default=os.environ.get("WORKBENCH_WHISPER_MODEL", "small"))
    args = parser.parse_args()

    try:
        model = load_model(args.model)
    except Exception as exc:
        print(json.dumps({"ok": False, "reason": "model_unavailable", "error": str(exc)}, ensure_ascii=False))
        return 2

    try:
        audio_input = load_audio_input(args.audio)
        segments_iter, info = model.transcribe(
            audio_input,
            language="zh",
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 320},
            word_timestamps=True,
            beam_size=2,
            condition_on_previous_text=False,
            initial_prompt="以下是中文短视频口播字幕，请输出简体中文。",
        )
        rows = []
        for seg in segments_iter:
            rows.extend(split_segment_words(seg))
        print(json.dumps({
            "ok": True,
            "source": "faster-whisper",
            "duration": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
            "segments": rows,
        }, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "reason": "transcribe_failed", "error": str(exc)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
