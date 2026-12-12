import { useEffect, useRef, useState } from 'react';
import HanziWriter from 'hanzi-writer';
import { useReducedMotion } from 'motion/react';
import { connectGuidePortrait } from '../lib/guidePortrait';

const GREETING = '欢迎来到清吾的小屋';
const CHARS = Array.from(GREETING);
/**
 * 按语义断成两行：「欢迎来到」/「清吾的小屋」。
 *
 * ⚠️ 不要在 JSX 里用 `flex-wrap` 让它自己折 —— 之前就是那样，格子固定 92px，
 * 窄屏会散成 3+3+3（390）甚至 2+2+2+2+1（320，最后那个「到」孤零零一行，
 * 整块标题吃掉 552px 高）。行数一旦交给浏览器自由折，小屏必然碎。
 * 这里把行固定下来，尺寸交给 CSS 的 `--greet-cell` 随视口收缩（见 effects.css 的 .q-greet）。
 */
const GREET_LINES = [CHARS.slice(0, 4), CHARS.slice(4)];
/** 取不到实测尺寸时的兜底（理论上不会发生，CSS 一定给了宽度） */
const CELL_FALLBACK = 92;

// 副标文案,按「 · 」切成三段,供逐词模糊浮现。
const SUBTITLE_PARTS = '写技术 · 记生活 · 一个温馨二次元的小角落'.split('·').map((s) => s.trim());

// 把问候语一次性画成静态字(降低动效 / 用户点「跳过」时用)。
// ⚠️ 只改格子的**内容**,绝不动格子本身 —— 格子是 React 渲染的,清空它们会让
// React 的记账对不上,下次渲染会直接报 removeChild。
function paintStatic(container: HTMLElement) {
  const cells = Array.from(container.querySelectorAll<HTMLElement>('.char-cell'));
  cells.forEach((cell, i) => {
    cell.textContent = '';
    const span = document.createElement('span');
    // 字号跟着格子走（见 effects.css 的 .q-greet__char）——写死 88px 在窄屏会撑破格子
    span.className = 'q-greet__char font-hand';
    span.textContent = CHARS[i] ?? '';
    cell.appendChild(span);
  });
}

// 首页 Hero:左=Hanzi Writer 笔顺问候,右=爱弥斯（随滚动移入文章导读）。
export default function Hero({ latest }: { latest?: { title: string; href: string } }) {
  const heroRef = useRef<HTMLElement>(null);
  const greetingRef = useRef<HTMLDivElement>(null);
  const cancelledRef = useRef(false);
  const emisRef = useRef<HTMLImageElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [done, setDone] = useState(false);
  /** 立绘的占位层收不收,由这里说了算(原因见 JSX 里 data-media-self 的说明)。 */
  const [imgReady, setImgReady] = useState(false);
  /** 2.5D 活化是否已启用。开屏交接完才置 true —— 原因见下面那个 effect。 */
  const [idle, setIdle] = useState(false);
  const reduce = useReducedMotion();

  useEffect(() => {
    if (!idle || !stageRef.current || !emisRef.current) return;
    return connectGuidePortrait(stageRef.current, emisRef.current);
  }, [idle]);

  useEffect(() => {
    const container = greetingRef.current;
    if (!container) return;
    // 格子在服务端就已经渲染好了,这里只取出来往里作画(见 JSX 里的说明)。
    const cells = Array.from(container.querySelectorAll<HTMLElement>('.char-cell'));
    if (cells.length !== CHARS.length) return;

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let cancelled = false;

    /* 格子尺寸由 CSS 的 --greet-cell 决定（随视口收缩），这里量一次真值交给 HanziWriter。
       它的 svg 带固定 width/height，量错会让笔迹越出格子。
       刻意不监听 resize 重建：svg 上有 100% 的 CSS 兜底（viewBox 会跟着缩放），
       重建反而会把已经写好的字清空。 */
    const cellBox = cells[0].getBoundingClientRect();
    const cellW = Math.round(cellBox.width) || CELL_FALLBACK;
    const cellH = Math.round(cellBox.height) || Math.round((cellW * 104) / 92);
    // padding 原来是固定 4px，小屏格子只有 50px 时它会吃掉太多笔画空间
    const cellPad = Math.max(2, Math.round(cellW * 0.043));

    const loadData = (
      char: string,
      onLoad: (data: any) => void,
      onError: (err?: any) => void,
    ) => {
      fetch(`/hanzi/${char}.json`)
        .then((r) => r.json())
        .then((data) => onLoad(data))
        .catch((err) => onError(err));
    };

    // 同一会话回到首页时直接给出完整问候。
    let seen = false;
    try {
      seen = sessionStorage.getItem('qingwu:greeting') === '1';
      sessionStorage.setItem('qingwu:greeting', '1');
    } catch { /* 禁用存储时仍可跳过。 */ }
    if (reduceMotion || seen) {
      paintStatic(container);
      setDone(true);
      return;
    }

    const startNext = (index: number) => {
      if (cancelled || cancelledRef.current || index >= CHARS.length) {
        if (index >= CHARS.length) setDone(true);
        return;
      }
      // 只往**已经存在**的格子里作画 —— 不再 appendChild,
      // 所以首屏这十几秒里容器高度一动不动,副标题不会再被顶上顶下。
      const writer = HanziWriter.create(cells[index], CHARS[index], {
        width: cellW,
        height: cellH,
        padding: cellPad,
        delayBetweenStrokes: 30,
        strokeAnimationSpeed: 3,
        strokeFadeDuration: 150,
        strokeWidth: 4,
        showCharacter: false,
        showOutline: false,
        strokeColor: '#4a3728',
        outlineColor: 'rgba(74, 55, 40, 0.25)',
        charDataLoader: loadData,
      });
      writer
        .animateCharacter({
          onComplete: () => startNext(index + 1),
        })
        .catch(() => startNext(index + 1));
    };

    startNext(0);
    return () => {
      cancelled = true;
    };
  }, []);

  // 立绘占位层:self-managed,并且补一次「命中缓存」的判定 ——
  // 那种情况下 img 的 load 事件不会再触发,不补就会一直停在占位层上。
  useEffect(() => {
    const img = emisRef.current;
    if (img?.complete && img.naturalWidth > 0) setImgReady(true);
  }, []);

  /* ── 2.5D 活化的启动门禁 ──────────────────────────────────────
     开屏用 getBoundingClientRect() 量 [data-emis-hero] 的矩形做 FLIP 归位,
     而那个矩形**包含 transform**。呼吸/微摆/视线跟随只要在交接前跑起来,
     落点就会偏 —— 所以必须等开屏广播 'qingwu:splash-done'。

     ⚠️ 两个 class 都要判:开屏接管的那一刻会把 `q-splash-pending` 换成
     `q-splash-running`(见 Splash.tsx 里「幕布交还给开屏层」那两行)。
     只判 pending 的话,凡是水合发生在接管之后的,都会被判成「没有开屏」而立刻开动,
     归位就落偏了 —— 这个错实测过一次。
     没播开屏时(第二次访问 / 非首页)两个 class 都不在,那就立刻开始。 */
  useEffect(() => {
    const start = () => setIdle(true);
    const root = document.documentElement;
    const splashOn = root.classList.contains('q-splash-pending') || root.classList.contains('q-splash-running');
    if (!splashOn) {
      start();
      return;
    }
    window.addEventListener('qingwu:splash-done', start, { once: true });
    // 兜底:开屏层万一挂了(脚本报错 / 被拦),3.6s 后自己开始 ——
    // 不能让立绘永远僵着。Layout 那段关键脚本的兜底是 5s 收幕,这里更早一点。
    const t = window.setTimeout(start, 3600);
    return () => {
      window.removeEventListener('qingwu:splash-done', start);
      clearTimeout(t);
    };
  }, []);

  /* ── 视线跟随 ────────────────────────────────────────────────
     指针位置 → 归一化到 -1..1 → 每帧 lerp 0.12 写进 CSS 变量。
     · 缓动只做一份(在 JS 里),CSS 那边**不能**再写 transition，否则叠成明显滞后。
     · 缓动到位就停 rAF —— 常驻 rAF 是白烧 CPU，而这个值只在鼠标动的时候才有意义。
     · 输出很克制:位移 7px / 转角 2.2°,再大就成了「晃」而不是「看过来」。 */
  useEffect(() => {
    if (!idle || reduce === true) return;
    if (!window.matchMedia('(pointer: fine)').matches) return;
    const stage = stageRef.current;
    if (!stage) return;

    let raf = 0;
    let tx = 0;
    let ty = 0;
    let cx = 0;
    let cy = 0;

    const tick = () => {
      raf = 0;
      cx += (tx - cx) * 0.12;
      cy += (ty - cy) * 0.12;
      stage.style.setProperty('--emis-x', cx.toFixed(4));
      stage.style.setProperty('--emis-y', cy.toFixed(4));
      if (Math.abs(tx - cx) > 0.002 || Math.abs(ty - cy) > 0.002) {
        raf = requestAnimationFrame(tick);
      }
    };

    const onMove = (e: PointerEvent) => {
      const r = stage.getBoundingClientRect();
      // 以立绘中心为原点，分母用「半屏」——鼠标在屏幕边缘时刚好到 ±1
      tx = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / (window.innerWidth / 2)));
      ty = Math.max(-1, Math.min(1, (e.clientY - (r.top + r.height / 2)) / (window.innerHeight / 2)));
      if (!raf) raf = requestAnimationFrame(tick);
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [idle, reduce]);

  /* ── 发梢光影：**不做** ─────────────────────────────────────
     做过一版「整画布剪影当遮罩 + 暖白扫光」，验收能过但画面不行：
     官方立绘是浅色暖调，screen 叠加的扫光只会把配色冲淡（红领结、棕裙发白）；
     压到 0.28 才不伤画面，可那时又几乎看不见 —— 看得见就毁、看不见就白做。
     与第 4 条光场失败同因：加色光落在浅色画面上只会变淡。所以去掉，不留半成品。 */

  const skip = () => {
    cancelledRef.current = true;
    const c = greetingRef.current;
    if (c) paintStatic(c);
    setDone(true);
  };

  return (
    <section
      ref={heroRef}
      className="relative z-[2] flex items-stretch px-[var(--shell-gutter)] pb-5 pt-20 md:pt-28"
    >
      <div className="mx-auto flex w-full max-w-[calc(var(--shell-max)-2*var(--shell-gutter))] flex-col items-center gap-4 md:flex-row md:items-start md:justify-between md:gap-12">
        {/* 左侧笔顺问候与最新文章入口。
            `q-greet-host` 建立 inline-size 容器（effects.css）——笔顺格子的宽度要按
            **这一列实际有多宽**算，不是按视口算：md 区间右侧立绘固定占 338–374px，
            按视口算式会算出 5 个 92px 的格子，把立绘挤出视口（实测 768 溢出 138px）。 */}
        <div className="q-greet-host order-2 flex w-full min-w-0 max-w-[680px] flex-1 flex-col md:order-1 md:self-center">
          {/* 首页原本没有任何 h1(笔顺问候是 canvas,不是文本节点),
              屏幕阅读器和 SEO 都拿不到页面主标题。这里补一个视觉隐藏的 h1。 */}
          <h1 className="sr-only">欢迎来到清吾的小屋 · 清吾的个人博客</h1>
          {/* 「先占位,再作画」:格子在这里(服务端)一次渲染好,容器高度从第一帧
              起就是最终高度;后面逐字作画只在**已有格子**里落笔。
              之前是「一个字画完才 appendChild 下一个」,首屏十几秒里副标题被顶上
              顶下三次(+104 / +112 / −44px)。
              ⚠️ 格子归 React 管,JS 只能改它们的**内容**(HanziWriter 的 svg /
              静态字),不要增删格子本身。
              ⚠️ 两行是**固定**的(GREET_LINES),尺寸由 CSS --greet-cell 收缩 ——
              格子宽度不再写死在这里,否则窄屏会被浏览器折成 2+2+2+2+1。 */}
          <div ref={greetingRef} className="q-greet" aria-hidden="true">
            {GREET_LINES.map((line, li) => (
              <div key={li} className="q-greet__line">
                {line.map((ch, i) => (
                  <div key={`${li}-${i}`} className="char-cell" />
                ))}
              </div>
            ))}
          </div>
          {/* 逐字写完要十几秒,给急性子一个「直接看完整版」的出口。
              用 invisible 而不是从 DOM 里摘掉 —— 按钮自己消失会把下面的副标题
              往上带一截,那是白白多出来的一次位移。 */}
          <button
            type="button"
            onClick={skip}
            className={`-ml-2 w-fit rounded-lg px-2 py-1 text-xs text-subtle underline decoration-dotted underline-offset-4 transition-colors hover:text-accent ${
              done ? 'invisible' : ''
            }`}
          >
            跳过笔顺动画
          </button>
          {/* 副标：逐词浮现。
              ⚠️ 这里原来用 motion 的 variants（opacity + blur + y，delayChildren 0.5 /
              stagger 0.14 / duration 0.7）。问题不是「好不好看」，而是**它把首屏
              LCP 拖到了 8.3 秒**：这些词要等 React 水合才变可见，在「4G + 4× CPU 降速」
              下总共 6 秒起步；而且 filter: blur() 每帧都要重绘，低端机上更慢。
              实测首页 LCP：motion 版 8304ms（LCP 元素就是最后那个词），CSS 版 2.0s。
              现在改成纯 CSS 动画：由 Layout 在首帧前加的 .qjs 驱动，SSR 出来就能播，
              不等水合；去掉 blur（只留位移 + 透明度），观感几乎一样但代价小一个量级。
              每个词的间隔用内联 animation-delay，服务端就能算好。 */}
          <p className="q-sub mt-2 text-base leading-relaxed text-subtle">
            {SUBTITLE_PARTS.map((part, i) => (
              <span key={i} className="q-sub__part" style={{ animationDelay: `${0.12 + i * 0.08}s` }}>
                {i > 0 && (
                  <span className="q-sub__sep mx-2 text-crimson/70" aria-hidden="true">
                    ·
                  </span>
                )}
                {part}
              </span>
            ))}
          </p>
          {latest && (
            <a href={latest.href} className="q-latest group">
              <span className="text-sm text-accent">最近更新</span>
              <span className="font-display">{latest.title}</span>
              <span aria-hidden="true">↗</span>
            </a>
          )}
        </div>

        {/* 右:爱弥斯（外层保留原位，内层立绘移向文章导读）
            小屏上单独给一个较小的高度上限 —— 之前一律 h-[75svh],在手机上立绘
            几乎占满一屏,把问候挤到下面且首屏完全看不到正文。

            ⚠️ data-emis-hero 是开屏「归位」的落点:开屏层的爱弥斯用 FLIP 平移到
            这个元素的矩形上(运行时测量,所以三档视口共用一段代码)。
            它的 drop-shadow 也必须与 Splash.tsx 里的 SHADOW_* 三个常量一致 ——
            交接时两张图重叠,阴影不同就能看出换手。 */}
        <div
          className="order-1 flex shrink-0 justify-center md:order-2 md:self-center"
        >
          {/* 2.5D 在场（v6 第 5 条）。三层各管一件事，样式见 styles/emis.css：
                .q-emis        perspective，给 rotateY 一点纵深
                .q-emis__gaze  视线跟随（指针 → CSS 变量 → transform）
                .q-emis__idle  呼吸 + 微摆（一条 CSS 动画同时表态 scale 与 rotate）
              为什么要分层：同一元素上多个 transform 会互相覆盖，两个都写 transform 的
              动画只有一个能生效。 */}
          <div ref={stageRef} className={`q-emis${idle ? ' is-idle' : ''}`}>
            <div className="q-emis__gaze">
              <div className="q-emis__idle">
                {/* q-media = 玫瑰渐变占位 + 加载完淡出(见 global.css 第 ⑥ 条)。
                    立绘的盒子本来就被 width/height + h-[·svh] 锁死了,所以这里防的是
                    「白 → 图」那一下硬切,不是 CLS。
                    ⚠️ data-media-self:这个容器的 is-loaded 由**组件自己**管(下面的 imgReady),
                    不能让 Layout 的全局脚本在水合前改 class —— 实测会触发 React 的
                    hydration mismatch(`q-media` vs `q-media is-loaded`)。 */}
                <picture data-media-self className={`q-media q-media--sweep${imgReady ? ' is-loaded' : ''}`}>
                  <source srcSet="/images/emis/full.webp" type="image/webp" />
                  <img
                    ref={emisRef}
                    data-emis-hero
                    src="/images/emis/full.png"
                    alt="爱弥斯"
                    width={480}
                    height={760}
                    fetchPriority="high"
                    decoding="async"
                    onLoad={() => setImgReady(true)}
                    onError={() => setImgReady(true)}
                    className="h-[min(35svh,19rem)] w-auto max-w-[70vw] object-contain drop-shadow-[0_18px_40px_rgba(246,165,184,0.35)] sm:h-[36svh] md:h-[min(61svh,36rem)] md:max-w-[44vw]"
                  />
                </picture>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
