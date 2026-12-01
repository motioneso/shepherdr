# Local voice service

One Python service that does a call's hearing and speech on this machine's RTX 5060 Ti.
It replaces ElevenLabs for the Call button. Every call is direct. The person's words go to the chosen agent as the person's own chat message, and the agent's next reply is read out as written. The apps run the one tool (send_to_agent).

| Step | What |
|---|---|
| Hearing | faster-whisper large-v3-turbo, int8_float16, on the 5060 Ti |
| End of speech | Silero VAD on the CPU, 600 ms of silence |
| Tidy | Claude Haiku 5.5 fixes transcription slips, filler words and punctuation in what was said, nothing else. If it fails or takes over 3 s, the raw words go. Replies never pass through it. |
| Waiting | a synthesised keyboard typing sound plays while the agent works; talking over it stops it |
| Voice | Kokoro-82M on the 5060 Ti |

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
| VOICE_STT_MODEL, VOICE_STT_COMPUTE, VOICE_TIDY_MODEL, VOICE_TIDY_TIMEOUT, VOICE_END_MS | tuning |

## Protocol

JSON text frames plus binary 16 kHz mono PCM16, both ways.

- Caller to service: `start{greeting}`, `update{raw,speak}` (the agent's reply, markdown and all), `tool_result{id,result,is_error}`, mic audio.
- Service to caller: `ready`, `state` (listening, thinking, waiting), `interrupt`, `tool_call{id,name,input}`, `user_transcript`, `agent_response`, `metric`, `error`, voice audio.

Talking over the reply stops it when the caller has echo cancellation (the web page). The window call has none, so it mutes the mic while playing and cannot be talked over.
