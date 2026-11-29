import { useEffect, useState } from 'react';

import type { Locale } from '../i18n/locales';

type Flow = 'browser' | 'device';
interface ConsentInput { flow: Flow; id: string }
interface Consent { account: { id: string; email: string }; deviceName: string; scopes: string[] }

export interface PairingAuthorizationClient {
  pairingConsent(input: ConsentInput): Promise<Consent>;
  pairingDecision(input: ConsentInput & { account_id: string; allow: boolean }): Promise<{ redirect_uri: string | null }>;
}

export function PairingAuthorization({ client, locale, onLogout }: {
  client: PairingAuthorizationClient; locale: Locale; onLogout: () => void;
}) {
  const [browserId] = useState(() => window.location.hash.slice(1));
  const [code, setCode] = useState('');
  const [selection, setSelection] = useState<ConsentInput | null>(() => browserId === '' ? null : { flow: 'browser', id: browserId });
  const [consent, setConsent] = useState<Consent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [done, setDone] = useState<'allowed' | 'denied' | null>(null);
  const zh = locale === 'zh';

  useEffect(() => {
    if (selection === null) return;
    let current = true;
    setBusy(true);
    setError(false);
    setConsent(null);
    void client.pairingConsent(selection).then((next) => {
      if (current) setConsent(next);
    }, () => {
      if (current) setError(true);
    }).finally(() => {
      if (current) setBusy(false);
    });
    return () => { current = false; };
  }, [client, selection]);

  const decide = async (allow: boolean): Promise<void> => {
    if (selection === null || consent === null || busy) return;
    setBusy(true);
    setError(false);
    try {
      const { redirect_uri } = await client.pairingDecision({ ...selection, account_id: consent.account.id, allow });
      if (redirect_uri !== null) window.location.replace(redirect_uri);
      else setDone(allow ? 'allowed' : 'denied');
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="login-view">
      <div className="login-card">
        <h1>{zh ? '授权设备配对' : 'Authorize device pairing'}</h1>
        {error && <p role="alert">{zh ? '无法确认授权。请求可能已过期，或者当前账号已更改。' : 'Could not confirm authorization. The request may have expired or the account may have changed.'}</p>}
        {done !== null ? (
          <p role="status">{done === 'allowed'
            ? (zh ? '授权已确认；请返回设备继续配对。' : 'Authorization confirmed. Return to the device to continue pairing.')
            : (zh ? '已拒绝授权；你可以关闭此页面。' : 'Authorization denied. You may close this page.')}</p>
        ) : consent !== null ? (
          <>
            <p>{zh ? '登录账号：' : 'Signed in as: '}<b>{consent.account.email}</b></p>
            <p>{zh ? '申请设备：' : 'Requesting device: '}<b>{consent.deviceName}</b></p>
            <ul>
              {consent.scopes.includes('networks:read') && <li>{zh ? '查看你拥有的网络' : 'View the networks you own'}</li>}
              {consent.scopes.includes('networks:write') && <li>{zh ? '新建或重命名你拥有的网络' : 'Create or rename your networks'}</li>}
              {consent.scopes.includes('devices:join') && <li>{zh ? '为此设备申请加入你选择的网络' : 'Request access for this device to a network you select'}</li>}
            </ul>
            <p>{zh ? '仅当你刚刚在这台设备发起配对时才确认。' : 'Continue only if you just started pairing on this device.'}</p>
            <button className="btn" type="button" disabled={busy} onClick={() => void decide(false)}>{zh ? '拒绝' : 'Deny'}</button>{' '}
            <button className="btn primary" type="button" disabled={busy} onClick={() => void decide(true)}>{zh ? '确认授权' : 'Authorize'}</button>
          </>
        ) : browserId === '' ? (
          <form onSubmit={(event) => {
            event.preventDefault();
            setSelection({ flow: 'device', id: code.trim() });
          }}>
            <label htmlFor="pairing-device-code">{zh ? '输入终端显示的代码' : 'Enter the code shown in the terminal'}</label>
            <input id="pairing-device-code" value={code} maxLength={9} autoComplete="off" required onChange={(event) => setCode(event.target.value)} />
            <button className="btn primary" type="submit" disabled={busy}>{zh ? '继续' : 'Continue'}</button>
          </form>
        ) : busy ? <p role="status">{zh ? '正在加载授权请求…' : 'Loading authorization request…'}</p> : null}
        {done === null && <div><button className="btn ghost" type="button" disabled={busy} onClick={onLogout}>{zh ? '切换账号' : 'Switch account'}</button></div>}
      </div>
    </main>
  );
}
