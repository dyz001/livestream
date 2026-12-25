// Keeps the screen on while the live video is actually playing (and only then), shared by the web pages and the
// Cocos bridge.
// * Screen Wake Lock API (Chrome / Edge / Samsung Internet / Firefox, Safari >= 16.4): held while playing and visible,
//   released otherwise. The system drops it when the page is hidden; it is asked for again when playback resumes.
//   Safari may refuse it without a user gesture ("NotAllowedError"), so every tap retries.
// * No API (iOS < 16.4): a silent 1-pixel video. WebKit never keeps the display awake for a *looping* video, so it
//   is restarted on 'ended' instead of `loop`. Needs a user gesture to start: retried on every tap. Best effort.
const GESTURES = ['pointerup', 'touchend', 'click', 'keydown'];
export class ScreenWake {
  constructor({ isPlaying, log = () => {}, baseUrl = import.meta.url }) {
    this.isPlaying = isPlaying; this.log = log; this.baseUrl = baseUrl;
    this.lock = null; this.pending = false; this.video = null;
    this.state = 'off'; this.lastError = ''; this.retryAt = 0; this.want = false;
    this.api = typeof navigator !== 'undefined' && 'wakeLock' in navigator;
    this.onGesture = () => { if (this.want) { this.retryAt = 0; this.acquire(true); } };
    // only events that grant user activation: on iOS 26 a request from pointerdown / touchstart is refused
    // (NotAllowedError) and, still pending, blocked the touchend retry. The Cocos canvas gets no click at all.
    for (const t of GESTURES) document.addEventListener(t, this.onGesture, { capture: true, passive: true });
    this.timer = setInterval(() => this.tick(), 1000);
  }
  tick() {
    let want = false;
    try { want = !document.hidden && !!this.isPlaying(); } catch {}
    this.want = want;
    if (want) this.acquire(false); else this.release();
  }
  acquire(gesture) {
    if (this.api) {
      if (this.lock || this.pending || (!gesture && Date.now() < this.retryAt)) return;
      this.pending = true;
      navigator.wakeLock.request('screen').then((l) => {
        this.pending = false;
        if (!this.want) { l.release().catch(() => {}); return; }
        this.lock = l; this.lastError = ''; this.set('held');
        l.addEventListener('release', () => { if (this.lock === l) { this.lock = null; this.set('off'); } });
      }, (e) => {
        this.pending = false; this.retryAt = Date.now() + 10000;
        const msg = (e && (e.name || e.message)) || String(e);
        if (msg !== this.lastError) { this.lastError = msg; this.log('屏幕常亮被拒绝 (' + msg + ')，点一下画面重试', 'warn'); }
        this.set('denied');
      });
      return;
    }
    const v = this.ensureVideo();
    if (v && v.paused) v.play().then(() => this.set('video'), () => this.set(gesture ? 'video-blocked' : this.state));
  }
  release() {
    if (this.lock) { const l = this.lock; this.lock = null; l.release().catch(() => {}); }
    if (this.video && !this.video.paused) this.video.pause();
    if (this.state !== 'off' && this.state !== 'denied') this.set('off');
  }
  ensureVideo() {
    if (this.video || typeof document === 'undefined') return this.video;
    const v = this.video = document.createElement('video');
    v.muted = true; v.defaultMuted = true; v.playsInline = true; v.preload = 'auto';
    v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.setAttribute('aria-hidden', 'true');
    v.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none;z-index:-1';
    v.addEventListener('ended', () => { v.currentTime = 0; v.play().catch(() => {}); }); // not `loop` (see above)
    v.src = new URL('keepawake.mp4', this.baseUrl).href;
    document.body.appendChild(v);
    return v;
  }
  set(s) { if (s !== this.state) { const was = this.state; this.state = s; if (s === 'held' || s === 'video') this.log('屏幕常亮: 已开启' + (s === 'video' ? ' (静音视频)' : ''), 'ok'); else if (was === 'held' || was === 'video') this.log('屏幕常亮: 已释放'); } }
  destroy() {
    clearInterval(this.timer); this.want = false; this.release();
    for (const t of GESTURES) document.removeEventListener(t, this.onGesture, { capture: true });
    if (this.video) { this.video.remove(); this.video = null; }
  }
}
