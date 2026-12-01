# Local voice service

One Python service that does a call's hearing, speech and thinking on this machine's RTX 5060 Ti.
It replaces ElevenLabs for the Call button. The apps keep running the tools (send_to_agent, read_chat).

| Step | What |
|---|---|
| Hearing | faster-whisper large-v3-turbo, int8_float16, on the 5060 Ti |
| End of speech | Silero VAD on the CPU, 600 ms of silence |
| Thinking | Claude Haiku 5.5 over the Anthropic API (ANTHROPIC_API_KEY) |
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
| ANTHROPIC_API_KEY | written with `herdr-secret env`, never printed |
| VOICE_BACKEND | `elevenlabs` to use ElevenLabs instead (default local) |
| VOICE_URL | on another machine (a Mac), the server's `ws://<host>:5191` |
| VOICE_HOSTS | addresses the service listens on (the unit adds the tailnet address) |
| VOICE_STT_MODEL, VOICE_STT_COMPUTE, VOICE_LLM_MODEL, VOICE_END_MS, VOICE_VOICE | tuning |

## Protocol

JSON text frames plus binary 16 kHz mono PCM16, both ways.

- Caller to service: `start{prompt,tools,greeting}`, `update{text,speak}`, `tool_result{id,result,is_error}`, mic audio.
- Service to caller: `ready`, `state`, `interrupt`, `tool_call{id,name,input}`, `user_transcript`, `agent_response`, `metric`, `error`, voice audio.

Talking over the reply stops it when the caller has echo cancellation (the web page). The window call has none, so it mutes the mic while playing and cannot be talked over.
