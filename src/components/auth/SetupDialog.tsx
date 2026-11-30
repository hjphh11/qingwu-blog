import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { authPost, type SessionAccount } from '../../lib/auth';
import { usernameError, validPassword } from '../../../worker/src/auth/rules';
import './auth.css';

/**
 * 「完善账号」弹窗 —— 给还没设过用户名 / 密码的老账号用。
 *
 * 背景：账号体系 v2 上线前的账号是「邮箱验证码 + 自动生成的 username」，
 * 没有密码、用户名还是 `user_4` 这种占位名。这类账号在长亭里发言只能走共用访客号，
 * 大厅里显示成「长亭访客」。所以在长亭登录成功后直接拦一次：
 * 把用户名定下来、设一个密码 —— 之后就能用自己的 `@username:matrix.qingwu.ink`。
 *
 * 两条接口（都是登录后才能调）：
 *   · `POST /auth/username/confirm {username}` —— 占位名换成真名，**确认后永久不可改**
 *   · `POST /auth/password {new_password}` —— 老账号本来没有旧密码，不用带 `old_password`
 */
export default function SetupDialog({
  open,
  account,
  onDone,
  onLater,
}: {
  open: boolean;
  account: SessionAccount;
  onDone: (account: SessionAccount) => void;
  onLater: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const needUsername = account.usernameProvisional;
  const needPassword = !account.hasPassword;

  const [username, setUsername] = useState(account.username || '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    el.showModal();
    return () => el.close();
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  async function submit() {
    setErr('');
    if (needUsername) {
      const bad = usernameError(username);
      if (bad) return setErr(bad[1]);
    }
    if (needPassword) {
      // 邮箱在前端是打码的，只能校用户名档；服务端还会再按真实邮箱校一遍
      if (!validPassword(password, username, '')) return setErr('密码需 8–72 位，且不能是纯数字、用户名或邮箱前缀。');
      if (password !== confirm) return setErr('两次输入的密码不一样。');
    }

    setBusy(true);
    let latest: SessionAccount | null = null;
    try {
      if (needUsername) {
        const r = await authPost<{ account: SessionAccount }>('username/confirm', { username });
        if (!r.ok) {
          // 管理员凭据只能在后台改；万一规则变了走到这儿，也别让人对着一个死按钮发呆
          if ((r as { reason?: string }).reason === 'admin_account') {
            onLater();
            return;
          }
          return setErr(r.message);
        }
        if (r.account) latest = r.account;
      }
      if (needPassword) {
        const r = await authPost<{ account: SessionAccount }>('password', { new_password: password });
        if (!r.ok) return setErr(r.message);
        if (r.account) latest = r.account;
      }
      if (needPassword) {
        /**
         * 顺手把 Matrix 号开出来（`/auth/matrix/activate` 要明文密码，正好此时手上就有）。
         * 失败不管：开号是锦上添花，下次密码登录 / 个人页「立即开通」还会补。
         */
        await authPost('matrix/activate', { password }).catch(() => null);
      }
      if (latest) onDone(latest);
      else onDone(account);
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <dialog
      ref={ref}
      className="q-auth-modal"
      aria-label="完善你的账号"
      onCancel={(e) => {
        e.preventDefault();
        onLater();
      }}
    >
      <div>
        <button className="q-auth-close" type="button" aria-label="稍后再说" onClick={onLater}>
          ×
        </button>
        <form
          className="q-auth"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <h1>{needUsername ? '给自己起个名字' : '设一个密码'}</h1>
          <p>
            你的账号还是旧版：{needUsername ? '用户名是系统占位的' : ''}
            {needUsername && needPassword ? '、' : ''}
            {needPassword ? '还没有密码' : ''}
            。补完之后，你在长亭说的话就是<b>你自己的身份</b>，不再显示成「长亭访客」。
          </p>

          <fieldset disabled={busy}>
            {needUsername && (
              <>
                <label>
                  用户名
                  <input
                    autoComplete="username"
                    required
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value);
                      e.target.setCustomValidity(usernameError(e.target.value)?.[1] || '');
                    }}
                  />
                </label>
                <small>3–20 位，只能是小写字母、数字和 . _ -。它同时是你的 Matrix 账号名，<b>确认后不能改</b>。</small>
              </>
            )}

            {needPassword && (
              <>
                <label>
                  密码
                  <input
                    type="password"
                    autoComplete="new-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
                <small>8–72 位，不能是纯数字、用户名或邮箱前缀。</small>
                <label>
                  确认密码
                  <input
                    type="password"
                    autoComplete="new-password"
                    required
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                  />
                </label>
              </>
            )}

            {err && <p role="alert" className="q-auth-err">{err}</p>}

            <button className="q-auth-primary" disabled={busy}>
              {busy ? '保存中…' : '保存并继续'}
            </button>
            <button type="button" className="q-auth-later" onClick={onLater} disabled={busy}>
              稍后再说
            </button>
          </fieldset>
        </form>
      </div>
    </dialog>,
    document.body,
  );
}
