/*
 * 早押しボタン
 *
 * 通信: MQTT over WebSocket (公開ブローカー) を基本経路とし、同じLAN内などで
 * WebRTC DataChannel が張れれば P2P 経路も併用する。両経路に同じメッセージを流し、
 * 先に着いたほうを使う（ID で重複排除）。
 * 公平性: 子機は親機の時計とのズレを測り、「押した瞬間の親機時刻」を送る。
 * 親機は到着順ではなくその時刻順で順位を決めるので、回線の遅い端末が不利にならない。
 */
(function () {
  'use strict';

  // ------------------------------------------------------------------ 共通
  var PROTO = 'hayaoshi-btn/v1/';
  var BROKERS = [
    { name: 'EMQX 公開サーバー', url: 'wss://broker.emqx.io:8084/mqtt' },
    { name: 'HiveMQ 公開サーバー', url: 'wss://broker.hivemq.com:8884/mqtt' },
    { name: 'Mosquitto テストサーバー', url: 'wss://test.mosquitto.org:8081/mqtt' }
  ];
  var ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  var MODE_LABEL = {
    single: 'シングルチャンス', double: 'ダブルチャンス（2着判定）',
    all: '全順位判定', endless: 'エンドレスチャンス'
  };
  var CAPACITY = { single: 1, double: 2, all: Infinity, endless: Infinity };

  var params = new URLSearchParams(location.search);
  // テスト用: ?broker=ws://localhost:8888[,ws://...] で任意のブローカーを使う
  var brokerOverride = params.get('broker');

  var perfBase = Date.now() - performance.now();
  function now() { return perfBase + performance.now(); }

  function $(id) { return document.getElementById(id); }
  function uid(n) {
    var s = '', c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var a = new Uint32Array(n || 8);
    crypto.getRandomValues(a);
    for (var i = 0; i < a.length; i++) s += c[a[i] % c.length];
    return s;
  }
  function load(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
  // すべてのブローカーに同時接続する。どれか1つでも親機と子機の両方から届けば通信できる
  function brokerUrls() {
    if (brokerOverride) return brokerOverride.split(',');
    return BROKERS.map(function (b) { return b.url; });
  }

  var toastTimer;
  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 2600);
  }
  function show(screen) {
    var s = document.querySelectorAll('.screen');
    for (var i = 0; i < s.length; i++) s[i].classList.remove('active');
    $('screen-' + screen).classList.add('active');
  }

  // 押下系は click ではなく touchstart / mousedown で即座に反応させる
  function onPress(el, fn) {
    var last = 0;
    function h(e) {
      if (e.cancelable) e.preventDefault();
      var t = now();
      if (t - last < 250) return;
      last = t;
      el.classList.add('down');
      fn(t, e);
    }
    function up() { el.classList.remove('down'); }
    el.addEventListener('touchstart', h, { passive: false });
    el.addEventListener('mousedown', h);
    el.addEventListener('touchend', up); el.addEventListener('touchcancel', up);
    el.addEventListener('mouseup', up); el.addEventListener('mouseleave', up);
    el.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  }

  // ------------------------------------------------------------------ 音
  var Sound = (function () {
    var ctx = null, master = null, keep = null, vol = load('hayaoshi-vol', 80);
    function ensure() {
      if (!ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        ctx = new AC({ latencyHint: 'interactive' });
        master = ctx.createGain();
        master.gain.value = volGain();
        master.connect(ctx.destination);
      }
      if (ctx.state !== 'running') { try { ctx.resume(); } catch (e) {} }
      return ctx;
    }
    function volGain() { return Math.pow(vol / 100, 2); }
    function tone(freq, start, dur, type, peak, out) {
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type || 'sine'; o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(peak || 0.5, start + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
      o.connect(g); g.connect(out || master);
      o.start(start); o.stop(start + dur + 0.05);
    }
    function play(name) {
      if (!ensure()) return;
      var t = ctx.currentTime + 0.005;
      if (name === 'pin') { // ピーン
        tone(1760, t, 0.9, 'sine', 0.55);
        tone(3520, t, 0.5, 'sine', 0.12);
      } else if (name === 'correct') { // ピンポンピンポン
        var seq = [1318.5, 1046.5, 1318.5, 1046.5];
        for (var i = 0; i < 4; i++) {
          tone(seq[i], t + i * 0.22, 0.42, 'triangle', 0.6);
          tone(seq[i] * 2, t + i * 0.22, 0.2, 'sine', 0.12);
        }
      } else if (name === 'wrong') { // ブー
        var f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 1400; f.connect(master);
        var o1 = ctx.createOscillator(), o2 = ctx.createOscillator(), g = ctx.createGain();
        o1.type = 'sawtooth'; o1.frequency.value = 160; o2.type = 'square'; o2.frequency.value = 161.5;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
        g.gain.setValueAtTime(0.35, t + 0.75);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
        o1.connect(g); o2.connect(g); g.connect(f);
        o1.start(t); o2.start(t); o1.stop(t + 0.95); o2.stop(t + 0.95);
      }
    }
    // ほぼ無音の音を流し続け、OS にページを「再生中」と扱わせて
    // バックグラウンドでの停止・通信切断を起きにくくする
    function keepAlive() {
      if (!ensure() || keep) return;
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 30; g.gain.value = 0.0008;
      o.connect(g); g.connect(ctx.destination); o.start();
      keep = o;
    }
    function unlock() {
      // iOS: 消音スイッチ ON でも鳴らせるよう再生カテゴリにする
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
      if (!ensure()) return;
      var b = ctx.createBuffer(1, 1, 22050), s = ctx.createBufferSource();
      s.buffer = b; s.connect(ctx.destination); s.start(0);
      keepAlive();
    }
    function setVolume(v) {
      vol = Math.max(0, Math.min(100, Math.round(v)));
      save('hayaoshi-vol', vol);
      if (master) master.gain.setTargetAtTime(volGain(), ctx.currentTime, 0.01);
    }
    return {
      play: play, unlock: unlock, setVolume: setVolume,
      get volume() { return vol; },
      get ready() { return !!ctx && ctx.state === 'running'; },
      resume: function () { if (ctx) ensure(); }
    };
  })();

  // ------------------------------------------------------------------ 画面スリープ防止
  var wakeLock = null;
  function requestWake() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    if (wakeLock && !wakeLock.released) return;
    navigator.wakeLock.request('screen').then(function (w) { wakeLock = w; }).catch(function () {});
  }

  // ------------------------------------------------------------------ 通信
  // MQTT と WebRTC をまとめた接続。onMessage(obj, via) に届く。
  function Link(opts) {
    var self = this;
    this.connected = false;
    this.onMessage = opts.onMessage;
    this.onStatus = opts.onStatus || function () {};
    this.subs = opts.subs;
    var client = mqtt.connect(opts.url, {
      clientId: 'hb_' + uid(12),
      keepalive: 15,
      reconnectPeriod: 1000,
      connectTimeout: 8000,
      clean: true,
      resubscribe: true,
      will: opts.will
    });
    this.client = client;
    client.on('connect', function () {
      self.connected = true;
      client.subscribe(self.subs, { qos: 0 });
      self.onStatus(true);
      if (opts.onConnect) opts.onConnect(self);
    });
    client.on('close', function () { if (self.connected) { self.connected = false; self.onStatus(false); } });
    client.on('offline', function () { self.connected = false; self.onStatus(false); });
    client.on('error', function () {});
    client.on('message', function (topic, payload) {
      var obj;
      try { obj = JSON.parse(payload.toString()); } catch (e) { return; }
      self.onMessage(obj, 'mqtt', self);
    });
  }
  Link.prototype.publish = function (topic, obj, retain) {
    if (!this.client) return;
    this.client.publish(topic, JSON.stringify(obj), { qos: 0, retain: !!retain });
  };
  Link.prototype.kick = function () {
    // 復帰時などに即再接続
    if (!this.client) return;
    if (!this.client.connected && !this.client.reconnecting) this.client.reconnect();
  };
  Link.prototype.end = function () { if (this.client) this.client.end(true); this.client = null; };

  // 複数ブローカーへの同時接続。送信は接続中の全経路へ、受信側は ID で重複を捨てる
  function MultiLink(opts) {
    var self = this;
    this.links = opts.urls.map(function (url) {
      return new Link({
        url: url, subs: opts.subs, will: opts.will,
        onConnect: opts.onConnect,
        onStatus: function () { (opts.onStatus || function () {})(self.connected); },
        onMessage: opts.onMessage
      });
    });
  }
  Object.defineProperty(MultiLink.prototype, 'connected', {
    get: function () { return this.count() > 0; }
  });
  MultiLink.prototype.count = function () {
    return this.links.filter(function (l) { return l.connected; }).length;
  };
  MultiLink.prototype.publish = function (topic, obj, retain) {
    this.links.forEach(function (l) { if (l.connected) l.publish(topic, obj, retain); });
  };
  MultiLink.prototype.kick = function () { this.links.forEach(function (l) { l.kick(); }); };
  MultiLink.prototype.end = function () { this.links.forEach(function (l) { l.end(); }); };

  function waitIce(pc, ms) {
    return new Promise(function (resolve) {
      if (pc.iceGatheringState === 'complete') return resolve();
      var t = setTimeout(resolve, ms);
      pc.addEventListener('icegatheringstatechange', function () {
        if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
      });
    });
  }
  function dcSend(dc, obj) {
    if (dc && dc.readyState === 'open') { try { dc.send(JSON.stringify(obj)); return true; } catch (e) {} }
    return false;
  }

  // 復帰時・オンライン復帰時の共通処理
  var resumeHandlers = [];
  function onResume(fn) { resumeHandlers.push(fn); }
  function fireResume() {
    Sound.resume(); requestWake();
    for (var i = 0; i < resumeHandlers.length; i++) resumeHandlers[i]();
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') fireResume(); });
  window.addEventListener('pageshow', fireResume);
  window.addEventListener('online', fireResume);
  window.addEventListener('focus', fireResume);

  // ------------------------------------------------------------------ 親機
  var Host = (function () {
    var KEY = 'hayaoshi-host';
    var st, link, base, peers = {}, timers = [], hs = uid(6), ver = 0, sfxN = 0;
    var seenPid = {}, flash = null, lastSeen = {}, seenOffer = {}, lat = {}, left = {};

    function defaults() {
      return {
        room: uid(6),
        mode: 'single', relock: true, childSound: true, window: 300,
        handicap: {}, // id -> 秒（未指定は無し）
        players: {}   // id -> { name, joined }
      };
    }
    function persist() { save(KEY, st); }

    // ラウンド状態（保存しない）
    var R = { round: 1, start: 0, entries: [], cursor: 0, pending: [], fullSince: null };

    function cap() { return CAPACITY[st.mode]; }
    function active() { return R.entries.slice(R.cursor); }
    function canRepress() { return st.mode !== 'endless' && !st.relock; }
    function excludedIds() {
      if (canRepress()) return [];
      var out = [];
      for (var i = 0; i < R.cursor; i++) if (R.entries[i].status === 'wrong') out.push(R.entries[i].id);
      return out;
    }
    // 判定猶予: 設定値か、いちばん遅い子機の片道遅延のうち大きいほう（最大2秒）
    function win() {
      var w = st.window, t = now();
      for (var id in lat) if (st.players[id] && lastSeen[id] && t - lastSeen[id] < 12000) w = Math.max(w, lat[id] + 80);
      return Math.min(w, 2000);
    }
    function isLocked() {
      var a = active();
      return a.length >= cap() && (R.fullSince === null || now() - R.fullSince > win());
    }

    function start() {
      st = load(KEY, null) || defaults();
      var d = defaults();
      for (var k in d) if (!(k in st)) st[k] = d[k];
      persist();
      base = PROTO + st.room;
      R.start = now();
      show('host');
      $('host-room').textContent = st.room;
      connect();
      bindUI();
      render();
      setInterval(heartbeat, 3000);
      onResume(function () { if (link) link.kick(); publishState(); });
    }

    function connect() {
      if (link) link.end();
      setConn('bad');
      link = new MultiLink({
        urls: brokerUrls(),
        subs: [base + '/up'],
        onConnect: function () { publishState(); },
        onStatus: function (ok) { setConn(ok ? 'ok' : 'bad'); },
        onMessage: function (m, via, src) { handle(m, via, src); }
      });
    }
    function setConn(c) { $('host-conn').className = 'conn-dot ' + c; }

    // src: 届いた経路（DataChannel か、個別のブローカー接続）
    function handle(m, via, src) {
      if (!m || !m.id) return;
      var id = m.id;
      lastSeen[id] = now();
      if (m.t === 'hello') delete left[id];
      if ((m.t === 'hello' || m.t === 'ping') && !left[id]) {
        var p = st.players[id];
        var name = (m.name || '').slice(0, 12) || '子機';
        if (!p) { st.players[id] = { name: name, joined: Date.now() }; persist(); render(); publishState(); }
        else if (p.name !== name) { p.name = name; persist(); render(); publishState(); }
      }
      if (m.t === 'hello') { sendTo(id, stateMsg()); }
      else if (m.t === 'ping') {
        if (typeof m.lat === 'number') lat[id] = Math.min(m.lat, 2000);
        var pong = { t: 'pong', to: id, c0: m.c0, h: now() };
        if (via === 'dc') dcSend(src, pong);
        else src.publish(base + '/to/' + id, pong);
      }
      else if (m.t === 'press') press(m);
      else if (m.t === 'rtc-offer') {
        if (seenOffer[m.oid]) return;
        seenOffer[m.oid] = 1;
        rtcAnswer(id, m.sdp);
      }
      else if (m.t === 'leave') {
        if (!st.players[id]) return;
        left[id] = 1;
        delete st.players[id]; delete st.handicap[id];
        persist(); render(); publishState();
        toast(m.name ? m.name + ' が退出しました' : '子機が退出しました');
      }
    }

    // ---- 押下処理
    function press(m) {
      if (seenPid[m.pid]) return;
      seenPid[m.pid] = 1;
      if (m.r !== R.round) return; // 前の問題の押下
      if (!st.players[m.id]) return;
      if (excludedIds().indexOf(m.id) >= 0) return;
      var a = active(), i;
      for (i = 0; i < a.length; i++) if (a[i].id === m.id) return;
      for (i = 0; i < R.pending.length; i++) if (R.pending[i].id === m.id) return;
      var t = now();
      var ht = Math.max(R.start, Math.min(+m.ht || t, t));
      var hc = st.handicap[m.id];
      var eff = ht + (hc ? hc * 1000 : 0);
      var entry = { id: m.id, eff: eff, status: 'live' };
      if (eff > t) {
        R.pending.push(entry);
        var tm = setTimeout(function () {
          var k = R.pending.indexOf(entry);
          if (k < 0) return;
          R.pending.splice(k, 1);
          commit(entry);
        }, eff - t);
        timers.push(tm);
        publishState(); render();
      } else {
        commit(entry);
      }
    }
    function commit(e) {
      var a = active(), c = cap(), t = now();
      if (a.length >= c) {
        var last = a[a.length - 1];
        var inWindow = R.fullSince !== null && t - R.fullSince <= win();
        if (!(inWindow && e.eff < last.eff)) return;
        R.entries.pop(); // 枠からはみ出す最後尾を外す
      }
      // 判定済み（cursor より前）は動かさず、未判定部分だけ時刻順に並べる
      var j = R.entries.length;
      while (j > R.cursor && R.entries[j - 1].eff > e.eff) j--;
      R.entries.splice(j, 0, e);
      if (active().length >= c && R.fullSince === null) R.fullSince = t;
      if (j === R.cursor) Sound.play('pin');
      if (R.fullSince !== null) {
        timers.push(setTimeout(function () { publishState(); }, win() + 20));
      }
      publishState(); render();
    }

    // ---- 判定ボタン
    function correct() {
      var a = active();
      if (a.length) flash = { id: a[0].id, kind: 'correct', at: Date.now() };
      sfx('correct');
      resetRound();
    }
    function wrong() {
      var a = active();
      sfx('wrong');
      if (!a.length) return;
      flash = { id: a[0].id, kind: 'wrong', at: Date.now() };
      a[0].status = 'wrong';
      R.cursor++;
      R.fullSince = active().length >= cap() ? now() - win() - 1 : null;
      publishState(); render();
    }
    function silentReset() { flash = null; resetRound(); }
    function resetRound() {
      for (var i = 0; i < timers.length; i++) clearTimeout(timers[i]);
      timers = [];
      R.round++; R.start = now(); R.entries = []; R.cursor = 0; R.pending = []; R.fullSince = null;
      seenPid = {};
      publishState(); render();
    }
    function sfx(name) {
      Sound.play(name);
      if (!st.childSound) return;
      var msg = { t: 'sfx', s: name, n: hs + (++sfxN) };
      link.publish(base + '/down', msg);
      for (var id in peers) dcSend(peers[id].dc, msg);
    }

    // ---- 状態配信
    function stateMsg() {
      var lamps = {}, i, e;
      for (i = 0; i < R.entries.length; i++) {
        e = R.entries[i];
        if (i < R.cursor) lamps[e.id] = { s: 'wrong', r: i + 1 };
      }
      for (i = R.cursor; i < R.entries.length; i++) {
        e = R.entries[i];
        lamps[e.id] = { s: i === R.cursor ? 'blink' : 'on', r: i + 1 };
      }
      var pend = R.pending.map(function (p) { return p.id; });
      var names = {};
      for (var id in st.players) names[id] = st.players[id].name;
      return {
        t: 'state', hs: hs, v: ++ver, round: R.round, mode: st.mode,
        lamps: lamps, pend: pend, ex: excludedIds(), locked: isLocked(), full: active().length >= cap(),
        names: names, flash: flash && Date.now() - flash.at < 2500 ? flash : null,
        hc: st.handicap, at: Date.now()
      };
    }
    function publishState() {
      if (!link) return;
      var m = stateMsg();
      link.publish(base + '/state', m, true);
      for (var id in peers) dcSend(peers[id].dc, m);
    }
    function sendTo(id, m) {
      if (peers[id] && dcSend(peers[id].dc, m)) { /* P2P でも送る */ }
      link.publish(base + '/to/' + id, m);
    }
    function heartbeat() {
      publishState();
      renderPlayers();
    }

    // ---- WebRTC（親機は応答側）
    function rtcAnswer(id, sdp) {
      if (!window.RTCPeerConnection || !sdp) return;
      if (peers[id]) { try { peers[id].pc.close(); } catch (e) {} }
      var pc = new RTCPeerConnection({ iceServers: ICE });
      var peer = { pc: pc, dc: null };
      peers[id] = peer;
      pc.ondatachannel = function (ev) {
        var dc = ev.channel;
        peer.dc = dc;
        dc.onmessage = function (e) {
          var m; try { m = JSON.parse(e.data); } catch (x) { return; }
          handle(m, 'dc', dc);
        };
        dc.onopen = function () { dcSend(dc, stateMsg()); renderPlayers(); };
        dc.onclose = function () { if (peers[id] === peer) { delete peers[id]; renderPlayers(); } };
      };
      pc.onconnectionstatechange = function () {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          if (peers[id] === peer) delete peers[id];
          renderPlayers();
        }
      };
      pc.setRemoteDescription({ type: 'offer', sdp: sdp })
        .then(function () { return pc.createAnswer(); })
        .then(function (a) { return pc.setLocalDescription(a); })
        .then(function () { return waitIce(pc, 2000); })
        .then(function () { link.publish(base + '/to/' + id, { t: 'rtc-answer', sdp: pc.localDescription.sdp }); })
        .catch(function () { delete peers[id]; });
    }

    // ---- 描画
    function name(id) { return (st.players[id] && st.players[id].name) || '？'; }
    function render() {
      $('host-mode-label').textContent = MODE_LABEL[st.mode] + (Object.keys(st.handicap).length ? '・ハンデあり' : '');
      var html = '', i, e;
      for (i = 0; i < R.entries.length; i++) {
        e = R.entries[i];
        var cls = i < R.cursor ? 'wrong' : (i === R.cursor ? 'blink' : 'on');
        var tag = i < R.cursor ? '誤答' : (i === R.cursor ? '解答権' : '');
        html += '<li class="rank-item ' + cls + '"><span class="rk">' + (i + 1) + '</span>' + esc(name(e.id)) + '<span class="tag">' + tag + '</span></li>';
      }
      for (i = 0; i < R.pending.length; i++) {
        html += '<li class="rank-item pending"><span class="rk">…</span>' + esc(name(R.pending[i].id)) + '<span class="tag">ハンデ待ち</span></li>';
      }
      $('rank-list').innerHTML = html;
      renderPlayers();
    }
    function renderPlayers() {
      var ids = Object.keys(st.players), html = '', t = now();
      $('player-count').textContent = ids.length;
      ids.forEach(function (id) {
        var online = lastSeen[id] && t - lastSeen[id] < 12000;
        var dot = peers[id] && peers[id].dc && peers[id].dc.readyState === 'open' ? 'p2p' : (online ? 'ok' : 'bad');
        var hc = st.handicap[id] ? '<span class="hc">+' + st.handicap[id] + '秒</span>' : '';
        html += '<li><span class="conn-dot ' + dot + '"></span>' + esc(st.players[id].name) + hc + '</li>';
      });
      $('players').innerHTML = html || '<li class="empty-note">「招待」から子機を参加させてください</li>';
    }

    // ---- UI
    function bindUI() {
      onPress($('btn-correct'), correct);
      onPress($('btn-wrong'), wrong);
      onPress($('btn-reset'), silentReset);
      $('btn-invite').onclick = openInvite;
      $('btn-settings').onclick = openSettings;
      Knob($('knob'), Sound.volume, function (v) { Sound.setVolume(v); $('vol-val').textContent = v; });
      $('vol-val').textContent = Sound.volume;
      $('btn-copy').onclick = function () {
        var u = $('invite-url');
        if (navigator.clipboard) navigator.clipboard.writeText(u.value).then(function () { toast('コピーしました'); }, function () { u.select(); });
        else { u.select(); document.execCommand('copy'); toast('コピーしました'); }
      };
      $('btn-delete-room').onclick = function () {
        if (!confirm('ルーム ' + st.room + ' を削除しますか？\n参加中の子機はすべて退出になります。')) return;
        var bye = { t: 'state', hs: hs, v: ++ver, closed: true };
        link.publish(base + '/state', bye, true);
        link.publish(base + '/down', bye);
        for (var id in peers) dcSend(peers[id].dc, bye);
        localStorage.removeItem(KEY);
        localStorage.removeItem('hayaoshi-role');
        toast('ルームを削除しました');
        setTimeout(function () { link.end(); location.href = location.pathname; }, 800);
      };
    }
    function inviteUrl() {
      var u = location.origin + location.pathname + '?join=' + st.room;
      if (brokerOverride) u += '&broker=' + encodeURIComponent(brokerOverride);
      return u;
    }
    function openInvite() {
      var url = inviteUrl();
      var qr = qrcode(0, 'M'); qr.addData(url); qr.make();
      $('qr').innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
      $('invite-code').textContent = st.room;
      $('invite-url').value = url;
      openModal('invite-modal');
    }
    function openSettings() {
      var radios = document.querySelectorAll('input[name=mode]');
      for (var i = 0; i < radios.length; i++) {
        radios[i].checked = radios[i].value === st.mode;
        radios[i].onchange = function () { st.mode = this.value; changed(true); };
      }
      $('set-relock').checked = st.relock;
      $('set-relock').onchange = function () { st.relock = this.checked; changed(); };
      $('set-childsound').checked = st.childSound;
      $('set-childsound').onchange = function () { st.childSound = this.checked; changed(); };
      $('set-window').value = String(st.window);
      $('set-window').onchange = function () { st.window = +this.value; changed(); };
      $('net-info').textContent = '接続中のサーバー: ' + link.count() + ' / ' + link.links.length;
      renderSettingsLists();
      openModal('settings-modal');
    }
    function renderSettingsLists() {
      var ids = Object.keys(st.players);
      var hl = '', ml = '';
      ids.forEach(function (id) {
        var on = !!st.handicap[id];
        hl += '<li><input type="checkbox" data-hc="' + id + '"' + (on ? ' checked' : '') + '>' +
          '<span style="flex:1">' + esc(st.players[id].name) + '</span>' +
          '<input type="number" min="0.1" max="30" step="0.1" data-hcs="' + id + '" value="' + (st.handicap[id] || 2) + '"' + (on ? '' : ' disabled') + '> 秒</li>';
        ml += '<li><span style="flex:1">' + esc(st.players[id].name) + '</span><button data-kick="' + id + '">削除</button></li>';
      });
      var none = '<li class="empty-note">子機がまだ参加していません</li>';
      $('handicap-list').innerHTML = hl || none;
      $('manage-list').innerHTML = ml || none;
      var cb = document.querySelectorAll('[data-hc]');
      for (var i = 0; i < cb.length; i++) cb[i].onchange = function () {
        var id = this.getAttribute('data-hc');
        var num = document.querySelector('[data-hcs="' + id + '"]');
        num.disabled = !this.checked;
        if (this.checked) st.handicap[id] = Math.max(0.1, +num.value || 2); else delete st.handicap[id];
        changed();
      };
      var nb = document.querySelectorAll('[data-hcs]');
      for (i = 0; i < nb.length; i++) nb[i].onchange = function () {
        var id = this.getAttribute('data-hcs');
        if (st.handicap[id]) { st.handicap[id] = Math.max(0.1, Math.min(30, +this.value || 2)); changed(); }
      };
      var kb = document.querySelectorAll('[data-kick]');
      for (i = 0; i < kb.length; i++) kb[i].onclick = function () {
        var id = this.getAttribute('data-kick');
        delete st.players[id]; delete st.handicap[id];
        link.publish(base + '/to/' + id, { t: 'kicked' });
        changed(); renderSettingsLists();
      };
    }
    function changed(resetNeeded) {
      persist();
      if (resetNeeded) resetRound(); else { publishState(); render(); }
    }

    return { start: start };
  })();

  // ------------------------------------------------------------------ 子機
  var Child = (function () {
    var me, room, link, base, hostState = null, lastHostMsg = 0;
    var offset = null, samples = [], pc = null, dc = null, rtcTimer = null;
    var queue = [], pongSeen = {}, lastPressRound = -1, lastPressAt = 0, sfxSeen = {}, flashSeen = '';

    function start(code, nm) {
      room = code;
      me = load('hayaoshi-me', null);
      if (!me) { me = { id: uid(10) }; }
      me.name = nm || me.name || '子機';
      save('hayaoshi-me', me);
      save('hayaoshi-role', { role: 'child', room: room });
      base = PROTO + room;
      show('child');
      $('child-room').textContent = room;
      $('child-name').textContent = me.name;
      onPress($('press-btn'), press);
      $('btn-leave').onclick = leave;
      connect();
      setInterval(tick, 1000);
      setInterval(ping, 2500);
      onResume(function () {
        if (link) link.kick();
        burstPing();
        if (link && link.connected) send({ t: 'hello', id: me.id, name: me.name });
        if (!dc || dc.readyState !== 'open') startRtc();
      });
      render();
    }

    function connect() {
      link = new MultiLink({
        urls: brokerUrls(),
        subs: [base + '/state', base + '/down', base + '/to/' + me.id],
        onConnect: function () {
          send({ t: 'hello', id: me.id, name: me.name });
          burstPing();
          flushQueue();
          startRtc();
        },
        onStatus: function () { render(); },
        onMessage: function (m, via) { handle(m, via); }
      });
    }

    function send(m) {
      if (leaving && m.t !== 'leave') return false;
      var ok = dcSend(dc, m);
      if (link && link.connected) { link.publish(base + '/up', m); ok = true; }
      return ok;
    }

    function handle(m, via) {
      if (!m || !m.t) return;
      lastHostMsg = now();
      if (m.t === 'state') {
        if (m.closed) { roomClosed(); return; }
        // 古い状態（P2P と MQTT の両方から届く）を捨てる
        if (hostState && hostState.hs === m.hs && m.v <= hostState.v) return;
        if (hostState && hostState.hs !== m.hs) { offset = null; samples = []; burstPing(); }
        hostState = m;
        if (hostState.round !== lastPressRound) lastPressAt = 0;
        if (m.flash && m.flash.id === me.id && m.flash.kind === 'correct') {
          var key = m.flash.kind + m.flash.at;
          if (key !== flashSeen) { flashSeen = key; flashLamp(m.flash.kind); }
        }
        if (m.names && !m.names[me.id] && link.connected) send({ t: 'hello', id: me.id, name: me.name });
        render();
      } else if (m.t === 'pong') {
        var c1 = now();
        if (pongSeen[m.c0 + ':' + m.h]) return;
        pongSeen[m.c0 + ':' + m.h] = 1;
        // 行き(c0→h)と帰り(h→c1)をそれぞれ最速だった回で見積もる。
        // 回線の揺らぎで行きと帰りの遅れが偏っても、時計合わせがずれにくい
        samples.push({ rtt: c1 - m.c0, up: m.h - m.c0, down: m.h - c1, at: c1 });
        while (samples.length > 45 || (samples.length && c1 - samples[0].at > 180000)) samples.shift();
        var minUp = Infinity, maxDown = -Infinity;
        for (var i = 0; i < samples.length; i++) {
          if (samples[i].up < minUp) minUp = samples[i].up;
          if (samples[i].down > maxDown) maxDown = samples[i].down;
        }
        offset = (minUp + maxDown) / 2;
        render();
      } else if (m.t === 'sfx') {
        if (sfxSeen[m.n]) return;
        sfxSeen[m.n] = 1;
        Sound.play(m.s);
      } else if (m.t === 'rtc-answer') {
        if (pc && pc.signalingState === 'have-local-offer') {
          pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(function () {});
        }
      } else if (m.t === 'kicked') {
        goHome('親機から削除されました');
      }
    }

    var leaving = false;
    function goHome(msg) {
      if (leaving) return;
      leaving = true;
      localStorage.removeItem('hayaoshi-role');
      $('child-status').textContent = msg;
      toast(msg);
      setTimeout(function () { link.end(); if (pc) pc.close(); location.href = location.pathname; }, 1500);
    }
    function roomClosed() { hostState = null; goHome('親機がルームを削除しました'); }
    function leave() {
      if (!confirm('ルーム ' + room + ' から退出しますか？')) return;
      var m = { t: 'leave', id: me.id, name: me.name };
      goHome('退出しました');
      send(m);
      setTimeout(function () { send(m); }, 150);
    }

    // lat: 最近の片道遅延の最大値。親機はこれに合わせて判定猶予を延ばす
    function ping() {
      var recent = samples.slice(-8), l = 0;
      for (var i = 0; i < recent.length; i++) l = Math.max(l, recent[i].rtt / 2);
      send({ t: 'ping', id: me.id, name: me.name, c0: now(), lat: recent.length ? Math.round(l) : undefined });
    }
    function burstPing() {
      for (var i = 0; i < 5; i++) setTimeout(ping, i * 150);
    }

    function canPress() {
      if (!hostState) return true; // 状態未着でも押下は記録して後で送る
      var l = hostState.lamps[me.id];
      if (l && (l.s === 'blink' || l.s === 'on')) return false;
      if (hostState.pend && hostState.pend.indexOf(me.id) >= 0) return false;
      if (hostState.ex && hostState.ex.indexOf(me.id) >= 0) return false;
      if (hostState.locked || hostState.full) return false;
      if (lastPressRound === hostState.round && now() - lastPressAt < 1500) return false;
      return true;
    }

    function press(t) {
      Sound.unlock(); requestWake();
      if (!canPress()) return;
      Sound.play('pin');
      var lamp = $('lamp');
      lamp.className = 'lamp pressed';
      lastPressRound = hostState ? hostState.round : -1;
      lastPressAt = t;
      var m = {
        t: 'press', id: me.id, pid: me.id + '-' + uid(6),
        r: hostState ? hostState.round : null,
        ht: offset !== null ? t + offset : null
      };
      if (m.r === null || m.ht === null) { queue.push({ m: m, t: t }); flushQueue(); return; }
      if (!send(m)) { queue.push({ m: m, t: t, keepRound: true }); return; }
      // 取りこぼし対策で少し後にもう一度（親機側で重複排除）
      setTimeout(function () { send(m); }, 120);
    }
    function flushQueue() {
      if (!queue.length || !hostState || offset === null) {
        if (queue.length) setTimeout(flushQueue, 300);
        return;
      }
      var q = queue; queue = [];
      q.forEach(function (x) {
        if (!x.keepRound) x.m.r = hostState.round;
        if (x.m.ht === null) x.m.ht = x.t + offset;
        send(x.m);
      });
    }

    var flashAt = 0;
    function flashLamp(kind) {
      flashAt = now();
      var lamp = $('lamp');
      lamp.className = 'lamp ' + kind;
      $('lamp-rank').textContent = '正解！';
      setTimeout(render, 1500);
    }

    // ---- WebRTC（子機が発信側）
    function startRtc() {
      if (!window.RTCPeerConnection) return;
      if (dc && (dc.readyState === 'open' || dc.readyState === 'connecting')) return;
      if (pc) { try { pc.close(); } catch (e) {} }
      clearTimeout(rtcTimer);
      pc = new RTCPeerConnection({ iceServers: ICE });
      var myPc = pc;
      dc = pc.createDataChannel('h', { ordered: true });
      dc.onmessage = function (e) {
        var m; try { m = JSON.parse(e.data); } catch (x) { return; }
        handle(m, 'dc');
      };
      dc.onopen = function () { burstPing(); render(); };
      dc.onclose = function () { render(); retryRtc(); };
      pc.onconnectionstatechange = function () {
        if (myPc.connectionState === 'failed') retryRtc();
      };
      pc.createOffer()
        .then(function (o) { return myPc.setLocalDescription(o); })
        .then(function () { return waitIce(myPc, 2000); })
        .then(function () {
          if (myPc !== pc) return;
          send({ t: 'rtc-offer', id: me.id, oid: uid(8), sdp: myPc.localDescription.sdp });
        }).catch(function () {});
      // 応答が来なければ（別ネットワーク等）しばらくして再挑戦。MQTT 経路は動き続ける
      rtcTimer = setTimeout(function () { if (!dc || dc.readyState !== 'open') retryRtc(); }, 10000);
    }
    var rtcBackoff = 3000;
    function retryRtc() {
      clearTimeout(rtcTimer);
      rtcTimer = setTimeout(function () { dc = null; startRtc(); }, rtcBackoff);
      rtcBackoff = Math.min(rtcBackoff * 2, 60000);
    }

    // ---- 描画
    function tick() { render(); }
    function render() {
      var connOk = link && link.connected;
      var hostAlive = lastHostMsg && now() - lastHostMsg < 9000;
      var p2p = dc && dc.readyState === 'open';
      var dot = $('child-conn');
      dot.className = 'conn-dot ' + (p2p ? 'p2p' : (connOk && hostAlive ? 'ok' : 'bad'));
      var status = $('child-status'), lamp = $('lamp'), rank = $('lamp-rank'), btn = $('press-btn');
      if (lamp.classList.contains('correct')) {
        if (now() - flashAt < 1500) return;
      }
      if (!connOk) { status.textContent = '再接続中…（押した記録は保持されます）'; }
      else if (!hostState) { status.textContent = '親機を待っています…'; }
      else if (!hostAlive) { status.textContent = '親機の応答がありません'; }

      var l = hostState && hostState.lamps ? hostState.lamps[me.id] : null;
      var cls = 'lamp', rk = '';
      if (l && l.s === 'blink') { cls += ' blink'; rk = l.r + '着 解答権'; }
      else if (l && l.s === 'on') { cls += ' on'; rk = l.r + '着'; }
      else if (l && l.s === 'wrong') { cls += ' wrong'; rk = '誤答'; }
      else if (hostState && hostState.pend && hostState.pend.indexOf(me.id) >= 0) { cls += ' pressed'; rk = 'ハンデ待ち'; }
      else if (hostState && lastPressRound === hostState.round && now() - lastPressAt < 1500 && !hostState.full) { cls += ' pressed'; }
      lamp.className = cls;
      rank.textContent = rk;
      btn.classList.toggle('disabled', !!hostState && !canPress() && !(l && (l.s === 'blink' || l.s === 'on')));

      if (connOk && hostState && hostAlive) {
        var s = MODE_LABEL[hostState.mode] || '';
        if (hostState.hc && hostState.hc[me.id]) s += '（ハンデ +' + hostState.hc[me.id] + '秒）';
        status.textContent = s;
      }
      var foot = '';
      if (offset !== null && samples.length) {
        var best = samples.reduce(function (a, b) { return a.rtt < b.rtt ? a : b; });
        foot = (p2p ? '直接通信' : 'サーバー経由') + '・遅延 ' + Math.round(best.rtt / 2) + 'ms（押した瞬間の時刻で判定）';
      }
      $('child-foot').textContent = foot;
    }
    return { start: start };
  })();

  // ------------------------------------------------------------------ 音量ツマミ
  function Knob(el, value, onChange) {
    var v = value, dragging = false, lastY = 0, lastAng = null;
    function draw() {
      el.style.transform = 'rotate(' + (-135 + v * 2.7) + 'deg)';
      el.setAttribute('aria-valuenow', v);
    }
    function set(nv) { v = Math.max(0, Math.min(100, Math.round(nv))); draw(); onChange(v); }
    function angle(x, y) {
      var r = el.getBoundingClientRect();
      return Math.atan2(x - (r.left + r.width / 2), -(y - (r.top + r.height / 2))) * 180 / Math.PI;
    }
    function startDrag(x, y) { dragging = true; lastY = y; lastAng = angle(x, y); }
    function move(x, y) {
      if (!dragging) return;
      var a = angle(x, y), d = a - lastAng;
      if (d > 180) d -= 360; if (d < -180) d += 360;
      var dy = lastY - y;
      // 回す操作と上下スワイプの両方に対応
      set(v + (Math.abs(d) > 2 ? d / 2.7 : dy / 2));
      lastAng = a; lastY = y;
    }
    el.addEventListener('touchstart', function (e) { e.preventDefault(); var t = e.touches[0]; startDrag(t.clientX, t.clientY); }, { passive: false });
    el.addEventListener('touchmove', function (e) { e.preventDefault(); var t = e.touches[0]; move(t.clientX, t.clientY); }, { passive: false });
    el.addEventListener('touchend', function () { dragging = false; });
    el.addEventListener('mousedown', function (e) { startDrag(e.clientX, e.clientY); });
    window.addEventListener('mousemove', function (e) { move(e.clientX, e.clientY); });
    window.addEventListener('mouseup', function () { dragging = false; });
    el.addEventListener('wheel', function (e) { e.preventDefault(); set(v - e.deltaY / 20); }, { passive: false });
    el.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowRight') set(v + 5);
      if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') set(v - 5);
    });
    draw();
  }

  // ------------------------------------------------------------------ モーダル
  function openModal(id) { $(id).hidden = false; }
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (t.hasAttribute && t.hasAttribute('data-close')) { t.closest('.modal').hidden = true; }
    else if (t.classList && t.classList.contains('modal')) { t.hidden = true; }
  });

  // ------------------------------------------------------------------ 起動
  // 最初のタップで音声と画面スリープ防止を有効化（iOS は操作が必要）
  function needTap(then) {
    var o = $('tap-overlay');
    o.hidden = false;
    function go(e) {
      if (e && e.cancelable) e.preventDefault();
      o.hidden = true;
      o.removeEventListener('touchend', go); o.removeEventListener('click', go);
      Sound.unlock(); requestWake();
      then();
    }
    o.addEventListener('touchend', go); o.addEventListener('click', go);
  }
  document.addEventListener('touchstart', function () { Sound.resume(); }, { passive: true });

  function boot() {
    var join = params.get('join');
    var role = load('hayaoshi-role', null);
    if (join) {
      join = join.toUpperCase();
      var me = load('hayaoshi-me', null);
      $('join-code').value = join;
      if (me && me.name) $('join-name').value = me.name;
      // 同じルームへの再訪問ならそのまま入る
      if (role && role.role === 'child' && role.room === join && me && me.name) {
        needTap(function () { Child.start(join, me.name); });
        return;
      }
      $('join-name').focus();
    } else if (role && role.role === 'host' && load('hayaoshi-host', null)) {
      needTap(function () { Host.start(); });
      return;
    } else if (role && role.role === 'child' && role.room) {
      var me2 = load('hayaoshi-me', null);
      if (me2 && me2.name) { needTap(function () { Child.start(role.room, me2.name); }); return; }
    }
    $('btn-be-host').onclick = function () {
      Sound.unlock(); requestWake();
      save('hayaoshi-role', { role: 'host' });
      Host.start();
    };
    $('btn-join').onclick = function () {
      var code = $('join-code').value.trim().toUpperCase();
      var nm = $('join-name').value.trim();
      if (!/^[A-Z0-9]{4,8}$/.test(code)) { toast('ルームコードを入力してください'); return; }
      if (!nm) { toast('名前を入力してください'); return; }
      Sound.unlock(); requestWake();
      Child.start(code, nm);
    };
    var me3 = load('hayaoshi-me', null);
    if (me3 && me3.name && !$('join-name').value) $('join-name').value = me3.name;
  }

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
  boot();
})();
