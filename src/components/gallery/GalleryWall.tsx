/**
 * 画市 · 一面可以往任意方向拖的图片墙（/gallery）
 *
 * ── 它是怎么「无限」的 ──────────────────────────────────────
 * 不做真·无限画布（那需要动态增删节点）。做法是把图片排成一块**图案**：
 *   cols × rows 个格子，第 k 个格子的图是 items[k % n]。
 * 这块图案在横竖各铺 **2 份**（范围 -1 → 0，见 cx/cy），然后只写一个位移：
 *
 *   layer.style.transform = translate3d(mod(off.x, P.x), mod(off.y, P.y), 0)
 *
 * mod 落在 [0, P)，图案铺在 [-P, P] —— 视口 [0, vw] 永远被盖住，且 P ≥ 视口，
 * 所以任何位移都不会露边。位移跨过 P 时是「整块跳一格」，因为图案本身周期就是 P，
 * 这一跳看不出来。这就是「拖到哪里都有图」的全部秘密。
 *
 * ⚠️ 为什么不用 Motion 的 `drag`：它靠 setPointerCapture 接管指针，pointerup 的
 * target 会变成拖拽层本身，而 `click` 按规范派发到 pointerdown/pointerup 的共同祖先
 * —— 也就是拖拽层，瓦片上的 onClick 收不到。这里自己接管指针，松手时用
 * elementFromPoint 反查手上那张图，拖拽和点击互不干扰。
 *
 * ── 图从哪来（2026-11-11 起）────────────────────────────────
 * 图在 Cloudflare R2（https://img.qingwu.ink/gallery/），一共一万多张。
 * 每次进页面随机取**一片**索引（站点同源的 /gallery/data/N.json，几千条里挑 64 张），
 * 于是每次进来墙上的画都不一样，而首屏只多一个 4KB 的请求。
 * ⚠️ 索引不放 R2：公共域不带 CORS 头，fetch 会被浏览器拦；图片是 <img>，
 * 不受这条限制，所以图在 R2、索引跟站点走。
 *
 * ── 加载状态（三级）──────────────────────────────────────
 *   ① 取索引：整屏居中一枚「正在取图」，拿到之前墙不铺（避免先铺一批再整块换掉）
 *   ② 每张图：骨架扫光 → onload 淡入；失败留一块暖色空位（不让墙出现黑洞）
 *   ③ 全挂：整屏提示「图源没连上 · 点一下重试」，而不是一面空墙
 *
 * ── 惯性 ──────────────────────────────────────────────────
 * 按帧衰减 v *= 0.94^(dt/16.7)，速度 < 8px/s 收手。一次 2000px/s 的甩手大约 1.4s 停住，
 * 是「慢慢停下」而不是「滑走」。减动效下直接不滑（松手即停）。
 *
 * ── 滚轮缩放（不想重新排格子）──────────────────────────────
 * 缩放做在**图层 transform** 上（translate + scale），cell 和图案一次都不重算 ——
 * 重算会换掉 cols/rows，格子里配的图跟着变，墙会在缩放时「重排」一下，很跳。
 *
 * 缩放要绕**指针**做锚点：屏幕 = T + k·p（p 是图案空间坐标），
 * 所以让 (指针 − T)/k 不变即可：T' = 指针 − k'·(指针 − T)/k。
 *
 * ⚠️ 图案是**按最小缩放**铺的（cols/rows 用 vw/ZOOM_MIN 算）：缩小之后一屏能看到的
 *   格子比 k=1 时多，图案仍要更大一圈，才不会「同一列出现两次」。
 *   配合 2×2 份（cx/cy 取 -1…0），P ≥ 视口/0.7 ⇒ 任何 k ≥ 0.7 都有 kP ≥ 视口。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
/* ⚠️ 从 gallery-meta 引，**不要**从 data/gallery 引 —— 后者带 zod，
   打进来会让这个 chunk 从 ~33KB 涨到 ~91KB（实测）。见那个文件的头注释。 */
import { galleryJson, gallerySource, type GalleryItem } from '../../data/gallery-meta';

/** 格子边长：随视口宽走，但有上下限 —— 手机上太小的格子拖起来没手感，太大又像单图 */
const CELL_MIN = 150;
const CELL_MAX = 300;
/** 格子间距（瓦片本体 = 格子 − 间距，等于留白） */
const GAP = 10;
/** 一次进页面从索引片里挑多少张：要盖住最大的那块图案。
 *  1440 下图案是 7×5=35 格，2560 宽屏约 13×5=65 格，取 64 张基本一图一格。
 *  挑多了不吃亏 —— 瓦片是 lazy 的，屏外的根本不发请求。 */
const PICK = 64;
/** 甩手速度上限（px/s），防止一次暴拖把画面甩到天边 */
const MAX_V = 4200;
/** 每帧衰减系数（60fps 基准） */
const FRICTION = 0.94;
/** 低于这个速度就停 */
const MIN_V = 8;
/** 判定「拖动」而不是「点击」的位移阈值（px）—— 手指比鼠标抖，给宽一点 */
const TAP_SLOP = 8;
/** 缩放范围：>1 放大（一格占更多屏），<1 缩小（一屏能看更多图）。
 *  上限 1.8 是因为瓦片源图 560px 铺在 288px 的格子上，再放大就开始糊。 */
const ZOOM_MIN = 0.7;
const ZOOM_MAX = 1.8;
/** 滚轮一格（deltaY≈100）大约缩放 17%；指数映射，快滚也不会一次冲到顶 */
const ZOOM_SPEED = 0.0016;

const mod = (v: number, p: number) => ((v % p) + p) % p;

/** Fisher–Yates：`sort(() => Math.random() - 0.5)` 是有偏的，会反复抽到同一批 */
function shuffle<T>(list: T[]): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const tileSrc = (id: string) => `${galleryJson.base}/${id}-t.webp`;
const viewSrc = (id: string) => `${galleryJson.base}/${id}.webp`;

export default function GalleryWall() {
  const [items, setItems] = useState<GalleryItem[] | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [moved, setMoved] = useState(false); // 第一次拖动后收起提示
  /** 所有图都加载失败时亮出重试条（单品失败只留空位，不打扰） */
  const [broken, setBroken] = useState(false);

  const layerRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const wallRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  /** 累计位移（不做取模，取模只在绘制时做） */
  const off = useRef({ x: 0, y: 0 });
  /** 当前图案周期，绘制前读它，避免闭包拿到旧的 */
  const period = useRef({ x: 1, y: 1 });
  /** 松手那一刻的落点：位移够小就当成「点了一下」，用它反查手上是哪张图 */
  const sameSpot = useRef<null | { x: number; y: number }>(null);
  /** 加载失败的图 id（按 id 记，不按节点 —— 同一张图在图案里出现 2~4 次） */
  const failed = useRef(new Set<string>());
  /** 真正发起过请求的 id —— 判断「图源整体挂了」时用它当分母。
   *  不能用 items.length：loading="lazy" 的图在视口外根本没发起请求，
   *  永远进不了 failed，分母偏大就永远不会判定为「全挂」。 */
  const seen = useRef(new Set<string>());
  /** 悬停时顺手把大图拉进缓存：点开就不用等那 150KB */
  const prefetched = useRef(new Set<string>());

  const drag = useRef<{
    id: number;
    sx: number;
    sy: number;
    baseX: number;
    baseY: number;
    lastX: number;
    lastY: number;
    lastT: number;
    vx: number;
    vy: number;
    moved: boolean;
  } | null>(null);

  const raf = useRef(0);
  /** 当前缩放倍数（图层的 scale），滚轮改它 */
  const zoom = useRef(1);
  /** 减动效：拖拽本身是用户主动发起的，保留；但松手后不再「自己滑」。 */
  const reduce = useRef(false);

  /* ── 取图：随机一片索引，挑 64 张 ────────────────────────── */
  const load = useCallback(() => {
    setItems(null);
    setBroken(false);
    failed.current.clear();

    const shard = Math.floor(Math.random() * Math.max(1, galleryJson.shards));
    fetch(`/gallery/data/${shard}.json`, { credentials: 'omit' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((list: GalleryItem[]) => {
        if (!Array.isArray(list) || !list.length) throw new Error('empty');
        setItems(shuffle(list).slice(0, PICK));
      })
      .catch(() => {
        // 索引取不到（断网 / 部署漏了分片）也要能看 —— 退回构建期那 60 张
        setItems(shuffle(galleryJson.sample).slice(0, PICK));
      });
  }, []);

  useEffect(load, [load]);

  /* ── 尺寸 ──────────────────────────────────────────────── */
  useEffect(() => {
    const read = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    read();
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      reduce.current = mq.matches;
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  /* ── 图案：cols×rows 的格子 + 横竖各两份 ─────────────────── */
  const layout = useMemo(() => {
    const { w, h } = size;
    if (!w || !h || !items || !items.length) return null;

    const cell = Math.round(Math.min(CELL_MAX, Math.max(CELL_MIN, w * 0.2)));
    const pitch = cell + GAP;
    /* 图案按**最小缩放**来铺：缩小到 ZOOM_MIN 时屏幕上一眼能看到的格子最多，
       图案得比那还大一圈，才不会「同一列出现两次」。代价是 k=1 时图案比视口大
       （多出来的一直在屏外），换来的是整段缩放范围里都不露底、也不重复。 */
    const cols = Math.max(1, Math.ceil(w / ZOOM_MIN / pitch));
    const rows = Math.max(1, Math.ceil(h / ZOOM_MIN / pitch));
    const periodX = cols * pitch;
    const periodY = rows * pitch;

    const tiles: { key: string; idx: number; left: number; top: number }[] = [];
    // cx/cy 取 -1 与 0：位移取模后落在 [0, kP)，图案铺在 [-P, P]，
    // 而 P ≥ vw/ZOOM_MIN ⇒ 任何 k ≥ ZOOM_MIN 都有 kP ≥ vw，四面都盖得住。
    for (let cy = -1; cy <= 0; cy++) {
      for (let cx = -1; cx <= 0; cx++) {
        for (let j = 0; j < rows; j++) {
          for (let i = 0; i < cols; i++) {
            tiles.push({
              key: `${cx}:${cy}:${i}:${j}`,
              idx: (i + j * cols) % items.length,
              left: cx * periodX + i * pitch,
              top: cy * periodY + j * pitch,
            });
          }
        }
      }
    }

    return { cell, cols, rows, periodX, periodY, tiles };
  }, [size, items]);

  /** 把任意位移画上去（唯一的写 DOM 的地方）。
   *  缩放后的图案周期在**屏幕坐标**里是 P·k，所以取模也用 P·k ——
   *  不然缩小之后 wrap 点对不上，画面会一顿一顿地跳。 */
  const paint = useCallback(() => {
    const el = layerRef.current;
    if (!el) return;
    const k = zoom.current;
    const px = period.current.x * k;
    const py = period.current.y * k;
    el.style.transform = `translate3d(${mod(off.current.x, px)}px, ${mod(
      off.current.y,
      py,
    )}px, 0) scale(${k})`;
  }, []);

  useEffect(() => {
    if (!layout) return;
    period.current = { x: layout.periodX, y: layout.periodY };
    paint();
  }, [layout, paint]);

  /* ── 惯性 ────────────────────────────────────────────────── */
  const stopGlide = useCallback(() => {
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = 0;
  }, []);

  const glide = useCallback(
    (vx: number, vy: number) => {
      stopGlide();
      let t = performance.now();
      const step = (now: number) => {
        const dt = Math.min(64, now - t); // 切标签页回来时 dt 会很大，夹住
        t = now;
        const decay = Math.pow(FRICTION, dt / 16.7);
        vx *= decay;
        vy *= decay;
        off.current.x += (vx * dt) / 1000;
        off.current.y += (vy * dt) / 1000;
        paint();
        if (Math.hypot(vx, vy) > MIN_V) raf.current = requestAnimationFrame(step);
        else raf.current = 0;
      };
      raf.current = requestAnimationFrame(step);
    },
    [paint, stopGlide],
  );

  useEffect(() => stopGlide, [stopGlide]);

  /* ── 滚轮缩放（绕指针做锚点）─────────────────────────────── */
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      // 这个页面本来就不滚，所以一律吃掉；不 preventDefault 的话
      // 触控板双指（ctrlKey 的捏合）会被浏览器当成整页缩放。
      e.preventDefault();

      // deltaMode：0=像素 1=行 2=页，鼠标滚轮各家不一样，先归一成像素
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dy = Math.max(-160, Math.min(160, e.deltaY * unit));
      const k = zoom.current;
      const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, k * Math.exp(-dy * ZOOM_SPEED)));
      if (next === k) return;

      // 锚点：屏幕 = T + k·p。要让指针下的那张图不动，就保持 p 不变反解新的 T。
      const tx = mod(off.current.x, period.current.x * k);
      const ty = mod(off.current.y, period.current.y * k);
      const ax = (e.clientX - tx) / k;
      const ay = (e.clientY - ty) / k;

      zoom.current = next;
      off.current.x = e.clientX - ax * next;
      off.current.y = e.clientY - ay * next;
      paint();
    };

    // 必须 passive:false —— React 的 onWheel 是被动监听，拿不到 preventDefault
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [paint]);

  /* ── 指针 ────────────────────────────────────────────────── */
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    stopGlide();
    drag.current = {
      id: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      baseX: off.current.x,
      baseY: off.current.y,
      lastX: e.clientX,
      lastY: e.clientY,
      lastT: performance.now(),
      vx: 0,
      vy: 0,
      moved: false,
    };
    sameSpot.current = null; // 上一轮留下的点击目标作废
    surfaceRef.current?.setPointerCapture(e.pointerId);
    setDragging(true);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;

    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) > TAP_SLOP) {
      d.moved = true;
      setMoved(true);
    }

    off.current.x = d.baseX + dx;
    off.current.y = d.baseY + dy;
    paint();

    const now = performance.now();
    const dt = now - d.lastT;
    if (dt > 0) {
      // 指数平滑：最后一个 move 事件经常只有一个采样点，直接拿它当速度会抖
      const ivx = ((e.clientX - d.lastX) / dt) * 1000;
      const ivy = ((e.clientY - d.lastY) / dt) * 1000;
      d.vx = d.vx * 0.6 + ivx * 0.4;
      d.vy = d.vy * 0.6 + ivy * 0.4;
    }
    d.lastX = e.clientX;
    d.lastY = e.clientY;
    d.lastT = now;
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    drag.current = null;
    setDragging(false);
    surfaceRef.current?.releasePointerCapture(e.pointerId);

    if (d.moved) {
      // 抬手前 60ms 内没再动 ⇒ 视为已经停住，别再滑（否则「拖到位后轻轻一放」会漂）
      if (!reduce.current && performance.now() - d.lastT < 60) {
        const vx = Math.max(-MAX_V, Math.min(MAX_V, d.vx));
        const vy = Math.max(-MAX_V, Math.min(MAX_V, d.vy));
        if (Math.hypot(vx, vy) > 240) glide(vx, vy);
      }
      return;
    }

    sameSpot.current = { x: e.clientX, y: e.clientY };
  };

  const onClickCapture = (e: React.MouseEvent) => {
    // 拖动结束时浏览器仍会补一个 click —— 那时 sameSpot 是空的，正好挡掉
    const spot = sameSpot.current;
    if (!spot) return;
    sameSpot.current = null;
    const el = document
      .elementFromPoint(e.clientX, e.clientY)
      ?.closest<HTMLElement>('[data-gallery-idx]');
    if (!el) return;
    setView(Number(el.dataset.galleryIdx));
  };

  /* ── 图片加载状态 ────────────────────────────────────────── */
  const onImgLoad = (id: string, e: React.SyntheticEvent<HTMLImageElement>) => {
    seen.current.add(id);
    e.currentTarget.closest('.q-wall__tile')?.classList.add('is-ready');
  };

  const onImgError = (id: string, e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const tile = img.closest('.q-wall__tile');

    /* 第一次失败先**静默重试**一次：国内到 CF 的路由经常单张断流/超时，多半第二次就好，
       而访客不该为一次抖动看到一块空位。
       · 按**元素**记（img.dataset.retried），不按 id —— 同一张图在图案里出现 2~4 次，
         一个副本失败不代表另一个也失败。
       · 带 ?r=1 是为了绕开这次失败留在 HTTP 缓存里的否定结果；R2 上是 immutable，
         同一 URL 重取大概率还是同一份坏响应。
       · 只重试一次，别变成无限重连（第二次失败就走下面那条真失败分支）。 */
    if (!img.dataset.retried) {
      img.dataset.retried = '1';
      window.setTimeout(() => {
        if (img.isConnected) img.src = `${tileSrc(id)}?r=1`;
      }, 600 + Math.random() * 400); // 抖开，别让一屏几十张同时回源
      return; // 这一轮不判失败，也不记进 seen（否则会误触「图源全挂」）
    }

    tile?.classList.add('is-failed');
    tile?.classList.remove('is-ready');
    failed.current.add(id);
    seen.current.add(id);
    // 发起过的请求全都失败（且不止一两张）⇒ 图源整体挂了，这时候再让访客拖一面空墙没意思
    if (seen.current.size >= 6 && failed.current.size >= seen.current.size) setBroken(true);
  };

  /** 悬停预取大图：鼠标扫过一排格子就有几张备好了 */
  const prefetch = (id: string) => {
    if (prefetched.current.has(id)) return;
    prefetched.current.add(id);
    const im = new Image();
    im.decoding = 'async';
    im.src = viewSrc(id);
  };

  /* ── 页面级：锁滚动 ──────────────────────────────────────── */
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('q-wall-page');

    /* 页里那份 sr-only 清单（给读屏和 no-JS）保持原样，就让它当**真链接**用 ——
       它列的是构建期样本，墙上铺的是随机取的一片，两套下标对不上，拦下来也只会
       打开错的那张。（早先这里挂过一段 `[data-gallery-open]` 的拦截，但页面从没
       渲染过这个属性，等于死代码，2026-11-12 删掉。） */
    return () => {
      root.classList.remove('q-wall-page');
    };
  }, []);

  /* ── 键盘：方向键推动画面；灯箱开着时交给灯箱 ─────────────── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const total = items?.length ?? 0;
      if (view !== null && total) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setView(null);
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const step = e.key === 'ArrowRight' ? 1 : -1;
          setView((v) => (v === null ? v : (v + step + total) % total));
        } else if (e.key === 'Tab') {
          /* 焦点圈在弹层里：上一张 / 下一张 / 关闭 三个按钮环形轮转。
             不做这一步，Tab 会穿到背后的导航 —— 键盘和读屏用户会「跳出」对话框，
             再按几下才摸回来。 */
          const list = Array.from(
            dialogRef.current?.querySelectorAll<HTMLElement>('button') ?? [],
          );
          if (!list.length) return;
          e.preventDefault();
          const dir = e.shiftKey ? -1 : 1;
          const i = list.indexOf(document.activeElement as HTMLElement);
          list[i < 0 ? 0 : (i + dir + list.length) % list.length].focus();
        }
        return;
      }
      if (e.target !== surfaceRef.current) return;
      const step = e.shiftKey ? 320 : 120;
      const map: Record<string, [number, number]> = {
        ArrowLeft: [step, 0],
        ArrowRight: [-step, 0],
        ArrowUp: [0, step],
        ArrowDown: [0, -step],
      };
      const delta = map[e.key];
      if (!delta) return;
      e.preventDefault();
      stopGlide();
      off.current.x += delta[0];
      off.current.y += delta[1];
      paint();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view, items, paint, stopGlide]);

  /* ── 灯箱开合：焦点进出 + 背后整块失效 ───────────────────── */
  const wasOpen = useRef(false);
  useEffect(() => {
    const wall = wallRef.current;
    if (view !== null) {
      wasOpen.current = true;
      /* inert 让背后的墙对 Tab、读屏和点击一起失效 —— 比只做 focus trap 干净：
         单纯拦 Tab 的话，读屏的虚拟光标照样能念到墙里的 140 个瓦片。 */
      wall?.setAttribute('inert', '');
      closeRef.current?.focus();
    } else if (wasOpen.current) {
      wasOpen.current = false;
      // 先解除 inert 再把焦点还给画布，否则 focus() 打在一个 inert 元素上会失效
      wall?.removeAttribute('inert');
      surfaceRef.current?.focus();
    }
  }, [view]);

  const total = items?.length ?? 0;
  const current = items && view !== null ? items[view] : null;

  return (
    /*
     * ⚠️ 灯箱（.q-wall-view）**不能**放进 .q-wall 里面：.q-wall 带 z-index:0，
     * 那是一个层叠上下文 —— 里面的 z-index:300 只在这个上下文里算数，实际层级
     * 还是「墙」这一层，会被 z-50 的导航压在下面（截图里导航亮在暗背景之上就是这个）。
     * 所以在 body 这一层并列：墙 / 提示 / 灯箱，各用各的 z-index。
     */
    <>
      <div ref={wallRef} className={`q-wall${dragging ? ' is-dragging' : ''}`}>
        <div
          ref={surfaceRef}
          className="q-wall__surface"
          role="region"
          aria-label="画市：可拖动的图片墙，方向键也能推"
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onClickCapture={onClickCapture}
        >
          <div ref={layerRef} className="q-wall__layer" aria-hidden="true">
            {layout?.tiles.map((t) => {
              const item = items?.[t.idx];
              if (!item) return null;
              return (
                <button
                  key={t.key}
                  type="button"
                  tabIndex={-1}
                  data-gallery-idx={t.idx}
                  className="q-wall__tile"
                  style={{ left: t.left, top: t.top, width: layout.cell, height: layout.cell }}
                  onPointerEnter={() => prefetch(item.id)}
                  onFocus={() => prefetch(item.id)}
                >
                  <img
                    src={tileSrc(item.id)}
                    alt=""
                    width={560}
                    height={560}
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                    onLoad={(e) => onImgLoad(item.id, e)}
                    onError={(e) => onImgError(item.id, e)}
                  />
                </button>
              );
            })}
          </div>
        </div>

        {/* 取索引的空档：整屏一枚提示，别让访客对着一块奶油色发呆 */}
        {!items && !broken && (
          <p className="q-wall__loading" role="status">
            <span className="q-wall__spinner" aria-hidden="true" />
            正在取图
          </p>
        )}

        {/* 图源整体连不上：给一条**能点的**出路，而不是一面空墙 */}
        {broken && (
          <div className="q-wall__loading" role="alert">
            <span>图源没连上</span>
            <button type="button" className="q-wall__retry" onClick={load}>
              重试
            </button>
          </div>
        )}

        <p className={`q-wall__hint${moved || broken ? ' is-gone' : ''}`} aria-hidden="true">
          <span className="hidden md:inline">按住拖动 · 滚轮缩放 · 点击看大图</span>
          <span className="md:hidden">拖动画墙 · 轻点看大图</span>
        </p>

        {gallerySource && (
          <p className="q-wall__credit">
            图片来自{' '}
            <a href={gallerySource} target="_blank" rel="noopener noreferrer">
              昭鸢笺 · 画廊
            </a>
          </p>
        )}
      </div>

      {/* 看大图 */}
      <div
        ref={dialogRef}
        className={`q-wall-view${current ? ' is-open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="看大图"
        aria-hidden={current ? undefined : true}
      >
        <div className="q-wall-view__stage" onClick={() => setView(null)}>
          {current && (
            <img
              key={current.id}
              className="q-wall-view__img"
              src={viewSrc(current.id)}
              width={current.w}
              height={current.h}
              alt=""
              decoding="async"
            />
          )}
        </div>

        <button
          type="button"
          className="q-wall-view__btn q-wall-view__btn--prev"
          aria-label="上一张"
          onClick={() => setView((v) => (v === null ? v : (v - 1 + total) % total))}
        >
          ‹
        </button>
        <button
          type="button"
          className="q-wall-view__btn q-wall-view__btn--next"
          aria-label="下一张"
          onClick={() => setView((v) => (v === null ? v : (v + 1) % total))}
        >
          ›
        </button>
        <button
          ref={closeRef}
          type="button"
          className="q-wall-view__btn q-wall-view__btn--close"
          aria-label="关闭"
          onClick={() => setView(null)}
        >
          ×
        </button>
        <p className="q-wall-view__count" aria-hidden="true">
          {view !== null ? `${view + 1} / ${total}` : ''}
        </p>
      </div>
    </>
  );
}
