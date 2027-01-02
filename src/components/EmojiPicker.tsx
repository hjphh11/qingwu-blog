import { useEffect, useMemo, useRef, useState } from 'react';
import { EMOJI_LABELS, EMOJI_PACKS } from '../lib/emojis';

/**
 * 表情面板（自己写，不引任何第三方组件库）。
 *
 * 每套包各一个 tab（平滑 / 阿鲁 / … / 爱弥斯），点一下往输入框里插 `:[key]`。
 * **图片全放 public**，不走 CDN —— 表情是留言的一部分，第三方挂掉不该开天窗。
 *
 * 为什么是「插入 token」而不是「插入 <img>」：留言存的是纯文本，
 * 表情在渲染时由 `src/lib/richText.ts` 换成图片。这样：
 *   · 数据库里没有 HTML，后台、邮件、AI 审核看到的都是可读文本；
 *   · 哪天想换一套表情，只改渲染层，历史留言自动跟着变。
 *
 * 2027-01-02 重写：
 *   · 面板放大到 24rem，格子 44px / 图 32px（原来格 32px 太挤、图太小）；
 *   · 网格用 auto-fill 自适应列数，不再横向溢出（旧版 9 列比面板还宽，底下一根横向滚动条）；
 *   · 关闭按钮、tab 条、滚动条全部原生手写 CSS（见 rich.css 的 .q-emoji-pop）；
 *   · 位置：`placement="top"` 时浮在上方（长亭输入区在页面最底部），左/右对齐由 `align` 决定
 *     —— 长亭里传 align="left"，让面板正好在「表情」按钮上方；评论/友链默认仍是向下左对齐。
 */
export default function EmojiPicker({
  open,
  onPick,
  onClose,
  placement = 'bottom',
  align,
}: {
  open: boolean;
  onPick: (key: string) => void;
  onClose: () => void;
  /** 往哪边弹。默认向下（评论区上面有内容），长亭输入区在底部所以用 top。 */
  placement?: 'bottom' | 'top';
  /** 水平对齐。不给时：top 默认右对齐、bottom 默认左对齐（保持旧调用点的位置不变）。 */
  align?: 'left' | 'right';
}) {
  const [tab, setTab] = useState(0);
  const [broken, setBroken] = useState<Record<string, boolean>>({});
  /** 悬停格子的中文涵义提示（坐标相对面板左上角） */
  const [hover, setHover] = useState<{ key: string; label: string; x: number; y: number } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);

  // 点外面 / 按 Esc 关掉。用 pointerdown 而不是 click：
  // click 在拖选文字结束时会误触，pointerdown 更贴近「点到别处了」的直觉。
  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent | TouchEvent) => {
      if (boxRef.current && !boxRef.current.contains(ev.target as Node)) onClose();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown, { passive: true });
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  // 换包时回到顶部（不然切到小包会悬在中间）
  useEffect(() => {
    if (gridRef.current) gridRef.current.scrollTop = 0;
    setHover(null);
  }, [tab, open]);

  // tab 条是单行横向滚动（见 rich.css）：桌面鼠标滚轮默认只滚纵向，
  // 这里把纵向滚轮转成横向，不然鼠标用户只能去拖那根隐藏滚动条。
  // React 的 onWheel 挂到根上是 passive 的，preventDefault 无效 —— 自己 addEventListener。
  useEffect(() => {
    if (!open) return;
    const el = tabsRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
      el.scrollLeft += ev.deltaY;
      ev.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [open]);

  const pack = useMemo(
    () => EMOJI_PACKS[Math.min(tab, EMOJI_PACKS.length - 1)] ?? EMOJI_PACKS[0]!,
    [tab],
  );

  if (!open) return null;
  const side = align ?? (placement === 'top' ? 'right' : 'left');

  return (
    <div
      ref={boxRef}
      role="dialog"
      aria-label="表情"
      className={`q-emoji-pop is-${placement} align-${side}`}
    >
      <div className="q-emoji-pop__head">
        <div ref={tabsRef} className="q-emoji-pop__tabs" role="tablist" aria-label="表情包">
          {EMOJI_PACKS.map((p, idx) => (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={idx === tab}
              onClick={(ev) => {
                setTab(idx);
                // 选中的 tab 滚到可见区（窄屏下后面的包要横向滑过去才看得到）
                ev.currentTarget.scrollIntoView({ inline: 'center', block: 'nearest' });
              }}
              className={`q-emoji-pop__tab${idx === tab ? ' is-on' : ''}`}
            >
              {p.label}
            </button>
          ))}
        </div>
        <button type="button" onClick={onClose} aria-label="收起表情" className="q-emoji-pop__x">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <div
        ref={gridRef}
        className="q-emoji-pop__grid"
        role="tabpanel"
        aria-label={pack.label}
        onMouseLeave={() => setHover(null)}
        onScroll={() => setHover(null)}
      >
        {pack.items.map((key) => {
          const bad = broken[`${pack.id}/${key}`];
          const label = EMOJI_LABELS[key] || key;
          return (
            <button
              key={key}
              type="button"
              aria-label={`${label}（:${key}:）`}
              /* 按下时别让输入区失焦：保住 contenteditable 里的光标位置，表情才会插在原处 */
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onPick(key)}
              onMouseEnter={(ev) => {
                const box = boxRef.current?.getBoundingClientRect();
                const r = ev.currentTarget.getBoundingClientRect();
                if (!box) return;
                // 提示框跟着格子走，夹在面板左右边界里别被裁掉
                const x = Math.min(Math.max(r.left - box.left + r.width / 2, 48), box.width - 48);
                setHover({ key, label, x, y: r.top - box.top });
              }}
              onFocus={(ev) => {
                const box = boxRef.current?.getBoundingClientRect();
                const r = ev.currentTarget.getBoundingClientRect();
                if (!box) return;
                const x = Math.min(Math.max(r.left - box.left + r.width / 2, 48), box.width - 48);
                setHover({ key, label, x, y: r.top - box.top });
              }}
              onBlur={() => setHover(null)}
              className="q-emoji-pop__cell"
            >
              {bad ? (
                <span className="q-emoji-pop__fallback" aria-hidden="true">
                  {key.slice(0, 2)}
                </span>
              ) : (
                <img
                  src={`${pack.base}/${key}${pack.ext}`}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                  /* 静态图偶尔会被限流/网络抖一下，浏览器不重试，格子里就留个破图。
                     失败过就带个参数重取一次，只试一次（data-retried 标记）。 */
                  onError={(e) => {
                    const img = e.currentTarget;
                    if (!img.dataset.retried) {
                      img.dataset.retried = '1';
                      img.src = `${pack.base}/${key}${pack.ext}?r=1`;
                      return;
                    }
                    setBroken((prev) => ({ ...prev, [`${pack.id}/${key}`]: true }));
                  }}
                />
              )}
            </button>
          );
        })}
      </div>

      {hover && (
        <div className="q-emoji-pop__tip" role="tooltip" style={{ left: hover.x, top: hover.y }}>
          <b>{hover.label}</b>
          <span>:{hover.key}:</span>
        </div>
      )}

      <div className="q-emoji-pop__foot">
        <span>{pack.label}</span>
        <span>{pack.items.length} 个</span>
        <span className="q-emoji-pop__hint">悬停看含义 · 点一下插入</span>
      </div>
    </div>
  );
}
