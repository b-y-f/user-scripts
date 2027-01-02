// ==UserScript==
// @name         Claude 朗读增强
// @namespace    local.claude-toolkit
// @version      2.12
// @description  claude.ai 朗读增强（只在 /chat/ 和 /code 页面生效）：① 迷你播放器，接管自带朗读和自己生成的语音（播放/暂停、进度、倍速、音量、下载，与网页按钮双向同步）② 文字转语音（边收边播）③ 自带朗读遇到表格时跳过，只说“请参见表格”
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
      // 浏览器不支持边收边播，或中途出错（比如音频太长，缓冲区满了）时，换成完整的文件，接着原来的位置播
      if (!t.stream || t.stream.failed || audio.error) {
        const pos = audio.currentTime;
        const paused = t.stream && audio.paused;
        audio.src = t.url;
        audio.currentTime = pos;
        if (!paused) play();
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
  // 网页的做法：用 fetch（以前是 WebSocket，两种都接管）收 Opus 包 → 解码成小块 → 用 AudioBufferSourceNode 按 ctx.currentTime 排队播放，
  // 暂停/继续是 ctx.suspend()/resume()。
  // 这里的做法：把同样的 Opus 包抄一份给上面的播放器；网页那边的小块不真的出声，
  // 它看到的 currentTime 和 ended 事件都由播放器的进度推算，所以网页按钮的状态和播放器一致。
  // =====================================================================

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
      const ws = Reflect.construct(target, args, newTarget);
      try {
        watchSocket(ws);
      } catch (e) {
        console.warn('[Claude 朗读增强] 接管朗读失败，按网页原样播放', e);
      }
      return ws;
    },
  });

  const nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    let stream = null;
    try {
      stream = watchFetch(input, init);
    } catch (e) {
      console.warn('[Claude 朗读增强] 接管朗读失败，按网页原样播放', e);
    }
    return stream || nativeFetch.apply(this, arguments);
  };

  // 只在 /chat/… 和 /code、/code/… 生效，但 @match 必须是全站：从首页发消息会站内跳到 /chat/，不刷新页面，只匹配这些网址的话脚本不会加载
  const onActivePage = () => /^\/(chat\/|code(\/|$))/.test(location.pathname);

  // 是要接管的朗读请求就准备好播放器，返回收到数据时要调用的函数，否则返回 null。
  // endPage：让网页以为已经收完
  function takeOver(url, endPage) {
    if (!url.pathname.endsWith('/text_to_speech/text_stream')) return null;
    if (!onActivePage()) {
      if (latest?.ctx) { // 网页可能复用同一个 AudioContext，还给它
        owners.delete(latest.ctx);
        delete latest.ctx.currentTime;
      }
      latest = null; // 否则网页自己的声音可能被当成上一次朗读的，变成没声音
      return null;
    }
    if (!url.searchParams.get('output_format')?.startsWith('opus_48000') || !canStream()) return null;

    const click = lastClick && performance.now() - lastClick.at < 1000 ? lastClick : null;
    const prev = track?.native && !track.packets.length ? track.native : null; // 网页换后端重连时沿用原来的按钮
    const native = {
      btn: click?.btn || prev?.btn, idleLabel: click ? click.idleLabel : prev?.idleLabel, noClick: false,
      endPage, received: false, heard: false, ctx: null, paused: false, over: false, overAt: 0, clock: 0, maxPos: 0, chunks: [], nextEnd: 0,
    };
    const t = startTrack({ native });
    latest = native;
    const end = () => {
      native.received = true;
      t.end();
    };
    let closed = false;
    return {
      audio: (packet) => {
        native.heard = true;
        t.push(packet);
      },
      text: (data) => {
        if (data.includes('"SpeechComplete"')) end();
      },
      // 4421：网页会换后端重连，先留着播放器等新连接接手
      close: (code) => {
        if (closed) return;
        closed = true;
        if (code === 4421) setTimeout(end, 3000);
        else end();
      },
    };
  }

  function watchSocket(ws) {
    const tap = takeOver(new URL(ws.url), () => {
      ws.dispatchEvent(new MessageEvent('message', { data: SPEECH_COMPLETE }));
      ws.close();
    });
    if (!tap) return;
    rewriteTables(ws);
    ws.addEventListener('message', ({ data }) => {
      if (data instanceof ArrayBuffer) tap.audio(new Uint8Array(data.slice(0)));
      else if (typeof data === 'string') tap.text(data);
    });
    ws.addEventListener('close', ({ code }) => tap.close(code));
  }

  const SPEECH_COMPLETE = '{"type":"SpeechComplete"}';

  // fetch 版：请求和响应的内容都是一串 WebSocket 帧，发送的文字一次性放在请求里
  function watchFetch(input, init) {
    if (typeof input !== 'string' && !(input instanceof URL)) return null;
    let endPage = () => {};
    const tap = takeOver(new URL(input, location.href), () => endPage());
    if (!tap) return null;
    return (async () => {
      let res;
      try {
        res = await nativeFetch.call(window, input, { ...init, body: rewriteBody(init?.body) });
      } catch (e) {
        tap.close();
        throw e;
      }
      if (!res.ok || !res.body) {
        tap.close(4421); // 网页可能会重试
        return res;
      }
      const reader = res.body.getReader();
      let over = false;
      const body = new ReadableStream({
        start(page) {
          endPage = () => {
            if (over) return;
            over = true;
            page.enqueue(encodeFrame(SPEECH_COMPLETE));
            page.close();
            reader.cancel().catch(() => {});
          };
          (async () => {
            let rest = new Uint8Array(0);
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (over || done) break;
                const buf = new Uint8Array(rest.length + value.length);
                buf.set(rest);
                buf.set(value, rest.length);
                const { frames, used } = decodeFrames(buf);
                for (const { op, data } of frames) {
                  if (op === 2) tap.audio(data);
                  else if (op === 1) tap.text(new TextDecoder().decode(data));
                  else if (op === 8) tap.close(data[0] * 256 + data[1]);
                }
                rest = buf.slice(used);
                if (used) page.enqueue(buf.slice(0, used)); // 只转交完整的帧，这样随时可以插入结束帧
              }
              tap.close();
              if (!over) page.close();
            } catch (e) {
              tap.close();
              if (!over) page.error(e);
            }
            over = true;
          })();
        },
        cancel(reason) {
          over = true;
          tap.close();
          return reader.cancel(reason);
        },
      });
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    })();
  }

  // WebSocket 帧：类型 1 字节，长度 1、3 或 9 字节，掩码 4 字节（只有发送的帧有），内容。末尾不完整的帧不算在 used 里
  function decodeFrames(buf) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.length);
    const frames = [];
    let used = 0;
    while (used + 2 <= buf.length) {
      const masked = buf[used + 1] & 128;
      let len = buf[used + 1] & 127;
      let p = used + 2 + (len === 126 ? 2 : len === 127 ? 8 : 0);
      if (p > buf.length) break;
      if (len === 126) len = view.getUint16(used + 2);
      else if (len === 127) len = Number(view.getBigUint64(used + 2));
      const mask = masked ? buf.slice(p, p + 4) : null;
      if (masked) p += 4;
      if (p + len > buf.length) break;
      const data = buf.slice(p, p + len);
      if (mask) data.forEach((b, i) => { data[i] = b ^ mask[i % 4]; });
      frames.push({ op: buf[used] & 15, data });
      used = p + len;
    }
    return { frames, used };
  }

  // 文本帧，内容不超过 65535 字节；masked：发给服务器的帧要带掩码（全 0 即内容不变）
  function encodeFrame(text, masked = false) {
    const data = new TextEncoder().encode(text);
    const flag = masked ? 128 : 0;
    const size = data.length < 126 ? [flag | data.length] : [flag | 126, data.length >> 8, data.length & 255];
    return new Uint8Array([0x81, ...size, ...(masked ? [0, 0, 0, 0] : []), ...data]);
  }

  // 网页读表格时只是把 | 换成空格，一行行直接念，听不懂，所以跳过
  function rewriteChunks(chunks) {
    try {
      const text = chunks.map((c) => JSON.parse(c).text).join('');
      const spoken = skipTables(text);
      if (spoken !== text) return splitText(spoken).map((t) => JSON.stringify({ type: 'text_chunk', text: t }));
    } catch (e) {
      console.warn('[Claude 朗读增强] 改写表格失败，按网页原样朗读', e);
    }
    return chunks;
  }

  // fetch 版：改写请求里的文字帧
  function rewriteBody(body) {
    if (!(body instanceof Uint8Array)) return body;
    const messages = decodeFrames(body).frames.map(({ data }) => new TextDecoder().decode(data));
    const isText = (m) => m.startsWith('{"type":"text_chunk"');
    const chunks = messages.filter(isText);
    const out = rewriteChunks(chunks);
    if (out === chunks) return body;
    return new Blob([...out, ...messages.filter((m) => !isText(m))].map((m) => encodeFrame(m, true)));
  }

  // WebSocket 版：先攒着网页要发的文字，等它发 close_stream 时一起改写再发（表格可能跨好几段）
  function rewriteTables(ws) {
    const chunks = [];
    const send = (data) => NativeWebSocket.prototype.send.call(ws, data);
    ws.send = (data) => {
      if (typeof data === 'string' && data.startsWith('{"type":"text_chunk"')) {
        chunks.push(data);
        return;
      }
      if (typeof data === 'string' && data.startsWith('{"type":"close_stream"')) {
        rewriteChunks(chunks.splice(0)).forEach(send);
      }
      send(data);
    };
  }

  // 网页发出的表格：表头一行、空行、每行数据一行，行首和行尾各两个空格（全文末尾的可能被去掉）。整张换成一句话
  function skipTables(text) {
    return text.replace(/^.* {2}\n\n(?: {2}.*(?: {2}\n|(?![^])))+/gm, '请参见表格。\n');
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
    n.endPage();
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
    if (latest?.heard && !latest.ctx && ctx !== actx && onActivePage()) claim(ctx, latest);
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
  async function speak(text, signal, abort, onStatus) {
    const t = startTrack({ onReplaced: abort });
    onStatus('连接中…');
    const onPacket = (p) => {
      t.push(p);
      onStatus(`生成中… ${(t.samples / 48000).toFixed(1)} 秒`);
    };

    const params = new URLSearchParams({ output_format: 'opus_48000_32', voice: 'zh-CN-rouhe', language: 'zh-CN', tts_speed: '1.00', client_platform: 'web_claude_ai' });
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
  // 四、界面：右侧边缘中上部（避开输入框和顶栏的按钮）。圆形按钮（打开文字转语音面板）常驻；播放器有音频时才出现，倍速、音量收在“更多”里
  // =====================================================================

  // 用 adoptedStyleSheets 而不是 <style>，不受网页 CSP 限制；选择器都带 #claude-tts，盖过网页自己的样式
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    #claude-tts { --bg:#fff; --fg:#1f1e1d; --dim:#6b6a65; --line:rgba(31,30,29,.14); --hover:rgba(31,30,29,.07); --err:#b3261e; --accent:#d97757;
      position:fixed; right:12px; top:25%; z-index:2147483647; display:flex; flex-direction:column; align-items:flex-end; gap:8px;
      pointer-events:none; color:var(--fg); font:13px/1.45 system-ui,sans-serif; text-align:left; }
    #claude-tts.dark { --bg:#30302e; --fg:#faf9f5; --dim:#b8b5a9; --line:rgba(250,249,245,.16); --hover:rgba(250,249,245,.1); --err:#f4a79d; }
    #claude-tts > .toggle, #claude-tts > .card { pointer-events:auto; }
    #claude-tts button, #claude-tts a, #claude-tts input, #claude-tts textarea { all:unset; box-sizing:border-box; -webkit-tap-highlight-color:transparent; }
    #claude-tts button, #claude-tts a { flex:none; display:inline-flex; align-items:center; justify-content:center; min-width:32px; height:32px; border-radius:8px; color:var(--dim); cursor:pointer; user-select:none; }
    #claude-tts :is(button, a):hover, #claude-tts button[aria-expanded=true] { background:var(--hover); color:var(--fg); }
    #claude-tts :is(button, a, input):focus-visible { outline:2px solid var(--fg); outline-offset:1px; }
    #claude-tts svg { display:block; flex:none; width:18px; height:18px; fill:none; stroke:currentColor; stroke-width:1.75; stroke-linecap:round; stroke-linejoin:round; }
    #claude-tts .card { box-sizing:border-box; width:264px; max-width:calc(100vw - 24px); padding:8px; border:1px solid var(--line); border-radius:12px; background:var(--bg); box-shadow:0 2px 12px rgba(0,0,0,.08); }
    #claude-tts .card:has(textarea:focus-visible) { border-color:var(--dim); }
    #claude-tts .row { display:flex; align-items:center; gap:4px; }
    #claude-tts .grow { flex:1; min-width:0; }
    #claude-tts .toggle { border:1px solid var(--line); border-radius:50%; background:var(--bg); }
    #claude-tts .toggle:hover, #claude-tts .toggle[aria-expanded=true] { background:linear-gradient(var(--hover),var(--hover)) var(--bg); }
    #claude-tts a[aria-disabled=true] { background:none; color:var(--dim); opacity:.4; cursor:default; }
    #claude-tts .dots svg { stroke-width:3; }
    #claude-tts .play { color:var(--fg); }
    #claude-tts .play svg { fill:currentColor; }
    #claude-tts .time { font-size:12px; color:var(--dim); font-variant-numeric:tabular-nums; white-space:nowrap; }
    #claude-tts .rate { min-width:44px; color:var(--fg); font-size:12px; font-variant-numeric:tabular-nums; }
    #claude-tts .more { margin-top:4px; padding-top:4px; border-top:1px solid var(--line); }
    #claude-tts .volume { color:var(--dim); padding-left:7px; gap:8px; }
    #claude-tts input { display:block; width:100%; height:24px; cursor:pointer; border-radius:6px; --x:calc(6px + (100% - 12px) * var(--p, 0));
      background:linear-gradient(var(--accent),var(--accent)) 0 50%/var(--x) 3px no-repeat, linear-gradient(var(--line),var(--line)) 0 50%/100% 3px no-repeat; }
    #claude-tts input::-webkit-slider-thumb { -webkit-appearance:none; width:12px; height:12px; border-radius:50%; background:var(--accent); }
    #claude-tts input::-moz-range-thumb { width:12px; height:12px; border:0; border-radius:50%; background:var(--accent); }
    #claude-tts textarea { display:block; width:100%; height:112px; min-height:64px; max-height:40vh; padding:4px 6px; overflow:auto; resize:vertical; white-space:pre-wrap; overflow-wrap:break-word; font-size:14px; line-height:1.5; cursor:text; }
    #claude-tts textarea::placeholder { color:var(--dim); opacity:1; }
    #claude-tts .foot { margin-top:8px; align-items:flex-end; gap:8px; }
    #claude-tts .status { padding:0 0 6px 6px; font-size:12px; color:var(--dim); overflow-wrap:anywhere; }
    #claude-tts .status.err { color:var(--err); }
    #claude-tts .go { padding:0 12px; border:1px solid var(--fg); background:var(--fg); color:var(--bg); }
    #claude-tts .go:hover { background:var(--fg); color:var(--bg); opacity:.88; }
    #claude-tts .go.stop { border-color:var(--line); background:none; color:var(--fg); }
    #claude-tts[hidden], #claude-tts [hidden] { display:none; }
    @media (pointer:coarse) { #claude-tts .card { width:296px; } #claude-tts button, #claude-tts a { min-width:40px; height:40px; } #claude-tts input { height:32px; } #claude-tts textarea { font-size:16px; } }
    @media (max-height:600px) { #claude-tts { top:64px; } #claude-tts textarea { height:64px; } }
    @media (prefers-reduced-motion:no-preference) { #claude-tts :is(button, a) { transition:background-color .12s, color .12s; } }
  `);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];

  const el = (tag, className, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.className = className;
    node.append(...children);
    return node;
  };
  const time = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  // 24×24 线性图标
  const ICONS = {
    voice: 'M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2',
    play: 'M8 5.5v13L18.5 12z',
    pause: 'M8 6h1.5v12H8zM14.5 6H16v12h-1.5z',
    more: 'M5.5 12h.01M12 12h.01M18.5 12h.01',
    close: 'M7 7l10 10M17 7L7 17',
    minus: 'M7 12h10',
    plus: 'M7 12h10M12 7v10',
    download: 'M12 5v10M8 11l4 4 4-4M6 19h12',
    volume: 'M4 10v4h3l5 4V6l-5 4zM16 9a4.2 4.2 0 0 1 0 6',
  };
  const SVG = 'http://www.w3.org/2000/svg';
  const icon = (name) => {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.append(document.createElementNS(SVG, 'path'));
    svg.firstChild.setAttribute('d', ICONS[name]);
    return svg;
  };
  const label = (node, text) => {
    node.title = text;
    node.setAttribute('aria-label', text);
    return node;
  };
  const button = (content, title, onclick, className = '') => label(el('button', className, { type: 'button', onclick }, content), title);
  // 点按钮展开或收起 target
  const disclose = (btn, target, open) => {
    target.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
  };
  const fill = (input) => input.style.setProperty('--p', Number(input.value) / (Number(input.max) || 1)); // 滑块左侧的填充

  // ---- 播放器 ----
  const playButton = button(icon('play'), '播放', () => (audio.paused ? play() : audio.pause()), 'play');
  const timeText = el('span', 'time grow');
  const download = el('a', '', {}, icon('download'));
  download.setAttribute('role', 'link'); // 没有 href 时也让读屏软件认得它
  const seek = label(el('input', '', { type: 'range', min: 0, step: 'any' }), '进度');
  seek.oninput = () => { audio.currentTime = Number(seek.value); };
  const rateButton = button('', '点击恢复 1×', () => setRate(1), 'rate');
  const volumeInput = label(el('input', 'grow', { type: 'range', min: 0, max: 100 }), '音量');
  volumeInput.value = volume;
  fill(volumeInput);
  volumeInput.oninput = () => {
    volume = Number(volumeInput.value);
    localStorage.setItem(VOLUME_KEY, String(volume));
    applyVolume();
    fill(volumeInput);
  };
  const more = el('div', 'more', {},
    el('div', 'row', {},
      button(icon('minus'), '减速', () => setRate(rate - STEP)), rateButton, button(icon('plus'), '加速', () => setRate(rate + STEP))),
    el('div', 'row volume', {}, icon('volume'), volumeInput));
  const moreButton = button(icon('more'), '更多：倍速、音量', () => disclose(moreButton, more, more.hidden), 'dots');
  disclose(moreButton, more, false);
  const player = el('div', 'card', { hidden: true },
    el('div', 'row', {}, playButton, timeText, download, moreButton, button(icon('close'), '关闭播放器', () => closeTrack())),
    seek, more);

  function setRate(r) {
    rate = clampRate(r);
    localStorage.setItem(RATE_KEY, String(rate));
    audio.defaultPlaybackRate = audio.playbackRate = rate;
    render();
  }

  function render() {
    player.hidden = !track;
    if (!track) return;
    const total = Number.isFinite(audio.duration) ? audio.duration : 0;
    playButton.querySelector('path').setAttribute('d', audio.paused ? ICONS.play : ICONS.pause);
    label(playButton, audio.paused ? '播放' : '暂停');
    timeText.textContent = `${time(audio.currentTime)} / ${time(total)}${track.done ? '' : '…'}`;
    seek.max = total;
    seek.value = audio.currentTime;
    seek.setAttribute('aria-valuetext', timeText.textContent);
    fill(seek);
    rateButton.textContent = `${rate}×`;
    // 收完才能下载；之前没有 href，点击和键盘都不会触发
    label(download, track.url ? '下载 .ogg' : '缓冲完成后可下载');
    download.setAttribute('aria-disabled', String(!track.url));
    if (!track.url) {
      download.removeAttribute('href');
      download.removeAttribute('download');
    } else if (download.href !== track.url) {
      download.href = track.url;
      download.download = `claude-tts-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.ogg`;
    }
  }

  // ---- 文字转语音面板 ----
  const textArea = el('textarea', '', { placeholder: '输入要朗读的文字…' });
  textArea.setAttribute('aria-label', '要朗读的文字');
  const goButton = el('button', 'go', { type: 'button', textContent: '生成语音' });
  const status = el('div', 'status grow');
  const setStatus = (s) => {
    status.setAttribute('aria-live', s.startsWith('生成中') ? 'off' : 'polite'); // 秒数一直在变，不逐次播报
    status.classList.toggle('err', /^(失败|只生成)/.test(s) && !s.endsWith('已停止')); // 自己停的不算出错
    status.textContent = s;
  };
  const panel = el('div', 'card', {}, textArea, el('div', 'row foot', {}, status, goButton));

  let generating = null; // 正在生成时的 AbortController，此时按钮变成“停止生成”
  goButton.onclick = async () => {
    if (generating) {
      generating.abort();
      return;
    }
    const text = textArea.value.trim();
    if (!text) {
      setStatus('请先输入文字');
      textArea.focus();
      return;
    }
    const controller = (generating = new AbortController());
    goButton.textContent = '停止生成';
    goButton.classList.add('stop');
    try {
      await speak(text, controller.signal, () => controller.abort(), setStatus);
    } catch (e) {
      setStatus(`失败：${e.message}`);
    } finally {
      generating = null;
      goButton.textContent = '生成语音';
      goButton.classList.remove('stop');
    }
  };

  const toggle = button(icon('voice'), '文字转语音', () => {
    disclose(toggle, panel, panel.hidden);
    if (!panel.hidden) textArea.focus();
  }, 'toggle');
  disclose(toggle, panel, false);

  const root = el('div', '', { id: 'claude-tts' }, toggle, panel, player);
  root.addEventListener('keydown', (e) => e.stopPropagation()); // 在面板里打字时不触发网页快捷键

  // 跟随网页的浅色/深色：直接看网页背景的亮度，不依赖它用什么标记；背景透明时看正文是不是浅色字
  const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const brightness = (color) => { // 0–255，透明时为 null
    pixel.clearRect(0, 0, 1, 1);
    pixel.fillStyle = color;
    pixel.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
    return a > 127 ? r * 0.3 + g * 0.6 + b * 0.1 : null;
  };
  function syncTheme() {
    const body = getComputedStyle(document.body);
    const back = brightness(body.backgroundColor) ?? brightness(getComputedStyle(document.documentElement).backgroundColor);
    root.classList.toggle('dark', back === null ? brightness(body.color) > 127 : back < 128);
  }
  const themeChanged = () => setTimeout(syncTheme, 300); // 等网页的变色过渡结束

  // 离开生效的页面：藏起界面并停掉播放；回来再显示。事件触发时 location 已经更新
  window.navigation?.addEventListener('currententrychange', () => {
    root.hidden = !onActivePage();
    if (root.hidden) closeTrack(true);
  });

  applyVolume();
  // 挂在 <html> 下而不是 <body> 里，避免被 React 重渲染清掉
  const mount = () => {
    root.hidden = !onActivePage(); // 脚本启动前网页可能已经跳走
    document.documentElement.append(root);
    syncTheme();
    for (const node of [document.documentElement, document.body]) new MutationObserver(themeChanged).observe(node, { attributes: true });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', themeChanged);
    window.addEventListener('load', syncTheme);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
