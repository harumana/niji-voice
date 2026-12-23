/**
 * Audio engine: queue, MediaSession, A–B repeat, sleep timer.
 * Source resolution (offline cache / Drive download) is injected by the app.
 */

/** A fraction of a second of silence: unlocks iOS audio inside a tap. */
const SILENT_WAV = 'data:audio/wav;base64,UklGRrQBAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YZABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

export class Player {
  constructor(audio, { resolve, artworkFor, onState, onError, resumeFor, onTrackEnd } = {}) {
    this.audio = audio;
    this.resolve = resolve;
    /** 지금 트랙의 커버(폴더 커버 포함)를 알려 주는 함수 — 잠금화면 아트워크에도 쓴다 */
    this.artworkFor = artworkFor || null;
    this.onState = onState || (() => {});
    this.onError = onError || (() => {});
    /** 저장해 둔 이어 듣기 위치(초)를 알려 주는 함수 */
    this.resumeFor = resumeFor || null;
    /** 한 트랙을 끝까지 들었을 때 알린다 (재생 기록·위치 초기화) */
    this.onTrackEnd = onTrackEnd || (() => {});
    this.queue = [];
    this.index = -1;
    this.current = null;
    this.isPlaying = false;
    this.shuffle = false;
    this.repeat = 'off'; // off | all | one
    this.ab = { a: null, b: null };
    this.sleep = { mode: null, endsAt: null };
    this.loading = false;
    this.loadingProgress = null;
    this.loaded = false;
    this.rate = 1;
    this._objectUrl = null;
    this._unlocked = false;
    this._token = 0;
    this._sleepTimer = null;
    this._parsed = null;
    this._artData = new Map();   // blob: 커버 주소 -> 잠금화면용 data: URL (null = 변환 중, '' = 실패)

    // 이전 트랙에서 늦게 도착한 play/pause 이벤트가 새 트랙 상태를 덮지 않도록 실제 paused 값을 따른다
    this.audio.addEventListener('play', () => { if (!this.loaded) return; this.isPlaying = !this.audio.paused; this._mediaState(); this.emit(); });
    this.audio.addEventListener('pause', () => { if (!this.loaded) return; this.isPlaying = !this.audio.paused; this._mediaState(); this.emit(); });
    this.audio.addEventListener('timeupdate', () => this._tick());
    this.audio.addEventListener('durationchange', () => this.emit());
    this.audio.addEventListener('ended', () => this._ended());
    this.audio.addEventListener('loadedmetadata', () => { if (!this.loaded) return; this._mediaMeta(); this.emit(); });
    this.audio.addEventListener('error', () => {
      if (this.loaded && this.audio.src) this.onError(new Error('이 파일을 재생하지 못했어요.'));
    });
    this._setupMediaSession();
  }

  emit() {
    // 로딩 중에는 아직 이전 트랙이 audio 엘리먼트에 남아 있다 — 그 시간이 새 트랙 UI·이어 듣기 위치에 비치지 않게 0으로 보낸다
    const loaded = this.loaded;
    this.onState({
      current: this.current,
      isPlaying: this.isPlaying,
      loading: this.loading,
      loadingProgress: this.loadingProgress,
      currentTime: loaded ? (this.audio.currentTime || 0) : 0,
      duration: loaded && Number.isFinite(this.audio.duration) ? this.audio.duration : 0,
      ab: { ...this.ab },
      sleep: { ...this.sleep },
      shuffle: this.shuffle,
      repeat: this.repeat,
      rate: this.rate,
      queueLength: this.queue.length,
    });
  }

  _tick() {
    if (!this.loaded) return;   // 새 트랙을 받는 동안 흘러나오는 이전 트랙의 timeupdate는 무시한다
    const { a, b } = this.ab;
    if (a != null && b != null && b > a) {
      if (this.audio.currentTime >= b - 0.02 || this.audio.currentTime < a - 0.4) {
        this.audio.currentTime = a;
      }
    }
    this._positionState();
    this.emit();
  }

  /* ── queue ── */
  setQueue(files, startIndex = 0) {
    this.queue = files.slice();
    this.index = startIndex >= 0 && startIndex < files.length ? startIndex : -1;
  }

  /** 대기열에서 한 곡을 뺀다 — 재생 중인 곡을 빼도 소리는 그대로 이어 간다 */
  removeAt(i) {
    if (!(i >= 0 && i < this.queue.length)) return false;
    const curId = this.current?.id || null;
    const [removed] = this.queue.splice(i, 1);
    if (curId && removed?.id === curId) {
      // 지금 듣던 곡을 뺐다: 소리는 유지하고, 다음 곡은 이 자리 다음부터
      this.index = i - 1;
    } else if (curId) {
      const ni = this.queue.findIndex((f) => f.id === curId);
      if (ni >= 0) this.index = ni;
      else if (this.index >= i) this.index = Math.max(0, this.index - 1);
    } else if (this.index >= i) {
      this.index = Math.max(-1, this.index - 1);
    }
    this.emit();
    return removed;
  }

  /** 여러 곡을 한꺼번에 뺀다 (인덱스 배열) */
  removeMany(indexes) {
    const sorted = [...new Set(indexes)].sort((a, b) => b - a);
    let last = null;
    for (const i of sorted) last = this.removeAt(i) || last;
    return last;
  }

  playFiles(files, startIndex = 0, { startAt = 0 } = {}) {
    if (!files.length) return;
    this.setQueue(files, startIndex);
    return this.load(files[startIndex], { startAt });
  }

  async load(file, { startAt = 0, autoplay = true, resume = true } = {}) {
    if (!file) return;
    const token = ++this._token;
    // 새 파일을 받는 동안(드라이브 다운로드 등) 이전 트랙이 계속 흐르지 않게 여기서 바로 끊는다.
    // audio 엘리먼트 자체는 그대로 둔다 — iOS에서 한 번 탭으로 풀어 둔 오디오 잠금을 유지해야 한다.
    try { this.audio.pause(); } catch {}
    try { this.audio.currentTime = 0; } catch {}
    this.current = file;
    this.loaded = false;
    this.loading = true;
    this.loadingProgress = null;
    this.isPlaying = false;
    this._parsed = null;
    // 받는 동안에도 잠금화면은 새 트랙으로 바꿔 둔다 — 이전 곡 제목·커버가 남지 않게(커버는 artwork: undefined)
    this._mediaMeta();
    this.emit();

    let resolved;
    try {
      resolved = await this.resolve(file, (prog) => {
        if (token !== this._token) return;
        this.loadingProgress = prog;
        this.emit();
      });
    } catch (e) {
      if (token !== this._token) return;   // 그사이 다른 곡을 골랐다 — 앞 요청의 실패(취소 포함)는 조용히 버린다
      this.loading = false;
      this.loadingProgress = null;
      this.isPlaying = false;
      this.emit();
      if (e?.name !== 'AbortError') this.onError(e);
      return;
    }
    if (token !== this._token) {
      // 그사이 다른 곡이 이겼다 — 이 요청이 만든 재생 주소는 버린다
      try { if (resolved?.url && resolved.url !== this._objectUrl) URL.revokeObjectURL(resolved.url); } catch {}
      return;
    }

    const prevUrl = this._objectUrl;
    this._objectUrl = resolved.url;
    this._parsed = resolved.parsed || null;
    this.ab = { a: null, b: null };
    this.loading = false;
    this.loadingProgress = null;

    // 같은 audio 엘리먼트를 일시정지 상태로 둔 채 새 주소만 바꿔 끼운다
    try { this.audio.pause(); } catch {}
    this.audio.src = resolved.url;
    try { this.audio.currentTime = 0; } catch {}
    if (prevUrl && prevUrl !== resolved.url) {
      try { URL.revokeObjectURL(prevUrl); } catch {}
    }
    try { this.audio.playbackRate = this.rate || 1; } catch {}
    this.loaded = true;
    this._mediaMeta();

    // 시작 지점 — 명시한 자리(타임스탬프 이동)가 있으면 그곳, 없으면 저장해 둔 이어 듣기 자리
    let from = startAt > 0 ? Number(startAt) : 0;
    if (!from && resume) from = this._resumeAt(file);
    if (from > 0) {
      const seek = () => {
        if (token !== this._token || !this.loaded) return;   // 앞 트랙을 위한 콜백이면 무시
        try { this.audio.currentTime = from; } catch {}
        this.emit();
      };
      if (this.audio.readyState >= 1) seek();
      else this.audio.addEventListener('loadedmetadata', seek, { once: true });
    }
    if (autoplay) {
      try {
        await this.audio.play();
      } catch (e) {
        if (token !== this._token) return;   // pause()로 끊긴 AbortError 등은 조용히 넘긴다
        this.isPlaying = false;
        this._mediaState();
        if (e?.name === 'NotAllowedError') {
          this.onError(new Error('재생 버튼을 한 번 더 눌러 주세요.'));
        } else if (e?.name !== 'AbortError') {
          this.onError(e);
        }
      }
    }
    if (token !== this._token) return;
    this.isPlaying = !this.audio.paused;
    this.emit();
  }

  /** 이어 듣기 — 저장된 자리가 있으면 거기서부터 */
  _resumeAt(file) {
    if (!this.resumeFor) return 0;
    try {
      const t = Number(this.resumeFor(file));
      return Number.isFinite(t) && t > 0 ? t : 0;
    } catch {
      return 0;
    }
  }

  toggle() {
    if (!this.current) return false;
    if (!this.loaded) return true;   // 새 트랙을 받는 중 — 이전 트랙의 소스를 되살려 재생하지 않는다
    if (this.audio.paused) {
      this.audio.play().catch((e) => this.onError(e));
    } else {
      this.audio.pause();
    }
    return true;
  }

  pause() { this.audio.pause(); }

  /** Unlock the audio element inside a user gesture so later async play() works. */
  unlock() {
    if (this._unlocked) return;
    this._unlocked = true;
    try {
      if (!this.audio.src) {
        this.audio.src = SILENT_WAV;
        const p = this.audio.play();
        if (p?.catch) p.catch(() => {});
      }
    } catch {}
  }

  seek(seconds) {
    if (!this.current || !this.loaded) return;
    const d = Number.isFinite(this.audio.duration) ? this.audio.duration : Infinity;
    this.audio.currentTime = Math.max(0, Math.min(seconds, d - 0.05));
    this.emit();
  }

  next({ auto = false } = {}) {
    if (!this.queue.length) return;
    let idx;
    if (this.shuffle && this.queue.length > 1) {
      do { idx = Math.floor(Math.random() * this.queue.length); } while (idx === this.index);
    } else {
      idx = this.index + 1;
      if (idx >= this.queue.length) {
        if (auto && this.repeat !== 'all') return false;
        idx = 0;
      }
    }
    this.index = idx;
    this.load(this.queue[idx], { resume: false });
    return true;
  }

  prev() {
    if (!this.queue.length) return;
    if (this.audio.currentTime > 4) { this.seek(0); return; }
    let idx = this.index - 1;
    if (idx < 0) idx = this.queue.length - 1;
    this.index = idx;
    this.load(this.queue[idx], { resume: false });
  }

  _ended() {
    if (!this.loaded || !this.audio.ended) return;
    const done = this.current;
    if (this.repeat === 'one') {
      try { this.onTrackEnd(done); } catch {}
      this.seek(0);
      const pr = this.audio.play();
      if (pr?.catch) pr.catch(() => {});
      return;
    }
    try { this.onTrackEnd(done); } catch {}
    if (this.sleep.mode === 'track') {
      this.clearSleep();
      this.isPlaying = false;
      this.emit();
      return;
    }
    const moved = this.next({ auto: true });
    if (!moved) { this.isPlaying = false; this.emit(); }
  }

  /* ── A–B repeat ── */
  cycleAB() {
    const t = this.audio.currentTime || 0;
    if (this.ab.a == null) {
      this.ab = { a: t, b: null };
      this.emit();
      return { step: 'a', t };
    }
    if (this.ab.b == null) {
      if (t <= this.ab.a + 0.8) {
        this.ab = { a: null, b: null };
        this.emit();
        return { step: 'reset', t };
      }
      this.ab = { a: this.ab.a, b: t };
      this.emit();
      return { step: 'b', t };
    }
    this.ab = { a: null, b: null };
    this.emit();
    return { step: 'reset', t };
  }

  clearAB() {
    this.ab = { a: null, b: null };
    this.emit();
  }

  /* ── sleep timer ── */
  setSleep(mode) {
    clearInterval(this._sleepTimer);
    this._sleepTimer = null;
    if (!mode) { this.clearSleep(); return; }
    this._setVolume(1);
    if (mode === 'track') {
      this.sleep = { mode: 'track', endsAt: null };
    } else {
      const minutes = Number(mode);
      this.sleep = { mode: minutes, endsAt: Date.now() + minutes * 60_000 };
    }
    // 30초 전부터 서서히 줄어야 해서 0.5초마다 본다
    this._sleepTimer = setInterval(() => this._sleepTick(), 500);
    this.emit();
  }

  /** 취침 타이머 — 끝나기 30초 전부터 볼륨을 서서히 줄여 멈춘다 */
  _sleepTick() {
    const { mode, endsAt } = this.sleep;
    if (!mode) { clearInterval(this._sleepTimer); this._sleepTimer = null; return; }
    if (mode === 'track' || !endsAt) { this.emit(); return; }
    const left = (endsAt - Date.now()) / 1000;
    if (left <= 0) {
      this.pause();
      this._setVolume(1);
      this.clearSleep();
      return;
    }
    this._setVolume(left <= 30 ? Math.max(0.02, left / 30) : 1);
    this.emit();
  }

  _setVolume(v) {
    const cur = Math.min(1, Math.max(0, Number(v) || 0));
    if (Math.abs((this.audio.volume ?? 1) - cur) < 0.01) return;
    try { this.audio.volume = cur; } catch {}
  }

  clearSleep() {
    clearInterval(this._sleepTimer);
    this._sleepTimer = null;
    this.sleep = { mode: null, endsAt: null };
    this._setVolume(1);   // 페이드로 줄어든 볼륨은 되돌린다
    this.emit();
  }

  setShuffle(on) {
    this.shuffle = !!on;
    this.emit();
  }

  /** off → all → one → off */
  cycleRepeat() {
    this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off';
    this.emit();
    return this.repeat;
  }

  setRepeat(mode) {
    this.repeat = ['off', 'all', 'one'].includes(mode) ? mode : 'off';
    this.emit();
  }

  setRate(rate) {
    const r = Number(rate) || 1;
    this.rate = r;
    try { this.audio.playbackRate = r; } catch {}
    this.emit();
    return r;
  }

  get parsed() { return this._parsed || null; }

  /* ── MediaSession (lock screen / control center) ── */
  _setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safe = (action, fn) => { try { ms.setActionHandler(action, fn); } catch {} };
    safe('play', () => this.toggle());
    safe('pause', () => this.pause());
    safe('previoustrack', () => this.prev());
    safe('nexttrack', () => this.next());
    safe('seekbackward', () => this.seek((this.audio.currentTime || 0) - 15));
    safe('seekforward', () => this.seek((this.audio.currentTime || 0) + 15));
    safe('seekto', (d) => { if (d.seekTime != null) this.seek(d.seekTime); });
  }

  _mediaMeta() {
    if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
    const p = this._parsed || {};
    const title = p.title || (this.current?.name || 'NIJI VOICE').replace(/\.[a-z0-9]+$/i, '');
    const artist = p.artist || p.albumArtist || 'NIJI VOICE';
    const album = p.album || '';
    const artwork = this._artworkOf(p);
    try {
      // 커버가 없을 때는 artwork: undefined — 새 MediaMetadata로 갈아 끼워야 iOS 잠금화면에 이전 곡 커버가 남지 않는다
      navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album, artwork });
    } catch {}
    this._mediaState();
  }

  /**
   * 잠금화면 아트워크 목록.
   * iOS는 blob: 주소를 읽지 못해 빈 네모가 뜨거나 이전 곡 커버가 남는다 — https·data: 주소만 넘긴다.
   * 원본 커버가 blob:이면 data: URL로 바꿔 고화질 아트워크로 올리고(최대 512px로 줄여 캐시),
   * 바꾸는 동안에는 이미 있는 data: 썸네일을 쓴다.
   */
  _artworkOf(p) {
    const ext = (this.artworkFor && this.current ? this.artworkFor(this.current) : null) || {};
    const urls = [p.coverUrl, p.thumb, ext.full, ext.thumb].filter((u) => typeof u === 'string' && u);
    const direct = (u) => /^(?:data:image\/|https?:\/\/)/i.test(u);
    // 바로 쓸 수 있는 주소(https·data:)가 있으면 먼저 쓰고, blob: 원본은 data: URL로 바꿔 고화질로 올린다
    let src = urls.find(direct) || '';
    const blob = urls.find((u) => /^blob:/i.test(u)) || '';
    if (blob) {
      if (this._artData.has(blob)) {
        const converted = this._artData.get(blob);
        if (converted) src = converted;
      } else {
        this._convertArt(blob);
      }
    }
    if (!src) return undefined;
    const dataType = (/^data:(image\/[a-z0-9.+-]+)[;,]/i.exec(src) || [])[1];
    const type = dataType || p.coverType || '';
    // sizes는 적지 않는다 — 선언한 크기와 실제 그림이 다르면 WebKit이 잠금화면에 그리지 않을 수 있다
    return [type ? { src, type } : { src }];
  }

  /** 지금 트랙의 아트워크 후보(MP3 태그·폴더 커버 포함)에 이 blob 주소가 쓰이고 있나 */
  _usesArt(blobUrl) {
    const p = this._parsed || {};
    const ext = (this.artworkFor && this.current ? this.artworkFor(this.current) : null) || {};
    return [p.coverUrl, p.thumb, ext.full, ext.thumb].some((u) => u === blobUrl);
  }

  /** blob: 커버를 잠금화면에 쓸 수 있는 data: URL(최대 512px JPEG)로 바꿔 둔다 */
  _convertArt(blobUrl) {
    this._artData.set(blobUrl, null);   // 변환 중 — 같은 커버로 _mediaMeta가 다시 불려도 한 번만 돌게
    const fail = () => { this._rememberArt(blobUrl, ''); };
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const w0 = img.naturalWidth || 0;
          const h0 = img.naturalHeight || 0;
          if (!w0 || !h0) { fail(); return; }
          const scale = Math.min(1, 512 / Math.max(w0, h0));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(w0 * scale));
          c.height = Math.max(1, Math.round(h0 * scale));
          const ctx = c.getContext('2d');
          if (!ctx) { fail(); return; }
          ctx.drawImage(img, 0, 0, c.width, c.height);
          const data = c.toDataURL('image/jpeg', 0.88);
          if (!/^data:image\/jpeg[;,]/i.test(data)) { fail(); return; }
          this._rememberArt(blobUrl, data);
          // 변환이 끝나기 전에 다음 곡으로 넘어갔으면 건드리지 않는다
          if (this._usesArt(blobUrl)) this._mediaMeta();
        } catch { fail(); }
      };
      img.onerror = fail;
      img.src = blobUrl;
    } catch { fail(); }
  }

  _rememberArt(blobUrl, dataUrl) {
    if (this._artData.size >= 8 && !this._artData.has(blobUrl)) {
      const oldest = this._artData.keys().next().value;
      if (oldest !== undefined) this._artData.delete(oldest);
    }
    this._artData.set(blobUrl, dataUrl);
  }

  /** 태그·커버가 재생 시작 뒤에 도착했을 때 잠금화면 메타데이터를 다시 채운다 */
  updateParsed(fileId, parsed) {
    if (!fileId || !parsed || !this.loaded || this.current?.id !== fileId) return;
    if (this._parsed === parsed) return;
    this._parsed = parsed;
    this._mediaMeta();
    this.emit();   // 미니플레이어 커버·제목도 바로 다시 그린다
  }

  /** 폴더 커버처럼 나중에 도착한 커버로 잠금화면 아트워크를 다시 건다 */
  refreshArtwork() {
    this._mediaMeta();
  }

  _mediaState() {
    if (!('mediaSession' in navigator)) return;
    try { navigator.mediaSession.playbackState = this.isPlaying ? 'playing' : 'paused'; } catch {}
  }

  _positionState() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const d = this.audio.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: d,
        position: Math.min(this.audio.currentTime || 0, d),
        playbackRate: this.audio.playbackRate || 1,
      });
    } catch {}
  }
}

export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor(sec / 60) % 60;
  const h = Math.floor(sec / 3600);
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return h ? `${h}:${mm}:${String(s).padStart(2, '0')}` : `${mm}:${String(s).padStart(2, '0')}`;
}
