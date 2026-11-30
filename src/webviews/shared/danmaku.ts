interface DanmakuComment {
  text: string;
  source: string;
}

const TRACKS = 3;
const SPEED = 100; // CSS pixels per second, identical for short and long comments.
const GAP = 20;
const STAGGER_MS = 400;

export class DanmakuPlayer {
  private items: readonly DanmakuComment[] = [];
  private readonly completed = new Set<string>();
  private readonly active = new Map<string, HTMLElement>();
  private readonly tails: (HTMLElement | undefined)[] = Array(TRACKS);
  private nextTrack = 0;
  private lastLaunch = -Infinity;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  private readonly observer?: ResizeObserver;

  constructor(private container: HTMLElement) {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.clearStage();
      else this.play();
    });
    this.motion?.addEventListener('change', () => {
      this.clearStage();
      this.play();
    });
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => {
        if (!this.motion?.matches) this.play();
      });
      this.observer.observe(container);
    }
  }

  setItems(items: readonly DanmakuComment[]): void {
    this.items = items;
    if (items.length) this.play();
    else this.reset();
  }

  setContainer(container: HTMLElement): void {
    if (container === this.container) return;
    this.observer?.unobserve(this.container);
    this.clearStage();
    this.container = container;
    this.observer?.observe(container);
    this.play();
  }

  reset(): void {
    this.items = [];
    this.completed.clear();
    this.clearStage();
  }

  private clearStage(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.active.clear();
    this.tails.fill(undefined);
    this.nextTrack = 0;
    this.lastLaunch = -Infinity;
    this.container.replaceChildren();
    this.container.hidden = true;
  }

  private makePill(item: DanmakuComment, track: number): HTMLSpanElement {
    const pill = document.createElement('span');
    pill.className = 'danmaku-item';
    pill.dataset.track = String(track);
    pill.textContent = item.source ? item.source + ' · ' + item.text : item.text;
    return pill;
  }

  private play(): void {
    if (document.hidden || !this.items.length || this.timer !== undefined) return;
    if (this.motion?.matches) {
      this.container.hidden = false;
      this.container.replaceChildren(...this.items.slice(0, TRACKS).map((item, track) => {
        const pill = this.makePill(item, track);
        pill.className += ' danmaku-still';
        return pill;
      }));
      return;
    }
    const item = this.items.find(({ text }) => !this.completed.has(text) && !this.active.has(text));
    if (!item) {
      this.container.hidden = !this.active.size;
      return;
    }
    this.container.hidden = false;
    const stage = this.container.getBoundingClientRect();
    if (!stage.width) return;
    const elapsed = Date.now() - this.lastLaunch;
    if (elapsed >= 0 && elapsed < STAGGER_MS) {
      this.wait(STAGGER_MS - elapsed);
      return;
    }
    let shortestWait = Infinity;
    for (let offset = 0; offset < TRACKS; offset++) {
      const track = (this.nextTrack + offset) % TRACKS;
      const tail = this.tails[track];
      const clearanceNeeded = tail ? tail.getBoundingClientRect().right + GAP - stage.right : 0;
      if (clearanceNeeded <= 0) {
        this.launch(item, track, stage.width);
        this.play();
        return;
      }
      shortestWait = Math.min(shortestWait, clearanceNeeded * 1000 / SPEED);
    }
    // Recheck the actual trailing edge when the first track should have room.
    this.wait(Math.max(16, Math.ceil(shortestWait)));
  }

  private wait(delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.play();
    }, delay);
  }

  private launch(item: DanmakuComment, track: number, width: number): void {
    const pill = this.makePill(item, track);
    pill.style.setProperty('--danmaku-start', width + 'px');
    pill.style.animationPlayState = 'paused';
    this.container.append(pill);
    const distance = width + pill.getBoundingClientRect().width;
    pill.style.animationDuration = distance / SPEED + 's';
    pill.style.animationPlayState = 'running';
    this.active.set(item.text, pill);
    this.tails[track] = pill;
    this.nextTrack = (track + 1) % TRACKS;
    this.lastLaunch = Date.now();
    pill.addEventListener('animationend', () => {
      if (this.active.get(item.text) !== pill) return;
      this.active.delete(item.text);
      this.completed.add(item.text);
      if (this.tails[track] === pill) this.tails[track] = undefined;
      pill.remove();
      this.play();
    }, { once: true });
  }
}
