import { useMemo } from 'react';
import qrcode from 'qrcode-generator';
import type { SettingsInfo } from '../api/types';
import { useT } from '../i18n';

/** The link as a picture for the camera of the phone. Black on white in the dark look too: cameras need it. */
function QrCode({ text, label }: { text: string; label: string }) {
  const { size, path } = useMemo(() => {
    const code = qrcode(0, 'M');
    code.addData(text);
    code.make();
    const size = code.getModuleCount();
    let path = '';
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (code.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`;
    return { size, path };
  }, [text]);
  return (
    <svg className="qr" role="img" aria-label={label} viewBox={`-4 -4 ${size + 8} ${size + 8}`}>
      <rect x="-4" y="-4" width={size + 8} height={size + 8} fill="#fff" />
      <path d={path} fill="#000" shapeRendering="crispEdges" />
    </svg>
  );
}

/** Settings › Phone: the switch, and the two codes the phone can scan. */
export function PhoneAccess({
  phone: { on, relay, link },
  disabled,
  onSave,
}: {
  phone: NonNullable<SettingsInfo['phone']>;
  disabled: boolean;
  onSave: (on: boolean) => void;
}) {
  const t = useT();
  return (
    <section className="sec" aria-label={t('phone.title')}>
      <div className="sec-head">
        <h2 className="sec-title">{t('phone.title')}</h2>
      </div>
      <fieldset className="behavior-set" disabled={disabled}>
        <label>
          <input type="checkbox" checked={on} onChange={(e) => onSave(e.target.checked)} /> {t('phone.on')}
        </label>
        {on && relay === null && link === null && <p className="faint small">{t('phone.wait')}</p>}
        {on && relay !== null && (
          <>
            <QrCode text={relay} label={t('phone.title')} />
            <p className="small">{t('phone.scan')}</p>
            <p className="faint small">{t('phone.secret')}</p>
          </>
        )}
        {on && link !== null && (
          <>
            <p className="faint small">{t('phone.tailscale')}</p>
            <QrCode text={link} label={t('phone.title')} />
            {relay === null && (
              <>
                <p className="small">{t('phone.scanTailscale')}</p>
                <p className="faint small">{t('phone.secret')}</p>
              </>
            )}
          </>
        )}
      </fieldset>
    </section>
  );
}
