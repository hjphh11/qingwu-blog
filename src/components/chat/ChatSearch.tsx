import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MorphIcon } from 'morphicons/react';
import { CircleAlert, LoaderCircle, Search, X } from '../../lib/icons';
import { search, type SearchHit } from '../../lib/chat';
import { useDialogFocus } from '../../lib/useDialogFocus';

/**
 * 长亭 · 搜索聊天记录
 *
 * 为什么用 portal 挂在 body 上：聊天卡片是 `overflow: hidden`，
 * 任何在它内部 absolute 定位的浮层都会被裁掉一角（表情面板已经踩过一次）。
 *
 * 输入 300ms 防抖：每敲一个字都打接口的话，一次搜索会发十几个请求，
 * 而人打字的速度远快于一次往返。
 */
export default function ChatSearch({
  onClose,
  onPick,
}: {
  onClose: () => void;
  onPick: (hit: SearchHit) => void;
}) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [busy, setBusy] = useState(false);
  /** 搜过一次之后才显示「没找到」—— 一进来就说「没有」很怪 */
  const [asked, setAsked] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const panelRef = useDialogFocus(true, onClose);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const text = q.trim();
    setHits([]);
    setAsked(false);
    setFailed(false);
    setBusy(text.length >= 2);
    if (text.length < 2) return;
    let alive = true;
    const timer = window.setTimeout(async () => {
      try {
        const rows = await search(text);
        if (!alive) return;
        setHits(rows);
        setAsked(true);
      } catch {
        if (alive) setFailed(true);
      } finally {
        if (alive) setBusy(false);
      }
    }, 300);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [q, attempt]);

  return createPortal(
    <div className="q-chatsearch" role="dialog" aria-modal="true" aria-label="搜索聊天记录">
      {/* 键盘可用 Esc 或面板内的关闭按钮。 */}
      <button
        type="button"
        className="q-chatsearch__mask"
        tabIndex={-1}
        aria-label="关掉搜索"
        onClick={onClose}
      />
      <div className="q-chatsearch__panel" ref={panelRef} tabIndex={-1}>
        <div className="q-chatsearch__head">
          <MorphIcon icon={Search} size={14} color="currentColor" />
          <input
            ref={inputRef}
            data-dialog-focus
            className="q-chatsearch__input"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜聊天记录，至少两个字"
            aria-label="搜索关键词"
          />
          {busy && <MorphIcon icon={LoaderCircle} size={14} color="currentColor" />}
          <button type="button" onClick={onClose} aria-label="关闭搜索">
            <MorphIcon icon={X} size={14} color="currentColor" />
          </button>
        </div>

        <div className="q-chatsearch__body" aria-busy={busy}>
          {failed && (
            <div className="q-chatsearch__hint">
              <span role="alert">搜索暂时失败。</span>
              <button type="button" onClick={() => {
                inputRef.current?.focus();
                setAttempt((n) => n + 1);
              }}>再试一次</button>
            </div>
          )}
          {q.trim().length > 0 && q.trim().length < 2 && (
            <p className="q-chatsearch__hint">再打一个字</p>
          )}

          {asked && hits.length === 0 && !busy && (
            <p className="q-chatsearch__hint" role="status">
              <MorphIcon icon={CircleAlert} size={13} color="currentColor" />
              没找到「{q.trim()}」
            </p>
          )}

          {hits.length > 0 && (
            <ul className="q-chatsearch__list">
              {hits.map((h) => (
                <li key={h.id}>
                  <button type="button" onClick={() => onPick(h)}>
                    <span className="q-chatsearch__av" aria-hidden="true">
                      {/* 同提及列表：首字垫底、img 盖上面（background-image 会被文字盖住） */}
                      {h.name.slice(0, 1)}
                      {h.avatar && (
                        <img
                          src={h.avatar}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          onError={(e) => {
                            e.currentTarget.style.display = 'none';
                          }}
                        />
                      )}
                    </span>
                    <span className="q-chatsearch__main">
                      <span className="q-chatsearch__meta">
                        {h.name}
                        <time dateTime={h.at}>{new Date(h.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>
                        {h.recalled && <em>已撤回</em>}
                      </span>
                      <span className="q-chatsearch__text">{h.body.replace(/\s+/g, ' ').slice(0, 90)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
