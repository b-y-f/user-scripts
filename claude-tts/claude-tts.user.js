// ==UserScript==
// @name         Claude 朗读增强
// @namespace    local.claude-toolkit
// @version      2.2
// @description  claude.ai 朗读增强：① 迷你播放器，接管自带朗读和自己生成的语音（播放/暂停、进度、倍速、音量、下载，与网页按钮双向同步）② 文字转语音（边收边播）③ 音色选择（默认 / Airy），对自带朗读和文字转语音都生效
// @match        https://claude.ai/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const NativeWebSocket = window.WebSocket;

  // =====================================================================
  // 一、播放器内核：自带朗读和文字转语音共用一个 <audio>
  // =====================================================================

  const RATE_KEY = 'claude-tts-speed';
  const VOLUME_KEY = 'claude-tts-volume';
  const MIN = 0.5, MAX = 3, STEP = 0.25;
  const clampRate = (r) => Math.min(MAX, Math.max(MIN, Math.round(r / STEP) * STEP));
  let rate = clampRate(Number(localStorage.getItem(RATE_KEY)) || 1.5);
  let volume = Math.min(100, Math.max(0, Number(localStorage.getItem(VOLUME_KEY) ?? 100) || 0)); // 0–100

  const audio = new Audio();
  audio.defaultPlaybackRate = audio.playbackRate = rate; // 换 src 时 playbackRate 会被重置成 defaultPlaybackRate
  audio.preservesPitch = true;

  // 音量：<audio> → 放大 → 压缩器（当限幅器用）→ 兜底软削波 → 扬声器，放大后不破音。
  // 滑块 100 对应放大 10 倍，按平方变化（听感更均匀），约 32 是原始音量。
  const MAX_GAIN = 10;
  const KNEE = 0.8;
  const softclip = (v) => {
    const a = Math.abs(v);
    return a <= KNEE ? v : Math.sign(v) * (KNEE + (1 - KNEE) * Math.tanh((a - KNEE) / (1 - KNEE)));
  };
  let actx = null, gainNode = null, boosted = false;
  function applyVolume() {
    const g = MAX_GAIN * (volume / 100) ** 2;
    audio.volume = boosted ? 1 : Math.min(1, g);
    if (gainNode) gainNode.gain.value = g;
  }
  // 等 AudioContext 真正 running 了才把 <audio> 接进来，否则保持普通播放，不会变成没声音
  function boost() {
    try {
      if (!actx) {
        actx = new AudioContext();
        gainNode = actx.createGain();
        const comp = actx.createDynamicsCompressor();
        comp.threshold.value = -8;
        comp.knee.value = 0;
        comp.ratio.value = 20;
        comp.attack.value = 0.001;
        comp.release.value = 0.15;
        const N = 4097, curve = new Float32Array(N);
        for (let i = 0; i < N; i++) curve[i] = softclip((2 * i) / (N - 1) - 1);
        const shaper = actx.createWaveShaper();
        shaper.curve = curve;
        gainNode.connect(comp).connect(shaper).connect(actx.destination);
      }
      origResume.call(actx).then(() => {
        if (boosted) return;
        actx.createMediaElementSource(audio).connect(gainNode);
        boosted = true;
        applyVolume();
      }).catch((e) => console.warn('[Claude 朗读增强] 音量放大失败，保持普通播放', e));
    } catch (e) {
      console.warn('[Claude 朗读增强] 音量放大失败，保持普通播放', e);
    }
  }

  // 当前这段音频。native：来自网页自带朗读时的同步状态；onReplaced：被换掉或关闭时调用
  let track = null;
  const play = () => audio.play().catch(syncPage);

  function startTrack({ native = null, onReplaced = null } = {}) {
    // 新的自带朗读开始时，旧的那次由网页自己收尾，不去点它的按钮
    closeTrack(!!native);
    const t = { native, onReplaced, stream: createMseStream(audio), packets: [], samples: 0, done: false, url: null };
    track = t;
    boost();
    if (t.stream) play(); // 要在点击事件里调用，浏览器才允许出声
    t.push = (p) => {
      if (track !== t || t.done) return;
      t.packets.push(p);
      t.samples += opusSamples(p);
      t.stream?.push(p);
    };
    t.end = () => {
      if (track !== t || t.done) return;
      t.done = true;
      if (!t.packets.length) {
        closeTrack(true);
        return;
      }
      t.stream?.end();
      t.url = URL.createObjectURL(muxOggOpus(t.packets));
      // 浏览器不支持边收边播（或出错）时，退回到收完再播
      if (!t.stream || t.stream.failed || audio.error) {
        audio.src = t.url;
        play();
      }
      render();
    };
    render();
    return t;
  }

  function closeTrack(leavePage = false) {
    const t = track;
    if (!t) return;
    track = null;
    audio.pause();
    audio.removeAttribute('src'); // 否则关闭后按键盘媒体键还会出声
    audio.load();
    if (t.native) finishNative(t.native, leavePage);
    if (t.url) URL.revokeObjectURL(t.url);
    t.onReplaced?.();
    render();
  }

  // =====================================================================
  // 二、接管网页自带的朗读
  // 网页的做法：WebSocket 收 Opus 包 → 解码成小块 → 用 AudioBufferSourceNode 按 ctx.currentTime 排队播放，
  // 暂停/继续是 ctx.suspend()/resume()。
  // 这里的做法：把同样的 Opus 包抄一份给上面的播放器；网页那边的小块不真的出声，
  // 它看到的 currentTime 和 ended 事件都由播放器的进度推算，所以网页按钮的状态和播放器一致。
  // =====================================================================

  // 网页自己请求的音色（改写成 Airy 之前的），也就是「默认」；还没记录过时用 zh-CN-rouhe
  const PAGE_VOICE_KEY = 'claude-tts-page-voice';
  function pageVoice() {
    try {
      const saved = JSON.parse(localStorage.getItem(PAGE_VOICE_KEY));
      if (saved?.voice) return saved;
    } catch {} // 记录损坏，当作没记录过
    return { voice: 'zh-CN-rouhe', language: 'zh-CN' };
  }
  const realNow = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'currentTime').get;
  const { suspend: origSuspend, resume: origResume, close: origClose } = AudioContext.prototype;
  const { start: origStart, stop: origStop } = AudioBufferSourceNode.prototype;
  const owners = new WeakMap(); // 网页的 AudioContext -> native
  let latest = null; // 最近一次自带朗读的 native（播放器关掉后，网页可能才开始排第一块声音，仍要接管）
  const labels = {}; // 网页朗读按钮在播放中（false）/ 已暂停（true）时的 aria-label，边用边学

  // 记住启动朗读的那个按钮，播放器暂停/继续时靠点它来同步网页的状态
  let lastClick = null;
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element && e.target.closest('button');
    if (btn && !root.contains(btn)) lastClick = { btn, idleLabel: btn.getAttribute('aria-label'), at: performance.now() };
  }, true);

  window.WebSocket = new Proxy(NativeWebSocket, {
    construct(target, args, newTarget) {
      try {
        args = applyVoice(args);
      } catch (e) {
        console.warn('[Claude 朗读增强] 更换朗读音色失败，按网页原样连接', e);
      }
      const ws = Reflect.construct(target, args, newTarget);
      try {
        watchSocket(ws);
      } catch (e) {
        console.warn('[Claude 朗读增强] 接管朗读失败，按网页原样播放', e);
      }
      return ws;
    },
  });

  // 连接朗读之前：记下网页原本的音色；选了 Airy 就换掉请求里的音色，选默认则原样不动
  function applyVoice(args) {
    const url = new URL(args[0], location.href);
    if (!url.pathname.endsWith('/text_to_speech/text_stream')) return args;
    const voice = url.searchParams.get('voice');
    if (voice) {
      localStorage.setItem(PAGE_VOICE_KEY, JSON.stringify({ voice, language: url.searchParams.get('language') || '' }));
      showDefaultVoice();
    }
    if (!voiceSelect.value) return args;
    for (const [k, v] of Object.entries(AIRY)) url.searchParams.set(k, v);
    return [url.href, ...args.slice(1)];
  }

  function watchSocket(ws) {
    const url = new URL(ws.url);
    if (!url.pathname.endsWith('/text_to_speech/text_stream')) return;
    if (!url.searchParams.get('output_format')?.startsWith('opus_48000') || !canStream()) return;

    const click = lastClick && performance.now() - lastClick.at < 1000 ? lastClick : null;
    const prev = track?.native && !track.packets.length ? track.native : null; // 网页换后端重连时沿用原来的按钮
    const native = {
      btn: click?.btn || prev?.btn, idleLabel: click ? click.idleLabel : prev?.idleLabel, noClick: false,
      ws, received: false, heard: false, ctx: null, paused: false, over: false, overAt: 0, clock: 0, maxPos: 0, chunks: [], nextEnd: 0,
    };
    const t = startTrack({ native });
    latest = native;
    const end = () => {
      native.received = true;
      t.end();
    };
    ws.addEventListener('message', ({ data }) => {
      if (data instanceof ArrayBuffer) {
        native.heard = true;
        t.push(new Uint8Array(data.slice(0)));
      } else if (typeof data === 'string' && data.includes('"SpeechComplete"')) end();
    });
    // 4421：网页会换后端重连，先留着播放器等新连接接手
    ws.addEventListener('close', ({ code }) => (code === 4421 ? setTimeout(end, 3000) : end()));
  }

  function claim(ctx, native) {
    native.ctx = ctx;
    native.clock = ctx.currentTime;
    if (native.over) native.overAt = realNow.call(ctx);
    owners.set(ctx, native);
    Object.defineProperty(ctx, 'currentTime', { configurable: true, get: () => pageClock(owners.get(ctx)) });
  }

  // 播放进度换算成网页看到的 currentTime，只进不退（往回拖进度时网页那边原地等）
  function pageClock(n) {
    const real = realNow.call(n.ctx);
    if (!n.chunks.length) return (n.clock = Math.max(n.clock, real));
    if (!n.over) n.maxPos = Math.max(n.maxPos, audio.currentTime);
    const pos = n.over ? Infinity : n.maxPos;
    let i = n.chunks.length - 1;
    while (i > 0 && n.chunks[i].from > pos) i--;
    const c = n.chunks[i];
    const now = c.when + Math.min(pos - c.from, c.len) + (n.over ? real - n.overAt : 0);
    return (n.clock = Math.max(n.clock, now));
  }

  // 给已经“播完”的小块补发 ended 事件
  function flushEnded(n) {
    if (!n.over) n.maxPos = Math.max(n.maxPos, audio.currentTime);
    while (n.nextEnd < n.chunks.length) {
      const c = n.chunks[n.nextEnd];
      if (!n.over && c.from + c.len > n.maxPos) break;
      n.nextEnd++;
      c.node.dispatchEvent(new Event('ended'));
      c.node = null;
    }
  }

  // 让网页认为这次朗读已经播完，按钮回到初始状态
  function finishNative(n, leavePage) {
    if (n.over) return;
    n.over = true;
    n.overAt = n.ctx ? realNow.call(n.ctx) : 0;
    if (!leavePage) {
      if (n.paused) clickPage(n); // 网页暂停着的话先让它继续，否则它等不到结尾
      if (n.chunks.length) endDownload(n); // 一块都还没排时先等第一块（见 start），否则网页会提示“没有可朗读的内容”
    }
    setTimeout(() => flushEnded(n));
  }

  // 还在下载就告诉网页已经收完，不然它要等全部下载完按钮才复位
  function endDownload(n) {
    if (n.received) return;
    n.ws.dispatchEvent(new MessageEvent('message', { data: '{"type":"SpeechComplete"}' }));
    n.ws.close();
  }

  function learnLabel(n) {
    const label = n.btn?.isConnected && n.btn.getAttribute('aria-label');
    if (label && label !== n.idleLabel) labels[n.paused] = label;
  }

  // 切换页面再回来后按钮是新的，按学到的 aria-label 重新找（只在唯一匹配时才用）
  function findButton(n) {
    if (n.btn?.isConnected) return n.btn.getAttribute('aria-label') === n.idleLabel ? null : n.btn;
    const found = [...document.querySelectorAll('button[aria-label]')]
      .filter((b) => !root.contains(b) && b.getAttribute('aria-label') === labels[n.paused]);
    if (found.length === 1) n.btn = found[0];
    return found.length === 1 ? found[0] : null;
  }

  function clickPage(n) {
    const btn = !n.noClick && n.idleLabel && findButton(n);
    if (!btn) return;
    const before = n.paused;
    btn.click();
    if (n.paused === before) n.noClick = true; // 点了没反应，说明不是朗读按钮，以后不再点
  }

  // 播放器 → 网页
  function syncPage() {
    const n = track?.native;
    if (n && !n.over && !audio.ended && n.paused !== audio.paused) clickPage(n);
  }

  // 网页 → 播放器
  AudioContext.prototype.suspend = function () {
    const n = track?.native;
    if (n && !n.ctx && !owners.has(this) && this !== actx) claim(this, n); // 还没收到声音就按了暂停
    if (n && n.ctx === this && !n.over) {
      n.paused = true;
      audio.pause();
    }
    return origSuspend.call(this);
  };
  AudioContext.prototype.resume = function () {
    const n = track?.native;
    if (n && n.ctx === this && !n.over && n.paused) {
      n.paused = false;
      play();
    }
    return origResume.call(this);
  };
  AudioContext.prototype.close = function () {
    const n = track?.native;
    if (n && n.ctx === this && !n.over) { // 网页中途结束朗读（比如切换页面）：停住，仍可在播放器里继续听
      n.over = true;
      if (!n.chunks.length || n.nextEnd < n.chunks.length) audio.pause(); // 小块都播完了就是正常结束，不打断结尾
    }
    return origClose.call(this);
  };

  AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0, duration = Infinity) {
    const ctx = this.context;
    if (latest?.heard && !latest.ctx && ctx !== actx) claim(ctx, latest);
    const n = owners.get(ctx);
    if (!n || !this.buffer) return origStart.apply(this, arguments);
    const last = n.chunks[n.chunks.length - 1];
    n.chunks.push({
      node: this,
      when: Math.max(when, ctx.currentTime),
      from: last ? last.from + last.len : 0,
      len: Math.min(duration, this.buffer.duration - offset),
    });
    setTimeout(() => {
      if (n.over) endDownload(n);
      flushEnded(n);
    });
  };
  AudioBufferSourceNode.prototype.stop = function () {
    if (!owners.has(this.context)) return origStop.apply(this, arguments);
  };

  audio.addEventListener('timeupdate', () => {
    if (track?.native) {
      flushEnded(track.native);
      learnLabel(track.native);
    }
    render();
  });
  audio.addEventListener('ended', () => {
    if (track?.native) finishNative(track.native);
  });
  audio.addEventListener('pause', () => {
    const n = track?.native;
    if (n) setTimeout(() => learnLabel(n), 200); // 等网页按钮重新渲染完
  });
  for (const type of ['play', 'pause']) audio.addEventListener(type, syncPage);
  for (const type of ['play', 'pause', 'ended', 'durationchange', 'seeking']) audio.addEventListener(type, () => render());

  // =====================================================================
  // 三、文字转语音
  // 协议与 claude.ai 前端朗读引擎一致：
  // wss://claude.ai/api/ws/text_to_speech/text_stream?<参数>
  // 发送: {"type":"text_chunk","text":...} × N（每段 ≤ 800 字）→ {"type":"close_stream"}，之后每 4 秒 {"type":"keep_alive"}
  // 接收: 二进制帧 = 一个裸 Opus 包（48kHz 单声道，20ms）；文本帧 = SpeechComplete / SpeechError / error
  // 播放：把 Opus 包实时封装成 WebM，经 MediaSource 交给播放器的 <audio>。
  // =====================================================================

  // 官方有 5 个音色，但读中文时听起来只有两种：男声（默认的 zh-CN-rouhe、buttery、mellow）和女声（airy、glassy、rounded），所以只留默认和 Airy。
  // language 为 zh-CN 时 airy 不生效（服务器不报错，只会悄悄用默认音色），所以固定配 en-US（中文文字也能读）
  const AIRY = { voice: 'airy', language: 'en-US' };
  const VOICE_KEY = 'claude-tts-voice';

  const CLOSE_HINTS = {
    1006: '连接异常断开',
    1008: '朗读功能当前不可用，或参数不被支持',
    1013: '服务繁忙，请稍后再试',
    4001: '登录失效，请重新登录 claude.ai',
    4003: '朗读功能当前不可用，或参数不被支持',
    4011: '服务暂时不可用，请稍后再试',
    4403: '朗读功能当前不可用，或参数不被支持',
    4529: '服务繁忙，请稍后再试',
  };

  function splitText(text, max = 800) {
    const out = [];
    let cur = '';
    for (const piece of text.split(/(?<=[。！？；…\n]|[.!?;]\s)/)) {
      if (cur && cur.length + piece.length > max) {
        out.push(cur);
        cur = '';
      }
      cur += piece;
      while (cur.length > max) {
        out.push(cur.slice(0, max));
        cur = cur.slice(max);
      }
    }
    if (cur.trim()) out.push(cur);
    return out;
  }

  function getOrgUuid() {
    const m = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function openStream(params, text, signal, onPacket) {
    return new Promise((resolve) => {
      const ws = new NativeWebSocket(`wss://${location.host}/api/ws/text_to_speech/text_stream?${params}`);
      ws.binaryType = 'arraybuffer';
      let gotMessage = false;
      let result = null;
      let keepAlive;
      let idle;
      const send = (type, t) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(t === undefined ? { type } : { type, text: t }));
      };
      // 有结果就立即返回，不等服务器的关闭握手（要两秒多）
      const settle = (code) => {
        clearInterval(keepAlive);
        clearTimeout(idle);
        signal.removeEventListener('abort', onAbort);
        resolve({ code, gotMessage, ...result });
      };
      const finish = (r) => {
        if (!result) result = r;
        ws.close();
        settle();
      };
      const bumpIdle = () => {
        clearTimeout(idle);
        idle = setTimeout(() => finish({ error: '超时：30 秒没有收到数据' }), 30000);
      };
      const onAbort = () => finish({ error: '已停止' });
      signal.addEventListener('abort', onAbort);
      bumpIdle();

      ws.onopen = () => {
        for (const chunk of splitText(text)) send('text_chunk', chunk);
        send('close_stream');
        keepAlive = setInterval(() => send('keep_alive'), 4000);
      };
      ws.onmessage = ({ data }) => {
        if (result) return;
        gotMessage = true;
        bumpIdle();
        if (typeof data !== 'string') {
          onPacket(new Uint8Array(data));
          return;
        }
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {
          return;
        }
        if (msg.type === 'SpeechComplete') finish({ complete: true });
        else if (msg.type === 'SpeechError')
          finish({ error: `SpeechError: ${msg.error_code}${msg.limit ? `（限额：${JSON.stringify(msg.limit)}）` : ''}` });
        else if (msg.type === 'error') finish({ error: `服务器错误：${JSON.stringify(msg).slice(0, 300)}` });
      };
      ws.onclose = ({ code }) => settle(code);
    });
  }

  // 一个 Opus 包在 48kHz 下的采样数（由 TOC 字节决定）
  function opusSamples(p) {
    const cfg = p[0] >> 3;
    const ms = cfg < 12 ? [10, 20, 40, 60][cfg & 3] : cfg < 16 ? [10, 20][cfg & 1] : [2.5, 5, 10, 20][cfg & 3];
    const code = p[0] & 3;
    return ms * 48 * (code === 0 ? 1 : code === 3 ? p[1] & 0x3f : 2);
  }

  function opusHead() {
    const head = new Uint8Array(19);
    head.set(new TextEncoder().encode('OpusHead'));
    head[8] = 1; // version
    head[9] = 1; // 单声道
    new DataView(head.buffer).setUint32(12, 48000, true);
    return head;
  }

  const bytes = (parts) => {
    const arrs = parts.map((p) => (ArrayBuffer.isView(p) ? p : Uint8Array.from(p)));
    const out = new Uint8Array(arrs.reduce((a, p) => a + p.length, 0));
    let off = 0;
    for (const p of arrs) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  };

  // ---- 边收边播：把 Opus 包实时封装成 WebM（EBML），交给 MediaSource ----
  const WEBM_TYPE = 'audio/webm; codecs="opus"';
  const uintBytes = (n) => {
    const b = [];
    do {
      b.unshift(n % 256);
      n = Math.floor(n / 256);
    } while (n > 0);
    return b;
  };
  const ebml = (id, ...parts) => {
    const body = bytes(parts);
    let len = 1;
    while (body.length >= 2 ** (7 * len) - 1) len++;
    const size = [];
    for (let i = len - 1, v = body.length; i >= 0; i--, v = Math.floor(v / 256)) size[i] = v % 256;
    size[0] |= 0x80 >> (len - 1);
    return bytes([id.match(/../g).map((h) => parseInt(h, 16)), size, body]);
  };

  function webmInit() {
    const enc = new TextEncoder();
    const rate48k = new Uint8Array(8);
    new DataView(rate48k.buffer).setFloat64(0, 48000);
    return bytes([
      ebml('1A45DFA3', ebml('4286', [1]), ebml('42F7', [1]), ebml('42F2', [4]), ebml('42F3', [8]),
        ebml('4282', enc.encode('webm')), ebml('4287', [4]), ebml('4285', [2])),
      [0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], // Segment，长度未知（边收边写）
      ebml('1549A966', ebml('2AD7B1', uintBytes(1e6)), ebml('4D80', enc.encode('tts-claude')), ebml('5741', enc.encode('tts-claude'))),
      ebml('1654AE6B', ebml('AE', ebml('D7', [1]), ebml('73C5', [1]), ebml('83', [2]), ebml('86', enc.encode('A_OPUS')),
        ebml('63A2', opusHead()), ebml('E1', ebml('B5', rate48k), ebml('9F', [1])))),
    ]);
  }

  // 一个 Cluster：startMs 是它的起始时间（毫秒），每个包带相对时间 ms
  function webmCluster(blocks, startMs) {
    return ebml('1F43B675', ebml('E7', uintBytes(startMs)),
      ...blocks.map(({ data, ms }) => ebml('A3', [0x81, (ms >> 8) & 0xff, ms & 0xff, 0x80], data)));
  }

  const canStream = () => typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(WEBM_TYPE);

  // 让 audio 一边接收一边播放。浏览器不支持时返回 null，调用方退回到“收完再播”。
  function createMseStream(audio) {
    if (!canStream()) return null;
    const ms = new MediaSource();
    const queue = [webmInit()];
    const stream = { failed: false };
    let sb = null;
    let ended = false;
    let batch = [];
    let batchStartMs = 0;
    let totalSamples = 0;
    const fail = () => {
      stream.failed = true;
    };
    const pump = () => {
      if (!sb || sb.updating || stream.failed) return;
      // 进度条：总长 = 已收到的长度 + 0.5 秒，边收边变长。多出的 0.5 秒让播放追上时只是“等数据”，
      // 不会被当成播完；收完后 endOfStream() 会把总长修正成实际长度。
      if (!ended && sb.buffered.length) {
        try {
          ms.duration = sb.buffered.end(sb.buffered.length - 1) + 0.5;
        } catch {}
      }
      if (queue.length) {
        try {
          sb.appendBuffer(queue.shift());
        } catch {
          fail();
        }
      } else if (ended && ms.readyState === 'open') {
        try {
          ms.endOfStream(); // 收完：总长修正成实际长度
        } catch {}
      }
    };
    ms.addEventListener(
      'sourceopen',
      () => {
        URL.revokeObjectURL(audio.src);
        try {
          sb = ms.addSourceBuffer(WEBM_TYPE);
        } catch {
          fail();
          return;
        }
        sb.addEventListener('updateend', pump);
        sb.addEventListener('error', fail);
        pump();
      },
      { once: true },
    );
    audio.src = URL.createObjectURL(ms);

    const flushBatch = () => {
      if (!batch.length) return;
      queue.push(webmCluster(batch, batchStartMs));
      batch = [];
      pump();
    };
    stream.push = (packet) => {
      const t = Math.round(totalSamples / 48);
      if (!batch.length) batchStartMs = t;
      batch.push({ data: packet, ms: t - batchStartMs });
      totalSamples += opusSamples(packet);
      if (batch.length >= 10) flushBatch(); // 每 0.2 秒一个 Cluster
    };
    stream.end = () => {
      flushBatch();
      ended = true;
      pump();
    };
    return stream;
  }

  // ---- 把 Opus 包封装成 Ogg Opus 文件（RFC 7845），用于下载 ----
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let r = i << 24;
      for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
      t[i] = r >>> 0;
    }
    return t;
  })();

  function crc32(data) {
    let c = 0;
    for (let i = 0; i < data.length; i++) c = ((c << 8) ^ CRC_TABLE[((c >>> 24) ^ data[i]) & 0xff]) >>> 0;
    return c;
  }

  function oggPage(packets, granule, serial, seq, flags) {
    const lacing = [];
    for (const p of packets) {
      let n = p.length;
      while (n >= 255) {
        lacing.push(255);
        n -= 255;
      }
      lacing.push(n);
    }
    const size = packets.reduce((a, p) => a + p.length, 0);
    const pg = new Uint8Array(27 + lacing.length + size);
    const dv = new DataView(pg.buffer);
    pg.set([0x4f, 0x67, 0x67, 0x53]); // "OggS"
    pg[5] = flags;
    dv.setBigUint64(6, BigInt(granule), true);
    dv.setUint32(14, serial, true);
    dv.setUint32(18, seq, true);
    pg[26] = lacing.length;
    pg.set(lacing, 27);
    let off = 27 + lacing.length;
    for (const p of packets) {
      pg.set(p, off);
      off += p.length;
    }
    dv.setUint32(22, crc32(pg), true);
    return pg;
  }

  function muxOggOpus(packets) {
    const enc = new TextEncoder();
    const serial = (Math.random() * 0xffffffff) >>> 0;
    const vendor = enc.encode('tts-claude');
    const tags = new Uint8Array(16 + vendor.length);
    tags.set(enc.encode('OpusTags'));
    new DataView(tags.buffer).setUint32(8, vendor.length, true);
    tags.set(vendor, 12);

    const pages = [oggPage([opusHead()], 0, serial, 0, 0x02), oggPage([tags], 0, serial, 1, 0)];
    let seq = 2;
    let granule = 0;
    let batch = [];
    let segs = 0;
    for (const p of packets) {
      const need = Math.floor(p.length / 255) + 1;
      if (batch.length && (segs + need > 255 || batch.length >= 50)) {
        pages.push(oggPage(batch, granule, serial, seq++, 0));
        batch = [];
        segs = 0;
      }
      batch.push(p);
      segs += need;
      granule += opusSamples(p);
    }
    pages.push(oggPage(batch, granule, serial, seq++, 0x04));
    return new Blob(pages, { type: 'audio/ogg; codecs=opus' });
  }

  // text → 播放器。onStatus 用来显示进度
  async function speak(text, voiceName, signal, abort, onStatus) {
    const { voice, language } = voiceName ? AIRY : pageVoice();
    const t = startTrack({ onReplaced: abort });
    onStatus('连接中…');
    const onPacket = (p) => {
      t.push(p);
      onStatus(`生成中… ${(t.samples / 48000).toFixed(1)} 秒`);
    };

    const params = new URLSearchParams({ output_format: 'opus_48000_32', voice, tts_speed: '1.00', client_platform: 'web_claude_ai' });
    if (language) params.set('language', language);
    const org = getOrgUuid();
    if (org) {
      params.set('organization_uuid', org);
      params.set('speech_backend', 'claudeai-speech');
    }
    let r = await openStream(params, text, signal, onPacket);
    // 与官方前端相同：指定的语音后端不可用（4421）时，去掉 speech_backend 重试一次
    if (r.code === 4421 && !r.gotMessage && params.has('speech_backend')) {
      params.delete('speech_backend');
      r = await openStream(params, text, signal, onPacket);
    }
    t.end();

    const problem = r.error || (r.complete ? '' : `连接关闭（code ${r.code}${CLOSE_HINTS[r.code] ? `：${CLOSE_HINTS[r.code]}` : ''}）`);
    const secs = (t.samples / 48000).toFixed(1);
    if (!t.samples) onStatus(`失败：${problem || '没有收到音频'}`);
    else onStatus(problem ? `只生成了一部分（${secs} 秒）：${problem}` : `完成：${secs} 秒`);
  }

  // =====================================================================
  // 四、界面：右侧边缘中上部（避开输入框和顶栏的按钮）。“文字转语音”按钮（打开生成面板）和音色下拉常驻；播放器有音频时才出现
  // =====================================================================

  const el = (tag, css, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.style.cssText = css;
    node.append(...children);
    return node;
  };
  const time = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  // ---- 播放器 ----
  const iconCss = 'all:unset;cursor:pointer;text-align:center;min-width:22px;height:22px;line-height:22px;border-radius:6px;';
  const rangeCss = 'min-width:0;margin:0;height:14px;accent-color:#d97757;cursor:pointer;';
  const iconButton = (text, title, onclick, css = '') => {
    const b = el('button', iconCss + css, { type: 'button', textContent: text, title, onclick });
    b.setAttribute('aria-label', title);
    return b;
  };
  const playButton = iconButton('', '播放', () => (audio.paused ? play() : audio.pause()), 'font-size:14px;');
  const timeText = el('span', 'flex:1;font-variant-numeric:tabular-nums;');
  const download = el('a', iconCss, { textContent: '↓', title: '下载 .ogg' });
  const closeButton = iconButton('×', '关闭播放器', () => closeTrack(), 'font-size:16px;');
  const seek = el('input', rangeCss + 'width:100%;', { type: 'range', min: 0, step: 'any', title: '进度' });
  seek.oninput = () => { audio.currentTime = Number(seek.value); };
  const rateButton = iconButton('', '点击恢复 1×', () => setRate(1), 'min-width:36px;');
  const volumeInput = el('input', rangeCss + 'flex:1;', { type: 'range', min: 0, max: 100, title: '音量' });
  volumeInput.value = volume;
  volumeInput.oninput = () => {
    volume = Number(volumeInput.value);
    localStorage.setItem(VOLUME_KEY, String(volume));
    applyVolume();
  };
  const rowCss = 'display:flex;align-items:center;gap:4px;';
  const player = el('div',
    'display:none;flex-direction:column;gap:6px;box-sizing:border-box;width:188px;padding:8px 10px;border-radius:12px;' +
    'background:rgba(30,30,30,.94);color:#fff;font:12px/1 system-ui,sans-serif;user-select:none;box-shadow:0 4px 16px rgba(0,0,0,.25);', {},
    el('div', rowCss, {}, playButton, timeText, download, closeButton),
    seek,
    el('div', rowCss, {},
      iconButton('−', '减速', () => setRate(rate - STEP)), rateButton, iconButton('+', '加速', () => setRate(rate + STEP)),
      volumeInput));

  function setRate(r) {
    rate = clampRate(r);
    localStorage.setItem(RATE_KEY, String(rate));
    audio.defaultPlaybackRate = audio.playbackRate = rate;
    render();
  }

  function render() {
    player.style.display = track ? 'flex' : 'none';
    if (!track) return;
    const total = Number.isFinite(audio.duration) ? audio.duration : 0;
    playButton.textContent = audio.paused ? '►' : '❚❚';
    playButton.title = audio.paused ? '播放' : '暂停';
    playButton.setAttribute('aria-label', playButton.title);
    timeText.textContent = `${time(audio.currentTime)} / ${time(total)}${track.done ? '' : '…'}`;
    seek.max = total;
    seek.value = audio.currentTime;
    rateButton.textContent = `${rate}×`;
    download.style.visibility = track.url ? 'visible' : 'hidden';
    if (track.url && download.href !== track.url) {
      download.href = track.url;
      download.download = `claude-tts-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.ogg`;
    }
  }

  // ---- 文字转语音面板 ----
  const fieldCss = 'padding:5px 8px;border:1px solid #ccc;border-radius:8px;background:#fff;color:#222;font:inherit;';
  const textArea = el('textarea', fieldCss + 'width:100%;box-sizing:border-box;resize:vertical;', { rows: 6, placeholder: '输入要朗读的文字…' });
  const goButton = el('button', fieldCss + 'cursor:pointer;', { type: 'button', textContent: '生成语音' });
  const status = el('div', 'min-height:1.4em;font-size:12px;color:#666;');
  const panel = el('div',
    'display:none;flex-direction:column;gap:8px;box-sizing:border-box;width:340px;padding:12px;border:1px solid #ddd;border-radius:12px;' +
    'background:#fff;color:#222;font:14px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.18);', {},
    textArea, goButton, status);

  let generating = null; // 正在生成时的 AbortController，此时按钮变成“停止生成”
  goButton.onclick = async () => {
    if (generating) {
      generating.abort();
      return;
    }
    const text = textArea.value.trim();
    if (!text) {
      status.textContent = '请先输入文字';
      return;
    }
    const controller = (generating = new AbortController());
    goButton.textContent = '停止生成';
    try {
      await speak(text, voiceSelect.value, controller.signal, () => controller.abort(), (s) => { status.textContent = s; });
    } catch (e) {
      status.textContent = `失败：${e.message}`;
    } finally {
      generating = null;
      goButton.textContent = '生成语音';
    }
  };

  const toggle = el('button',
    'all:unset;cursor:pointer;padding:6px 10px;border-radius:999px;background:rgba(30,30,30,.88);color:#fff;font:12px/1 system-ui,sans-serif;opacity:.5;',
    { type: 'button', textContent: '文字转语音' });
  toggle.onclick = () => {
    const open = panel.style.display === 'none';
    panel.style.display = open ? 'flex' : 'none';
    toggle.style.opacity = open ? '1' : '.5';
    if (open) textArea.focus();
  };

  // ---- 音色下拉：自带朗读和文字转语音共用，下一次朗读时生效 ----
  const defaultOption = new Option('', '');
  function showDefaultVoice() {
    const { voice } = pageVoice();
    defaultOption.text = `默认：${voice === 'zh-CN-rouhe' ? '男声（zh-CN-rouhe）' : voice}`;
  }
  showDefaultVoice();
  window.addEventListener('storage', showDefaultVoice); // 别的标签页更新了记录
  const voiceSelect = el('select',
    'margin:0;border:0 solid transparent;border-right-width:8px;cursor:pointer;padding:4px 4px 4px 6px;border-radius:999px;background:rgba(30,30,30,.88);color:#fff;font:12px/1 system-ui,sans-serif;opacity:.5;',
    { title: '音色（自带朗读和文字转语音都用它）' }, defaultOption, new Option('Airy：女声', 'Airy'));
  voiceSelect.value = localStorage.getItem(VOICE_KEY) || '';
  if (voiceSelect.selectedIndex < 0) voiceSelect.value = ''; // 以前存的音色已经删掉了
  voiceSelect.onchange = () => {
    localStorage.setItem(VOICE_KEY, voiceSelect.value);
    voiceSelect.blur(); // 否则选完接着打字会误改音色
  };

  const root = el('div',
    'position:fixed;right:12px;top:25%;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:8px;pointer-events:none;', {},
    toggle, voiceSelect, panel, player);
  for (const node of [panel, player, toggle, voiceSelect]) node.style.pointerEvents = 'auto';
  root.addEventListener('keydown', (e) => e.stopPropagation()); // 在面板里打字时不触发网页快捷键

  applyVolume();
  // 挂在 <html> 下而不是 <body> 里，避免被 React 重渲染清掉
  const mount = () => document.documentElement.append(root);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
