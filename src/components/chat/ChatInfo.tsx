import type { Ref } from 'react';
import { MorphIcon } from 'morphicons/react';
import { Bell, X } from '../../lib/icons';
import type { BlockedUser, PinInfo } from '../../lib/chat';

/**
 * 长亭 · 右侧「空间详情」
 *
 * 两块：频道公告 / 长亭的话；屏蔽过人才会多出「已屏蔽」。
 * 原来的「空间成员」卡已拿掉 —— 在线成员统一放到左栏「在线成员」（本站 + 大厅合并）。
 *
 * 公告优先显示站长置顶的那条消息（`pin`）：置顶是本页唯一能随时间更新的公告位，
 * 没置顶时退回仓库里写死的那段欢迎语。
 */

const RULES = [
  '欢迎来长亭。这里是清吾的一角，路过就坐坐，不必客气。',
  '说话留点余地；被冒犯了也可以直说，不用忍着。',
  '两分钟内可以撤回；一分钟十五句是上限，再快会被请去喝口茶。',
  '发言会过一遍 AI 审核，违规的内容会被收走。',
  '这里说的话会同步到 Matrix 大厅和其它互联站点；私聊和资料不会。',
];

export default function ChatInfo({
  pin,
  blocks,
  open,
  collapsed,
  panelRef,
  compact,
  onClose,
  onUnblock,
}: {
  /** 我屏蔽了谁（单向） */
  blocks: BlockedUser[];
  /** 站长置顶的那条；null = 没有置顶 */
  pin: PinInfo | null;
  /** 窄屏抽屉是否展开（≥1200 时它常驻，这个类名不起作用） */
  open: boolean;
  /**
   * 宽屏上被「信息栏」按钮收起来了。
   *
   * 收起后这一列宽度是 0（要留给动画），DOM 还在 —— 所以必须 inert，
   * 否则 Tab 会跳进一个看不见的面板里。
   */
  collapsed?: boolean;
  panelRef: Ref<HTMLElement>;
  compact: boolean;
  onClose: () => void;
  /** 取消屏蔽（只在这一张卡里出现） */
  onUnblock: (u: BlockedUser) => void | Promise<void>;
}) {
  return (
    <aside
      id="q-chat-info"
      ref={panelRef}
      tabIndex={-1}
      role={open ? 'dialog' : undefined}
      aria-modal={open || undefined}
      className={`q-info q-glass${open ? ' is-open' : ''}`}
      aria-label="空间详情"
      aria-hidden={collapsed || undefined}
      inert={collapsed || undefined}
    >
      <div className="q-info__head">
        <span className="q-info__title">
          <i aria-hidden="true" />
          空间详情
        </span>
        <button type="button" className="q-iconbtn" onClick={onClose} aria-label="收起空间详情" data-dialog-focus>
          <MorphIcon icon={X} size={15} color="currentColor" />
        </button>
      </div>

      <div className="q-info__scroll">
        {/* ——— ① 公告：玫瑰粉大色块 ——— */}
        <section className="q-notice">
          <div className="q-notice__top">
            <span className="q-notice__badge">
              <MorphIcon icon={Bell} size={11} color="currentColor" />
              频道公告
            </span>
            {pin && <span className="q-notice__pin">置顶</span>}
          </div>
          <h2 className="q-notice__t">
            {pin ? (pin.excerpt || `${pin.name} 置顶了一条消息`) : '欢迎来到长亭'}
          </h2>
          <p className="q-notice__b">
            {pin ? `由 ${pin.name} 置顶。` : '路过就进来坐坐。'}
            {compact ? '轻点消息即可回应或引用。' : '将鼠标移到消息上即可回应或引用。'}
          </p>
        </section>

        {/* ——— ② 已屏蔽（没屏蔽过就不占位置） ——— */}
        {blocks.length > 0 && (
          <section className="q-card">
            <div className="q-card__head">
              <span className="q-card__t">已屏蔽</span>
              <span className="q-card__n">{blocks.length} 人</span>
            </div>
            {/*
              这张卡只做一件事：让人找得到「我到底屏蔽了谁」。
              被屏蔽的人不在左栏在线名单里，不列出来就再也没法取消 ——
              那才是屏蔽最糟的形态（点错了就永远找不回来）。
            */}
            <ul className="q-blocked">
              {blocks.map((b) => (
                <li key={b.id} className="q-blocked__row">
                  <span className="q-blocked__av" aria-hidden="true">
                    {b.name.slice(0, 1)}
                    {b.avatar && (
                      <img
                        src={b.avatar}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                      />
                    )}
                  </span>
                  <span className="q-blocked__name">{b.name}</span>
                  <button
                    type="button"
                    className="q-blocked__undo"
                    onClick={() => void onUnblock(b)}
                  >
                    取消屏蔽
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* ——— ③ 规矩 ——— */}
        <section className="q-card">
          <div className="q-card__head">
            <span className="q-card__t">长亭的话</span>
          </div>
          <ul className="q-rules">
            {RULES.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
      </div>
    </aside>
  );
}
