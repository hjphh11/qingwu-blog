import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { EMOJI_MAP } from '../../lib/emojis';

/**
 * 长亭输入区（contenteditable）—— 2027-01-02 从 textarea 换成富文本输入。
 *
 * 为什么换：textarea 里表情只能显示 `:emis_slack` 这样的代码，不是图。
 * 这里用 contenteditable 把已收录的 `:key` / `:[key]` 直接画成 `<img class="q-emoji">`，
 * 按钮选表情插进去的就是图本身；提交给上层的 value 仍然是纯文本 token（`:key`），
 * 所以发送/编辑/搜索/草稿本机保存这些逻辑全不用改。
 *
 * 约定：
 *   · value 是「序列化后的纯文本」（含 token）；DOM 由本组件自己管，React 不渲染子节点
 *   · DOM → 文本用 serializeChildren；文本 → DOM 用 buildNodes
 *   · 外部 value 变化且与当前 DOM 不一致时才重建（并尽量把光标放末尾）
 *   · Enter / Shift+Enter / 粘贴 / 字数上限都在这里收口；mention 导航由上层 onKeyDown 决定
 */
export interface ChatComposerHandle {
  focus: () => void;
  focusEnd: () => void;
  /** 在光标处插入一段文本（含 `:key` 时会自动变成表情图） */
  insertText: (text: string) => void;
  /** 按「序列化下标」替换一段（@ 选人时把半个 `@xxx` 换成 `@名字 `） */
  replaceRange: (from: number, to: number, text: string) => void;
  /** 当前光标在序列化文本里的下标 */
  caretIndex: () => number;
}

/** 和 richText 的规则对齐：`:[key]` 或 `:key`，key 必须在 EMOJI_MAP 里 */
const TOKEN_RE = /:\[([a-z0-9_]{1,32})\]|:([a-z0-9_]{2,32})(?![a-z0-9_\]])(?!\/)/gi;

function emojiNode(key: string): HTMLImageElement | null {
  const hit = EMOJI_MAP[key];
  if (!hit) return null;
  const img = document.createElement('img');
  img.className = 'q-emoji q-chat__inputemoji';
  img.src = hit.src;
  img.alt = `:${key}:`;
  img.draggable = false;
  img.decoding = 'async';
  img.dataset.token = key;
  return img;
}

/** 纯文本 → DOM 节点（未知 token 原样保留成文字；换行留在文本节点里，靠 pre-wrap 显示） */
function buildNodes(text: string): Node[] {
  const out: Node[] = [];
  let last = 0;
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(text))) {
    const key = (m[1] || m[2] || '').toLowerCase();
    const hit = EMOJI_MAP[key];
    if (!hit) continue;
    if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)));
    const img = emojiNode(key);
    if (img) out.push(img);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(document.createTextNode(text.slice(last)));
  return out;
}

function serializeNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as HTMLElement;
  if (el.tagName === 'IMG') {
    const tok = el.dataset.token;
    return tok ? `:${tok}` : '';
  }
  if (el.tagName === 'BR') return '\n';
  let out = '';
  for (const ch of Array.from(el.childNodes)) {
    if (ch.nodeType === Node.ELEMENT_NODE && (ch as HTMLElement).tagName === 'DIV') {
      // 保底：个别输入法/浏览器可能塞 <div> 换行
      if (out && !out.endsWith('\n')) out += '\n';
      out += serializeNode(ch);
    } else {
      out += serializeNode(ch);
    }
  }
  return out;
}

function serializeChildren(node: Node): string {
  let out = '';
  for (const ch of Array.from(node.childNodes)) out += serializeNode(ch);
  return out;
}

/** token 在序列化文本里占的长度（归一成 `:key`） */
function tokenLen(img: HTMLElement): number {
  const tok = img.dataset.token || '';
  return tok ? tok.length + 1 : 0;
}

/** 光标在序列化文本里的下标（选区不在编辑器里时返回 null） */
function serializeBeforeCaret(el: HTMLElement): number | null {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer)) return null;
  let acc = 0;
  let done = false;
  const walk = (node: Node): void => {
    if (done) return;
    if (node.nodeType === Node.TEXT_NODE) {
      if (node === range.startContainer) {
        acc += range.startOffset;
        done = true;
      } else {
        acc += (node.nodeValue || '').length;
        // 若光标落在父元素边界上，由父层循环判断
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const he = node as HTMLElement;
    if (he.tagName === 'IMG') {
      acc += tokenLen(he);
      return;
    }
    if (he.tagName === 'BR') {
      acc += 1;
      return;
    }
    if (node === range.startContainer) {
      for (let i = 0; i < range.startOffset && i < node.childNodes.length; i += 1) {
        walk(node.childNodes[i]!);
      }
      done = true;
      return;
    }
    for (let i = 0; i < node.childNodes.length; i += 1) {
      walk(node.childNodes[i]!);
      if (done) return;
    }
  };
  walk(el);
  return acc;
}

/** 把光标放到「序列化下标 target」处 */
function setCaret(el: HTMLElement, target: number): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  let acc = 0;
  let placed = false;
  const placeAt = (node: Node, offset: number) => {
    range.setStart(node, offset);
    range.collapse(true);
    placed = true;
  };
  const walk = (node: Node): void => {
    if (placed) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const len = (node.nodeValue || '').length;
      if (acc + len >= target) {
        placeAt(node, Math.max(0, target - acc));
        return;
      }
      acc += len;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const he = node as HTMLElement;
    if (he.tagName === 'IMG') {
      const len = tokenLen(he);
      // 目标落在图片后面时不能就地停住（之前漏了这层判断：编辑多段文本时光标总停在表情后面）
      if (target <= acc + len) {
        const parent = node.parentNode!;
        const idx = Array.prototype.indexOf.call(parent.childNodes, node);
        if (target > acc + len / 2) placeAt(parent, idx + 1);
        else placeAt(parent, idx);
        return;
      }
      acc += len;
      return;
    }
    if (he.tagName === 'BR') {
      if (target <= acc + 1) {
        const parent = node.parentNode!;
        const idx = Array.prototype.indexOf.call(parent.childNodes, node);
        placeAt(parent, target > acc ? idx + 1 : idx);
        return;
      }
      acc += 1;
      return;
    }
    for (let i = 0; i < node.childNodes.length; i += 1) {
      walk(node.childNodes[i]!);
      if (placed) return;
    }
  };
  walk(el);
  if (!placed) {
    range.selectNodeContents(el);
    range.collapse(false);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

const ChatComposer = forwardRef<
  ChatComposerHandle,
  {
    value: string;
    onChange: (value: string, caret: number) => void;
    onKeyDown?: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
    /** 粘贴到文件（截图等）时调用；返回 true 表示已处理（阻止默认文本粘贴） */
    onPasteFiles?: (files: File[]) => boolean;
    placeholder?: string;
    readOnly?: boolean;
    maxLength?: number;
    label?: string;
    title?: string;
  }
>(function ChatComposer(
  { value, onChange, onKeyDown, onPasteFiles, placeholder, readOnly, maxLength = 500, label, title },
  ref,
) {
  const elRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);

  const rebuild = useCallback((text: string) => {
    const el = elRef.current;
    if (!el) return;
    el.replaceChildren(...buildNodes(text));
    el.dataset.empty = text ? '' : '1';
  }, []);

  const emit = useCallback(() => {
    const el = elRef.current;
    if (!el) return;
    let v = serializeChildren(el);
    // 空编辑器的残留 <br> 不算换行
    if (v === '\n' && el.childNodes.length === 1 && (el.firstChild as HTMLElement)?.tagName === 'BR') v = '';
    if (v.length > maxLength) {
      v = v.slice(0, maxLength);
      rebuild(v);
      setCaret(el, v.length);
    }
    el.dataset.empty = v ? '' : '1';
    const caret = serializeBeforeCaret(el) ?? v.length;
    onChange(v, Math.min(caret, v.length));
  }, [maxLength, onChange, rebuild]);

  /** 在光标处插入文本（表情 token 会以图片形式插入） */
  const doInsertText = useCallback(
    (text: string) => {
      const el = elRef.current;
      if (!el) return;
      el.focus();
      const sel = window.getSelection();
      let range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
      if (!range || !el.contains(range.startContainer)) {
        range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
      }
      range.deleteContents();
      const nodes = buildNodes(text);
      if (!nodes.length) return;
      const frag = document.createDocumentFragment();
      for (const n of nodes) frag.appendChild(n);
      const lastNode = frag.lastChild!;
      range.insertNode(frag);
      const after = document.createRange();
      after.setStartAfter(lastNode);
      after.collapse(true);
      sel?.removeAllRanges();
      sel?.addRange(after);
      el.dataset.empty = '';
      emit();
    },
    [emit],
  );

  const doReplaceRange = useCallback(
    (from: number, to: number, text: string) => {
      const el = elRef.current;
      if (!el) return;
      const cur = serializeChildren(el);
      const next = (cur.slice(0, Math.max(0, from)) + text + cur.slice(Math.max(from, to))).slice(0, maxLength);
      rebuild(next);
      el.focus();
      const caret = Math.min(from + text.length, next.length);
      setCaret(el, caret);
      el.dataset.empty = next ? '' : '1';
      onChange(next, caret);
    },
    [maxLength, onChange, rebuild],
  );

  // 初次挂载 & 外部 value 变化时同步 DOM
  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    const cur = serializeChildren(el);
    if (cur === value) {
      el.dataset.empty = value ? '' : '1';
      return;
    }
    const hadFocus = document.activeElement === el;
    rebuild(value);
    if (hadFocus) setCaret(el, value.length);
  }, [value, rebuild]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => elRef.current?.focus(),
      focusEnd: () => {
        const el = elRef.current;
        if (!el) return;
        el.focus();
        setCaret(el, serializeChildren(el).length);
      },
      insertText: doInsertText,
      replaceRange: doReplaceRange,
      caretIndex: () => {
        const el = elRef.current;
        if (!el) return 0;
        return serializeBeforeCaret(el) ?? serializeChildren(el).length;
      },
    }),
    [doInsertText, doReplaceRange],
  );

  return (
    <div
      ref={elRef}
      className="q-chat__input"
      contentEditable={!readOnly}
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label={label}
      title={title}
      data-placeholder={placeholder}
      data-empty="1"
      spellCheck={false}
      onInput={emit}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
        emit();
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.defaultPrevented) return;
        if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.shiftKey) {
          e.preventDefault();
          /**
           * 换行必须让浏览器自己插（execCommand）：自己 insertNode('
') + 重新设光标，
           * Chrome 会把后续打字排到错的位置（实测 Shift+Enter 后新行跑到末尾）。
           * insertLineBreak 会插一个带 
 的文本节点并把光标放到下一行，行为稳定。
           */
          if (!document.execCommand('insertLineBreak')) doInsertText('\n');
          emit();
        }
      }}
      onPaste={(e: ReactClipboardEvent<HTMLDivElement>) => {
        const dt = e.clipboardData;
        if (!dt) return;
        const files = Array.from(dt.items || [])
          .filter((it) => it.kind === 'file')
          .map((it) => it.getAsFile())
          .filter((f): f is File => Boolean(f));
        if (files.length && onPasteFiles && onPasteFiles(files)) {
          e.preventDefault();
          return;
        }
        const text = dt.getData('text/plain');
        if (!text) return;
        e.preventDefault();
        // 富文本粘贴只取纯文本，别把别的站的 HTML 带进来；
        // 用 execCommand 让浏览器管光标（多行文本自己插节点会碰到光标位置问题）
        const clean = text.replace(/\r\n?/g, '\n');
        try {
          elRef.current?.focus();
          if (!document.execCommand('insertText', false, clean)) doInsertText(clean);
        } catch {
          doInsertText(clean);
        }
        emit();
      }}
    />
  );
});

export default ChatComposer;
