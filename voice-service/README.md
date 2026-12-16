# Local voice service

One Python service that does a call's hearing and speech on this machine's RTX 5060 Ti.
It replaces ElevenLabs for the Call button. Every call is direct. The person's words go to the chosen agent as the person's own chat message, and the agent's next reply is read out as written. The apps run the one tool (send_to_agent).

| Step | What |
|---|---|
| Hearing | faster-whisper large-v3-turbo, int8_float16, on the 5060 Ti |
| End of speech | Silero VAD on the CPU. After `VOICE_TURN_MIN_MS` (500) of quiet, Pipecat Smart Turn v3 (CPU, 8 MB) judges whether the person has finished, and asks again every 200 ms; if it keeps saying not yet, the wait ends at `VOICE_END_MS` (1300, keep it well above 500). The model needs the `onnxruntime` and `transformers` packages and is skipped, with a log line, if either is missing. Without the model file it is the fixed `VOICE_END_MS` wait. |
| Tidy | Claude Haiku 5.5 fixes transcription slips, filler words and punctuation in what was said, nothing else. If it fails or takes over 3 s, the raw words go. Replies never pass through it. |
| Waiting | a synthesised keyboard typing sound plays while the agent works; talking over it stops it |
| Voice | Kokoro-82M on the 5060 Ti, the Ming clone voice or Qwen3-TTS (see below) |

## Run

```
systemctl --user start herdr-voice
systemctl --user stop herdr-voice
systemctl --user status herdr-voice
curl -s http://127.0.0.1:5191/health
```

The unit is `~/.config/systemd/user/herdr-voice.service`. It pins CUDA_VISIBLE_DEVICES=1 (the 5060 Ti by bus order) and the service exits if the visible card's name lacks "5060". It never touches the 3090.

## Settings (`~/.config/herdr-voice/env`, mode 600)

| Name | Meaning |
|---|---|
| VOICE_PORT | port, from `devports claim` (5191) |
| ANTHROPIC_API_KEY | for the tidy step; written with `herdr-secret env`, never printed |
| VOICE_BACKEND | `elevenlabs` to use ElevenLabs instead (default local) |
| VOICE_URL | on another machine (a Mac), the server's `ws://<host>:5191` |
| VOICE_HOSTS | addresses the service listens on (the unit adds the tailnet address) |
| VOICE_VOICE | the Kokoro voice, default `af_heart`. Others: af_bella, am_adam, am_michael, bf_emma, bm_george. `a*` is American, `b*` is British; new ones download once from the Kokoro-82M repo. Restart the service after changing it. |
| VOICE_SPEED | how fast the voice talks, default `1.15` (1.0 is Kokoro's natural pace, allowed 0.7 to 1.6). Restart the service after changing it. |
| VOICE_ENGINE | `kokoro` (default), `ming`, `qwen` or `ha` (Home Assistant Cloud, see below). With `ming` or `qwen`, each sentence is spoken by that engine's service; if it is down or fails before any audio, that sentence is spoken by Kokoro. Restart the service after changing it. |
| MING_PORT | the Ming service's port on 127.0.0.1 (from `devports claim`); needed with `VOICE_ENGINE=ming` |
| QWEN_PORT | the Qwen service's port on 127.0.0.1 (from `devports claim`); needed with `VOICE_ENGINE=qwen` |
| VOICE_TURN_MODEL | path to `smart-turn-v3.2-cpu.onnx` (default `~/.local/share/herdr-voice/smart-turn/`), from https://huggingface.co/pipecat-ai/smart-turn-v3. Missing file means Smart Turn is off. |
| VOICE_TURN_MIN_MS, VOICE_TURN_DONE | quiet before Smart Turn is asked (500) and the finished chance that ends the turn (0.5) |
| VOICE_LONG_END_MS, VOICE_TURN_SURE_NOT | the longer wait (3000 ms) used when Smart Turn scores the pause below 0.1, meaning the person is clearly mid-thought |
| VOICE_VAD_START, VOICE_MIN_SPEECH_MS | speech chance that opens an utterance (0.6) and the least speech heard before Whisper is run (160 ms); both keep breaths out |
| VOICE_NO_SPEECH_SURE, VOICE_LOGPROB_FLOOR | Whisper segments are dropped above this no-speech chance (0.85) or below this average word confidence (-1.6) |
| VOICE_STT_MODEL, VOICE_STT_COMPUTE, VOICE_TIDY_MODEL, VOICE_TIDY_TIMEOUT, VOICE_END_MS | tuning |

## Protocol

JSON text frames plus binary 16 kHz mono PCM16, both ways.

- Caller to service: `start{greeting}`, `update{raw,speak}` (the agent's reply, markdown and all), `tool_result{id,result,is_error}`, mic audio.
- Service to caller: `ready`, `state` (listening, thinking, waiting), `interrupt`, `tool_call{id,name,input}`, `user_transcript`, `agent_response`, `metric`, `error`, voice audio.

Talking over the reply stops it when the caller has echo cancellation (the web page). The window call has none, so it mutes the mic while playing and cannot be talked over.

## Home Assistant Cloud voice (optional)

`VOICE_ENGINE=ha` speaks each sentence with Home Assistant Cloud speech (Nabu Casa, British English). The service posts the sentence to Home Assistant's `/api/tts_get_url`, downloads the audio from the returned `tts_proxy` path, converts it to 16 kHz with ffmpeg and plays it. Any failure, or no audio within `HA_TIMEOUT_S`, makes Kokoro speak that sentence, and Home Assistant is skipped for the next 20 s. A call that asks for its own voice (a space Coordinator) stays on Kokoro.

| Name | Meaning |
|---|---|
| HA_URL | Home Assistant's address, for example `http://192.168.50.36:8123` |
| HA_TOKEN | a long-lived access token; write it with `herdr-secret env`, never print it |
| HA_TTS_VOICE | the Cloud voice, default `EthanNeural` |
| HA_TTS_LANG | the language, default `en-GB` |
| HA_TIMEOUT_S | most seconds to wait for a sentence's audio, default 3 |

Needs `ffmpeg` on the path. Unit test: `python3 test/test_ha_client.py`.

## Ming clone voice (optional)

`ming_server.py` is a second service, `herdr-ming-voice`, that speaks in a voice cloned from one reference clip
(Ming-3.0-tts 0.5B, MIT). It runs in its own Python environment (torch 2.7 with CUDA 12.8), also on the 5060 Ti only.
The call service posts each sentence to it and plays the audio as it arrives. Kokoro stays loaded in the call
service as the fallback.

- Files live in `~/.local/share/herdr-voice/ming/`: `venv/`, `model/`, `src/` (Ming's code), `ref.wav` and `ref.txt` (the clip and its words). The clip is a person's own voice; never clone anyone else's.
- Unit: copy `herdr-ming-voice.service` to `~/.config/systemd/user/`, put `MING_PORT=<port>` in `~/.config/herdr-voice/ming.env` (add `MING_STEPS`, `MING_CFG`, `MING_FIRST`, `MING_CHUNK` to tune), then `systemctl --user enable --now herdr-ming-voice`.
- Switch on: add `VOICE_ENGINE=ming` and the same `MING_PORT` to `~/.config/herdr-voice/env`, restart `herdr-voice` (this drops live calls).
- Switch back to George: remove `VOICE_ENGINE` (or set it to `kokoro`), restart `herdr-voice`, and stop `herdr-ming-voice` to free about 3.3 GB.
- Speed: `MING_STEPS` sets the flow-matching steps (default 8). 8 or more sounds clean but runs slower than real time on the 5060 Ti (about 1.9x), so the call service holds each sentence until the rest will arrive before playback catches up (`MING_CPS` and `MING_MARGIN` tune the length guess). 4 steps runs at about 0.8 to 1.1 of real time with first audio in about 0.6 s, but sounds ringy. 3 steps garbled words.
- Memory: about 3.3 GB on the card beside the call service's 1.8 GB. VoiceStudio idle fits too (about 7.4 of 8.15 GB); VoiceStudio after a long clone run (4.3 GB) does not.
- `/health` on the call service shows `voice_engine`.

## Qwen3-TTS voice (optional)

`qwen_server.py` is a third service, `herdr-qwen-voice`, that speaks with Qwen3-TTS 0.6B CustomVoice (Apache-2.0)
and its preset voices: aiden, dylan, eric, ono_anna, ryan, serena, sohee, uncle_fu, vivian (aiden, ryan, dylan, eric,
serena and vivian are English). It runs in its own venv on the 5060 Ti only, and speaks the same wire format as the Ming
service, so the call service reuses the Ming client and the same Kokoro fallback.

- Speed: the stock qwen-tts loop runs about 2.5x slower than real time because Python launch overhead leaves the GPU
  at 10 percent. `qwen_fast.py` replays the talker and the code predictor as CUDA graphs and yields frames as they are
  made (after faster-qwen3-tts, MIT). Result: about 0.3x real time, first audio in about 0.2 s, so sentences arrive
  long before playback needs them. The service ignores `VOICE_SPEED`.
- Files live in `~/.local/share/herdr-voice/qwen/`: `venv/` (torch 2.15 with CUDA 13.2, qwen-tts 0.1.1, built with
  `uv venv` and `uv pip install qwen-tts soundfile`) and `hf/` (weights, about 2.4 GB).
- Unit: copy `herdr-qwen-voice.service` to `~/.config/systemd/user/`, put `QWEN_PORT=<port>` (and optionally
  `QWEN_SPEAKER`, `QWEN_FIRST`, `QWEN_CHUNK`, `QWEN_TEMP`) in `~/.config/herdr-voice/qwen.env`, then
  `systemctl --user enable --now herdr-qwen-voice`.
- Switch on: add `VOICE_ENGINE=qwen` and the same `QWEN_PORT` to `~/.config/herdr-voice/env`, restart `herdr-voice`
  (this drops live calls).
- Switch back to George: set `VOICE_ENGINE=kokoro` (or remove it), restart `herdr-voice`, and stop `herdr-qwen-voice`
  to free about 2.6 GB.
- Memory: about 2.6 GB on the card beside the call service's 2.2 GB.
- Cloning: set `QWEN_MODEL=Qwen/Qwen3-TTS-12Hz-0.6B-Base` in `qwen.env` and the service clones the clip in
  `QWEN_REF` (default the Ming clip `~/.local/share/herdr-voice/ming/ref.wav`, words in `QWEN_REF_TEXT`). Speed is
  about 0.4 to 0.6x real time, still faster than playback. Go back to the presets by removing that line.
- Effect: `QWEN_FX=1` adds a light real-time filter (presence, slow flanger, faint ring) that uses only past samples,
  so it adds no delay. Use it with a clean reference when the clip's own effects clone badly.
