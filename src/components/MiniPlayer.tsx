import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, useMotionValue } from 'motion/react';
import { MorphIcon } from 'morphicons/react';
import { Play, Pause, SkipForward } from '../lib/icons';
import { initMusic, subscribe, getMusicState, music } from '../lib/musicStore';

export default function MiniPlayer() {
  const viewportRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const [state, setState] = useState(getMusicState());
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPageLoad = () => setPathname(window.location.pathname);
    document.addEventListener('astro:page-load', onPageLoad);
    setPathname(window.location.pathname);
    initMusic();
    const unsub = subscribe(() => setState(getMusicState()));
    return () => {
      document.removeEventListener('astro:page-load', onPageLoad);
      unsub();
    };
  }, []);

  const { currentSong, isPlaying, isBuffering, currentLyric, currentTime } = state;
  const [expanded, setExpanded] = useState(false);
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width:1023px)').matches);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const media = window.matchMedia('(max-width:1023px)');
    const sync = () => {
      setSlot(document.getElementById('q-mini-slot'));
      setNarrow(media.matches);
      setExpanded(false);
      x.set(0);
      y.set(0);
    };
    sync();
    media.addEventListener('change', sync);
    document.addEventListener('astro:page-load', sync);
    return () => {
      media.removeEventListener('change', sync);
      document.removeEventListener('astro:page-load', sync);
    };
  }, [x, y]);
  useEffect(() => {
    if (!expanded) return;
    const close = () => setExpanded(false);
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    const outside = (event: Event) => {
      if (event.target instanceof Node && !ref.current?.contains(event.target) && !slot?.contains(event.target)) close();
    };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('scroll', close, { passive: true });
    window.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('scroll', close);
      window.removeEventListener('keydown', escape);
    };
  }, [expanded, slot]);

  /* 首页、音乐页、长亭与认证页面隐藏。
     ⚠️ 不能直接比 `pathname === '/music'`：Astro 默认 `trailingSlash: 'always'`，
     线上实际地址是 `/music/`，字符串不等 → 判断失效，右下角会和音乐馆里那台
     完整播放器同屏出现两个（2026-11-24 核对截图确认）。
     这里统一抹掉末尾斜杠再比，`/music` 与 `/music/` 都能命中。

     长亭（/chat）为什么也藏：那一页底部有一条常驻输入区，播放器浮在右下会压住
     输入框和页脚说明（移动端 390×844 实测，正好盖住两行字）。 */
  const route = pathname.replace(/\/+$/, '') || '/';
  if (['/', '/music', '/chat', '/login', '/register'].includes(route)) return null;

  if (!isPlaying && !isBuffering && currentTime === 0) return null;

  return (
    <div ref={viewportRef} className="pointer-events-none fixed inset-0 z-50">
      {narrow && slot && createPortal(
        <button
          type="button"
          className="q-mini-toggle"
          aria-label={expanded ? '收起播放器' : '展开播放器，' + currentSong?.title}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <img src={currentSong?.cover} alt="" className={isPlaying ? 'disc playing' : 'disc'} />
        </button>,
        slot,
      )}
      <motion.div
        data-expanded={expanded}
        ref={ref}
        drag={!narrow}
        dragMomentum={false}
        dragConstraints={viewportRef}
        style={{ x, y }}
        data-q-mini
        className="pointer-events-auto absolute bottom-6 right-6 cursor-grab select-none active:cursor-grabbing"
      >
        <div
          className="flex items-center gap-2.5 rounded-[var(--radius-card)] p-2.5"
          style={{
            background: 'rgba(253, 246, 240, 0.85)',
            backdropFilter: 'blur(16px) saturate(180%)',
            WebkitBackdropFilter: 'blur(16px) saturate(180%)',
            border: '1px solid rgba(255, 255, 255, 0.7)',
            boxShadow: '0 12px 36px rgba(246, 165, 184, 0.28)',
          }}
        >
          {/* q-media = 占位底 + 加载完淡入,同时给缓冲环当定位父级 */}
          <span className="q-media grid h-11 w-11 shrink-0 place-items-center rounded-full">
            <img
              src={currentSong?.cover ?? '/music/covers/cover-1.svg'}
              alt={currentSong?.title ?? '暂无播放'}
              width={44}
              height={44}
              className={`h-full w-full rounded-full object-cover ${
                isPlaying ? 'disc playing' : 'disc'
              } ${isBuffering ? 'is-buffering' : ''}`}
            />
            {/* 缓冲环:与音乐馆里那颗是同一套状态(musicStore.isBuffering) */}
            <span
              className={`q-buf-ring q-buf-ring--tight ${isBuffering ? 'is-on' : ''}`}
              aria-hidden="true"
            />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm text-ink">{currentSong?.title ?? '暂无播放'}</p>
            <p className="truncate text-xs text-subtle">
              {currentLyric || currentSong?.artist || '去音乐馆挑一首'}
            </p>
          </div>
          <button
            type="button"
            aria-label={isPlaying ? '暂停' : '播放'}
            onClick={() => music.togglePlay()}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-crimson text-white transition-transform hover:scale-110 q-press"
          >
            <MorphIcon icon={isPlaying ? Pause : Play} size={17} color="#fff" />
          </button>
          <button
            type="button"
            aria-label="下一首"
            onClick={() => music.nextSong()}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-muted transition-transform hover:scale-110 q-press"
          >
            <MorphIcon icon={SkipForward} size={17} color="currentColor" />
          </button>
        </div>
      </motion.div>
    </div>
  );
}
