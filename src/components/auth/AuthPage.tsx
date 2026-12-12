import { useEffect, useState } from 'react';
import AuthDialog from './AuthDialog';
import { authFlagText, consumeAuthFlag, DEFAULT_CONFIG, fetchMe } from '../../lib/auth';

export default function AuthPage({ mode }: { mode: 'login' | 'register' }) {
  const [config, setConfig] = useState(DEFAULT_CONFIG);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const feedback = authFlagText(consumeAuthFlag());
    if (feedback?.kind === 'warn') setNotice(feedback.text);
    void fetchMe().then((r) => {
      setConfig(r.config);
      if (r.account) location.replace('/account/');
    });
  }, []);
  return (
    <div className="q-auth-page">
      <AuthDialog
        open
        page
        mode={mode}
        config={config}
        returnPage={mode}
        notice={notice}
        onClose={() => location.assign('/')}
        onDone={(_, created) => location.assign(created ? '/account/?registered=1' : '/account/')}
      />
    </div>
  );
}
