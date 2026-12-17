"""The passphrase question and the continuous listener share one microphone."""

import asyncio
import threading
import time
from types import SimpleNamespace
from typing import Any

from pincer_robot.main import RobotApp, _Shared


class Mic:
    sample_rate = 16000

    def __init__(self, log: list[str]) -> None:
        self.log = log

    def record(self, seconds: float) -> list[float]:
        self.log.append(f"rec {seconds} start")
        time.sleep(seconds)
        self.log.append(f"rec {seconds} end")
        return [0.0]


def test_the_listener_is_off_the_microphone_before_the_question() -> None:
    log: list[str] = []
    ok = SimpleNamespace(ok=True, transcript="", phrase_ok=True, speaker_ok=True, speaker_score=1.0)
    app: Any = RobotApp.__new__(RobotApp)
    app.cfg = SimpleNamespace(
        listen_chunk_s=0.3, passphrase_record_s=0.1, listen_energy_threshold=1.0
    )
    app.mic = Mic(log)
    app.shared = _Shared()
    app.fusion = SimpleNamespace(update_voice=lambda ok, ts: None)
    app._mic_lock, app._mic_wanted, app._stop = threading.Lock(), threading.Event(), threading.Event()
    app._ensure_verifier = lambda: SimpleNamespace(check=lambda audio, rate: ok)
    app.on_transcript = lambda text: None

    async def say(text: str) -> None:
        log.append("question")
        await asyncio.sleep(0.05)

    app.say = say

    async def body() -> None:
        listener = threading.Thread(target=app._listen_thread, daemon=True)
        listener.start()
        await asyncio.sleep(0.1)  # in the middle of a listening chunk
        assert await app.ask_passphrase()
        await asyncio.sleep(0.2)  # and it listens again afterwards
        app._stop.set()
        await asyncio.to_thread(listener.join)

    asyncio.run(body())
    q = log.index("question")
    assert log[q - 1] == "rec 0.3 end"
    assert log[q + 1 : q + 3] == ["rec 0.1 start", "rec 0.1 end"]
    assert log[q + 3] == "rec 0.3 start"
