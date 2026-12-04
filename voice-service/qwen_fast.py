"""CUDA-graph streaming generation for Qwen3-TTS (runs in the Qwen venv, never in the call service).

The stock qwen-tts loop is bound by Python launch overhead (the GPU sits at about 10 percent), so it runs
2 to 3 times slower than real time on the RTX 5060 Ti. This module replays the two decode loops (the 28-layer
talker and the 5-layer code predictor) as CUDA graphs and yields codec frames as they are made.

The graph capture and the sampling follow faster-qwen3-tts 0.5.4 (MIT, Copyright (c) 2026 Andres Marafioti),
trimmed to the transformers 4.57 cache API that qwen-tts pins.
"""
import torch
from transformers import StaticCache


def sample(logits, temperature, top_k, suppress=None):
    """Suppress, temperature, top-k, then draw one token. logits is [1, vocab]."""
    logits = logits.clone()
    if suppress is not None:
        logits[..., suppress] = float("-inf")
    if temperature <= 0:
        return torch.argmax(logits, dim=-1)
    logits = logits / temperature
    if top_k > 0:
        vals, _ = torch.topk(logits, min(top_k, logits.size(-1)))
        logits = torch.where(logits < vals[..., -1:], torch.full_like(logits, float("-inf")), logits)
    return torch.multinomial(torch.softmax(logits, dim=-1), 1).squeeze(-1)


def _mask(allowed, dtype, device):
    zero = torch.zeros((), dtype=dtype, device=device)
    low = torch.full((), torch.finfo(dtype).min, dtype=dtype, device=device)
    return torch.where(allowed, zero, low)


def _init_cache(cache, config, dtype, device):
    kvh = getattr(config, "num_key_value_heads", config.num_attention_heads)
    hd = getattr(config, "head_dim", config.hidden_size // config.num_attention_heads)
    dummy = torch.zeros(1, kvh, 1, hd, dtype=dtype, device=device)
    for layer in cache.layers:
        if not layer.is_initialized:
            layer.lazy_initialization(dummy)


def _capture(step, device_index, warmup=3):
    for _ in range(warmup):
        step()
    torch.cuda.synchronize()
    with torch.cuda.device(device_index):
        g = torch.cuda.CUDAGraph()
        s = torch.cuda.Stream()
        s.wait_stream(torch.cuda.current_stream())
        with torch.cuda.stream(s):
            step()
            torch.cuda.synchronize()
            with torch.cuda.graph(g):
                step()
    torch.cuda.current_stream().wait_stream(s)
    torch.cuda.synchronize()
    return g


class PredictorGraph:
    """The code predictor's 15-codebook loop as one graph. Input [1, 2, H]; output 15 token ids."""

    def __init__(self, predictor, talker_hidden, device, dtype, temperature, top_k):
        cfg = predictor.model.config
        self.p, self.cfg, self.device, self.dtype = predictor, cfg, device, dtype
        self.temperature, self.top_k = temperature, top_k
        self.n = cfg.num_code_groups - 1
        self.max_seq = 2 + self.n
        self.cache = StaticCache(config=cfg, max_cache_len=self.max_seq)
        self.pre_pos = torch.arange(2, device=device)
        self.dec_pos = [torch.tensor([2 + i], device=device) for i in range(self.n - 1)]
        self.inp = torch.zeros(1, 2, talker_hidden, dtype=dtype, device=device)
        self.out = torch.zeros(self.n, dtype=torch.long, device=device)
        self.sliding = "sliding_attention" in getattr(cfg, "layer_types", [])
        self.graph = None

    def _mask(self, pos):
        keys = torch.arange(self.max_seq, device=self.device)
        allowed = keys.unsqueeze(0) <= pos.unsqueeze(1)
        m = {"full_attention": _mask(allowed, self.dtype, self.device).unsqueeze(0).unsqueeze(0)}
        if self.sliding:
            inside = allowed & (keys.unsqueeze(0) > pos.unsqueeze(1) - self.cfg.sliding_window)
            m["sliding_attention"] = _mask(inside, self.dtype, self.device).unsqueeze(0).unsqueeze(0)
        return m

    def _loop(self):
        p = self.p
        h = p.small_to_mtp_projection(self.inp)
        o = p.model(inputs_embeds=h, attention_mask=self.pre_mask, past_key_values=self.cache,
                    cache_position=self.pre_pos, use_cache=True)
        tok = sample(p.lm_head[0](o.last_hidden_state[:, -1:, :])[:, 0, :], self.temperature, self.top_k)
        self.out[0] = tok[0]
        for i in range(1, self.n):
            e = p.small_to_mtp_projection(p.model.codec_embedding[i - 1](tok.unsqueeze(0)))
            o = p.model(inputs_embeds=e, attention_mask=self.dec_mask[i - 1], past_key_values=self.cache,
                        cache_position=self.dec_pos[i - 1], use_cache=True)
            tok = sample(p.lm_head[i](o.last_hidden_state[:, -1:, :])[:, 0, :], self.temperature, self.top_k)
            self.out[i] = tok[0]

    @torch.inference_mode()
    def capture(self, device_index):
        _init_cache(self.cache, self.cfg, self.dtype, self.device)
        self.pre_mask = self._mask(self.pre_pos)
        self.dec_mask = [self._mask(p) for p in self.dec_pos]
        self.graph = _capture(self._loop, device_index)

    @torch.inference_mode()
    def run(self, x):
        self.inp.copy_(x)
        self.graph.replay()
        return self.out.clone()


class TalkerGraph:
    """One talker decode step as a graph, on a static cache of max_seq positions."""

    def __init__(self, talker_model, cfg, device, dtype, max_seq):
        self.m, self.cfg, self.device, self.dtype, self.max_seq = talker_model, cfg, device, dtype, max_seq
        self.cache = StaticCache(config=cfg, max_cache_len=max_seq)
        self.inp = torch.zeros(1, 1, cfg.hidden_size, dtype=dtype, device=device)
        self.out = torch.zeros(1, 1, cfg.hidden_size, dtype=dtype, device=device)
        self.cpos = torch.zeros(1, dtype=torch.long, device=device)
        self.rope_deltas = torch.zeros(1, 1, dtype=torch.float32, device=device)
        self.pos_ids = torch.zeros(3, 1, 1, dtype=torch.float32, device=device)
        self.keys = torch.arange(max_seq, device=device)
        self.mask = torch.zeros(1, 1, 1, max_seq, dtype=dtype, device=device)
        self.graph = None

    def _set_mask(self, position):
        # one live position at a time; later slots stay masked until written
        self.mask.copy_(_mask(self.keys <= position, self.dtype, self.device).view(1, 1, 1, -1))

    def _step(self):
        o = self.m(inputs_embeds=self.inp, attention_mask=self.mask, past_key_values=self.cache,
                   cache_position=self.cpos, position_ids=self.pos_ids, use_cache=True)
        self.out.copy_(o.last_hidden_state)

    @torch.inference_mode()
    def capture(self, device_index):
        _init_cache(self.cache, self.cfg, self.dtype, self.device)
        self.cpos[0] = 100
        self._set_mask(100)
        self.graph = _capture(self._step, device_index)

    @torch.inference_mode()
    def load_prefill(self, past):
        """Copies the prompt's key and value tensors (from the stock prefill) into the static cache."""
        self.cache.reset()
        n = 0
        for i, layer in enumerate(past.layers):
            k, v = layer.keys, layer.values
            n = k.shape[2]
            if n > self.max_seq - 8:
                raise RuntimeError("prompt too long: %d positions" % n)
            self.cache.update(k, v, i, {"cache_position": torch.arange(n, device=self.device)})
        return n

    @torch.inference_mode()
    def run(self, emb, position):
        self.inp.copy_(emb)
        self.cpos[0] = position
        self._set_mask(position)
        self.pos_ids.copy_((self.rope_deltas + self.cpos[0].to(torch.float32)).unsqueeze(0).expand(3, -1, -1))
        self.graph.replay()
        return self.out


@torch.inference_mode()
def stream_codes(talker, tie, tam, tth, tpe, cfg, pg, tg, chunk_first, chunk, temperature=0.9, top_k=50,
                 rep_penalty=1.05, max_new=1500, stop=None):
    """Yields [frames, 16] code tensors, the first after `chunk_first` frames and the rest every `chunk`."""
    eos = cfg.codec_eos_token_id
    vocab = cfg.vocab_size
    dev = tie.device
    suppress = torch.zeros(vocab, dtype=torch.bool, device=dev)
    suppress[max(0, vocab - 1024):] = True
    suppress[eos] = False
    no_eos = torch.zeros(vocab, dtype=torch.bool, device=dev)
    no_eos[eos] = True
    emb_t = talker.get_input_embeddings()
    emb_p = talker.code_predictor.get_input_embeddings()

    o = talker.forward(inputs_embeds=tie, attention_mask=tam, use_cache=True, output_hidden_states=True,
                       return_dict=True, trailing_text_hidden=tth, tts_pad_embed=tpe, generation_step=None,
                       past_hidden=None, past_key_values=None)
    past_hidden, gen_step = o.past_hidden, o.generation_step
    tok = sample(o.logits[:, -1, :], temperature, top_k, suppress | no_eos)
    n = tg.load_prefill(o.past_key_values)
    tg.rope_deltas.copy_(talker.rope_deltas.to(tg.device, torch.float32).reshape(1, 1))

    buf, firsts, sent_first = [], [], False
    for step in range(max_new):
        if tok.item() == eos or (stop is not None and stop.is_set()):
            break
        last = emb_t(tok.unsqueeze(1))
        cb = pg.run(torch.cat((past_hidden, last), dim=1))
        buf.append(torch.cat([tok.view(1), cb]))
        firsts.append(tok.detach())
        e = last + sum(emb_p[i](cb[i].view(1, 1)) for i in range(15))
        e = e + (tth[:, gen_step].unsqueeze(1) if gen_step < tth.shape[1] else tpe)
        if n + step >= tg.max_seq - 1:
            print("qwen: cache full, sentence cut short", flush=True)
            break
        h = tg.run(e, n + step)
        logits = talker.codec_head(h[:, -1, :])
        if rep_penalty != 1.0:
            u = torch.stack(firsts).unique()
            t = logits[..., u]
            logits[..., u] = torch.where(t > 0, t / rep_penalty, t * rep_penalty)
        tok = sample(logits, temperature, top_k, suppress | no_eos if len(firsts) < 2 else suppress)
        past_hidden = h[:, -1:, :].clone()
        gen_step += 1
        if len(buf) >= (chunk if sent_first else chunk_first):
            sent_first = True
            yield torch.stack(buf)
            buf = []
    if buf:
        yield torch.stack(buf)
