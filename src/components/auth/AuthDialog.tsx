import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { authPost, githubLoginUrl, type AuthConfig, type AuthReturnPage, type SessionAccount } from '../../lib/auth';
import { usernameError, validNickname, validPassword } from '../../../worker/src/auth/rules';
import ChatGuestForm from '../chat/ChatGuestForm';
import CodeInput from './CodeInput';
import './auth.css';

type Mode = 'login' | 'register';
type Props = {
  open: boolean;
  mode?: Mode;
  config: AuthConfig;
  onClose: () => void;
  onDone: (account: SessionAccount, created?: boolean) => void;
  page?: boolean;
  returnPage?: AuthReturnPage;
  notice?: string;
  chat?: { initialMode: 'guest' | 'login'; onGuestDone: () => void };
};

export default function AuthDialog(props: Props) {
  if (!props.open || typeof document === 'undefined') return null;
  return props.page ? <AuthForm {...props} /> : createPortal(<Modal {...props} />, document.body);
}

function Modal(props: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [loginMode, setLoginMode] = useState(props.chat?.initialMode);
  const [busy, setBusy] = useState(false);
  const group = useId();
  useEffect(() => {
    const el = ref.current;
    const trigger = document.activeElement;
    el?.showModal();
    return () => {
      el?.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="q-auth-modal"
      aria-label={props.chat ? '长亭登录' : '登录与注册'}
      onCancel={(e) => {
        e.preventDefault();
        props.onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) props.onClose();
      }}
    >
      <div>
        {props.chat && (
          <fieldset className="q-auth-switch" disabled={busy}>
            <legend className="sr-only">登录方式</legend>
            {(['guest', 'login'] as const).map((mode) => (
              <label key={mode}>
                <input
                  className="sr-only"
                  type="radio"
                  name={group}
                  checked={loginMode === mode}
                  onChange={() => setLoginMode(mode)}
                />
                <span>{mode === 'guest' ? '访客加入' : '账号登录'}</span>
              </label>
            ))}
          </fieldset>
        )}
        <button className="q-auth-close" type="button" aria-label="关闭" onClick={props.onClose}>
          ×
        </button>
        {props.chat ? (
          <>
            <div hidden={loginMode !== 'guest'}>
              <ChatGuestForm onDone={props.chat.onGuestDone} onBusyChange={setBusy} />
            </div>
            <div hidden={loginMode !== 'login'}>
              <AuthForm {...props} onBusyChange={setBusy} />
            </div>
          </>
        ) : <AuthForm {...props} />}
      </div>
    </dialog>
  );
}

function AuthForm({
  mode: initial = 'login', config, onDone, chat, page, returnPage, notice, onBusyChange,
}: Props & { onBusyChange?: (busy: boolean) => void }) {
  const [mode, setMode] = useState<Mode>(initial);
  const [method, setMethod] = useState<'password' | 'code'>('password');
  const [sent, setSent] = useState(false);
  const [identifier, setIdentifier] = useState('');
  const [username, setUsername] = useState('');
  const [nickname, setNickname] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [ticket, setTicket] = useState('');
  const [code, setCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [cool, setCool] = useState(0);
  const hp = useRef<HTMLInputElement>(null);
  const registering = mode === 'register';
  const needsCode = registering || method === 'code';
  const verifying = sent && !ticket;

  function chooseMethod(next: 'password' | 'code', recover = false) {
    reset();
    if (next === 'code' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier.trim())) {
      setIdentifier('');
    }
    setMethod(next);
    setRecovering(recover);
    requestAnimationFrame(() => (usernameRef.current ?? fieldRef.current)?.focus());
  }
  useEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);
  useEffect(() => {
    if (cool) {
      const t = setTimeout(() => setCool(cool - 1), 1000);
      return () => clearTimeout(t);
    }
  }, [cool]);

  function reset() {
    setSent(false);
    setTicket('');
    setError('');
    setPassword('');
    setConfirm('');
    setCode('');
    setShowPassword(false);
    setCool(0);
  }
  async function send() {
    if (registering) {
      const message = usernameError(username)?.[1];
      if (message || !validNickname(nickname)) {
        setError(message || '昵称需为 1–20 个字，最多 3 个 emoji，首尾不能有空格');
        return;
      }
    }
    setBusy(true);
    setError('');
    const r = await authPost<{ devCode?: string; cooldown?: number }>(registering ? 'register/start' : 'email/start', {
      email: identifier,
      username,
      nickname,
      hp: hp.current?.value,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.message);
      setCool(r.retryAfter || 0);
      return;
    }
    setCode(r.devCode || '');
    setSent(true);
    setCool(r.cooldown ?? 60);
    requestAnimationFrame(() => codeRef.current?.focus());
  }
  async function verify(code: string) {
    if (busy || ticket) return;
    setBusy(true);
    setError('');
    if (registering) {
      const r = await authPost<{ ticket: string }>('register/verify', { email: identifier, code });
      if (r.ok) {
        setTicket(r.ticket);
        requestAnimationFrame(() => passwordRef.current?.focus());
      } else {
        setError(r.message);
        requestAnimationFrame(() => codeRef.current?.select());
      }
    } else {
      const r = await authPost<{ account: SessionAccount }>('email/verify', { email: identifier, code });
      if (r.ok) {
        if (recovering) {
          const from = chat ? '&from=chat' : '';
          location.assign('/account/?reset=1' + from + '#account-security');
        } else onDone(r.account);
      } else {
        setError(r.message);
        requestAnimationFrame(() => codeRef.current?.select());
      }
    }
    setBusy(false);
  }
  async function submit() {
    if (busy) return;
    if (needsCode && !sent) return send();
    if (verifying) return verify(code);
    if (
      registering &&
      (!validPassword(password.trim(), username, identifier.toLowerCase()) || password !== confirm)
    ) {
      setError(
        password !== confirm
          ? '两次输入的密码不一致'
          : '密码需为 8–72 位，不能为纯数字、用户名或邮箱前缀',
      );
      return;
    }
    setBusy(true);
    setError('');
    const r = await authPost<{ account: SessionAccount }>(registering ? 'register/complete' : 'login', {
      identifier,
      password,
      ticket,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.message);
      return;
    }
    onDone(r.account, registering);
    if (registering && !chat && !page) location.assign('/account/?registered=1');
  }
  return (
    <form
      className="q-auth"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {(registering || recovering || !chat) && <h1>{registering ? '注册账号' : recovering ? '找回密码' : '登录'}</h1>}
      <p>
        {registering
          ? sent
            ? '第 2 步 · 验证邮箱并设置密码'
            : '第 1 步 · 填写账号资料'
          : recovering
            ? '先用邮箱验证码登录。登录后可前往账号与安全重设密码。'
            : '一个账号通用长亭、留言板和文章评论。'}
      </p>
      {notice && <p className="q-auth-err" role="alert">{notice}</p>}
      <fieldset disabled={busy}>
        {!registering && !recovering && !sent && (
          <div className="q-auth-methods" role="group" aria-label="账号登录方式">
            <button type="button" aria-pressed={method === 'password'} onClick={() => method !== 'password' && chooseMethod('password')}>
              密码登录
            </button>
            <button type="button" aria-pressed={method === 'code'} onClick={() => method !== 'code' && chooseMethod('code')}>
              邮箱验证码
            </button>
          </div>
        )}
        {registering && !sent && (
          <>
            <label>
              用户名
              <input
                ref={usernameRef}
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  e.target.setCustomValidity(usernameError(e.target.value)?.[1] || '');
                }}
              />
            </label>
            <small>注册后不能改，它也是你将来的 Matrix 账号名。中文名请填在昵称。</small>
            <label>
              昵称
              <input
                required
                value={nickname}
                onChange={(e) => {
                  setNickname(e.target.value);
                  e.target.setCustomValidity(
                    validNickname(e.target.value)
                      ? ''
                      : '昵称需为 1–20 个字，最多 3 个 emoji，首尾不能有空格',
                  );
                }}
              />
            </label>
            {nickname && (
              <small>
                别人会看到：<b>{nickname}</b>
              </small>
            )}
            <input ref={hp} hidden tabIndex={-1} autoComplete="off" aria-hidden="true" />
          </>
        )}
        {!sent && (
          <label>
            {registering || method === 'code' ? '邮箱' : '邮箱或用户名'}
            <input
              ref={fieldRef}
              required
              type={needsCode ? 'email' : 'text'}
              autoComplete={needsCode ? 'email' : 'username'}
              autoCapitalize="none"
              spellCheck={false}
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
            />
          </label>
        )}
        {sent && <p role="status" className="q-auth-address">{ticket ? '邮箱已验证' : '验证码已发至 ' + identifier + '，5 分钟内有效。'}</p>}
        {verifying && <CodeInput inputRef={codeRef} value={code} onChange={setCode} />}
        {((!registering && method === 'password') || ticket) && (
          <>
            <label>
              {registering ? '设置密码' : '密码'}
              <input
                ref={passwordRef}
                required
                type={showPassword ? 'text' : 'password'}
                autoComplete={registering ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <div className="q-auth-password-actions">
              <button type="button" onClick={() => setShowPassword((show) => !show)}>
                {showPassword ? '隐藏密码' : '显示密码'}
              </button>
              {!registering && <button type="button" onClick={() => chooseMethod('code', true)}>忘记密码</button>}
            </div>
          </>
        )}
        {ticket && (
          <>
            <small>8–72 位，不能为纯数字、用户名或邮箱前缀。</small>
            <label>
              确认密码
              <input
                required
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
              />
            </label>
          </>
        )}
        <button
          className="q-auth-primary"
          disabled={(!sent && cool > 0 && needsCode) || (verifying && code.length !== 6)}
        >
          {busy
            ? '处理中…'
            : ticket
              ? '完成注册'
              : verifying
                ? registering ? '验证邮箱' : '验证并登录'
                : needsCode
                  ? cool ? `${cool} 秒后可重新发送` : '发送验证码'
                  : '登录'}
        </button>
        {sent && !ticket && (
          <button type="button" disabled={cool > 0} onClick={send}>
            {cool ? cool + ' 秒后可重发' : '重新发送'}
          </button>
        )}
        {sent && (
          <button type="button" onClick={() => {
            reset();
            requestAnimationFrame(() => (usernameRef.current ?? fieldRef.current)?.focus());
          }}>
            {registering ? '返回修改资料' : '修改邮箱'}
          </button>
        )}
        {error && (
          <p className="text-crimson" role="alert">
            {error}
          </p>
        )}
        <footer>
          {recovering ? (
            <button type="button" onClick={() => chooseMethod('password')}>返回登录</button>
          ) : (
            <>
              {config.github && (!registering || (page && !sent)) && (
                <a href={githubLoginUrl(returnPage)}>GitHub 登录</a>
              )}
              {page ? (
                <a href={registering ? '/login/' : '/register/'}>
                  {registering ? '已有账号？去登录' : '还没有账号？去注册'}
                </a>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    chooseMethod('password');
                    setMode(registering ? 'login' : 'register');
                  }}
                >
                  {registering ? '已有账号？去登录' : '还没有账号？去注册'}
                </button>
              )}
            </>
          )}
        </footer>
      </fieldset>
    </form>
  );
}
