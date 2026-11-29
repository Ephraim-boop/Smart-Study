import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowRightIcon, EyeIcon, EyeOffIcon, LogoIcon } from '../components/icons';
import { AuthError, type AuthError as AuthErrorType } from './authService';
import { useAuth } from './AuthProvider';
import { AuthSetupNotice } from './AuthSetupNotice';
import { useI18n } from '../i18n/LanguageProvider';
import { LanguageSwitcher } from '../i18n/LanguageSwitcher';

type Mode = 'signup' | 'login' | 'forgot' | 'sent';
const OTP_LENGTH = 6;
const RESEND_COOLDOWN_SECONDS = 60;
const MAX_VERIFICATION_ATTEMPTS = 5;

/**
 * Messages are stored as a translation spec (a code or a key), NOT a
 * pre-translated string, so an already-displayed message re-renders in the
 * current language when the student switches language mid-screen.
 * `byCode` resolves `auth.errors.<code>` with a safe fallback.
 */
interface MsgSpec {
  key: string;
  byCode?: boolean;
}
interface NoticeSpec {
  key: string;
  email?: string;
}

const inputCls =
  'mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500';

/** Password input with a show/hide toggle so students can verify what they typed. */
function PasswordField({
  label,
  value,
  onChange,
  autoComplete,
  placeholder,
  className = '',
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: string;
  placeholder?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  return (
    <label className={`block text-sm font-medium text-brand-navy ${className}`}>
      {label}
      <span className="relative mt-1.5 block">
        <input
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={autoComplete}
          placeholder={placeholder}
          required
          className="w-full rounded-lg border border-slate-300 px-3 py-2 pr-10 text-sm focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500"
        />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? t('auth.hidePassword') : t('auth.showPassword')}
          aria-pressed={visible}
          className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
        >
          {visible ? <EyeOffIcon width={18} height={18} /> : <EyeIcon width={18} height={18} />}
        </button>
      </span>
    </label>
  );
}

function isAuthError(e: unknown): e is AuthErrorType {
  return e instanceof AuthError;
}

export function AuthPage() {
  const { t } = useI18n();
  const {
    configured,
    passwordRecovery,
    pendingVerificationEmail,
    signUp,
    signIn,
    verifyEmailCode,
    resendVerification,
    requestPasswordReset,
    updatePassword,
    cancelPasswordReset,
    clearPendingVerification,
  } = useAuth();

  const [mode, setMode] = useState<Mode>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<MsgSpec | null>(null);
  const [notice, setNotice] = useState<NoticeSpec | null>(null);
  const [busy, setBusy] = useState(false);
  const [codeDigits, setCodeDigits] = useState<string[]>(() => Array(OTP_LENGTH).fill(''));
  const [resendCooldown, setResendCooldown] = useState(0);
  const [failedVerificationAttempts, setFailedVerificationAttempts] = useState(0);
  const [localVerifyEmail, setLocalVerifyEmail] = useState<string | null>(null);
  const otpInputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const verifyEmail = pendingVerificationEmail ?? localVerifyEmail;

  useEffect(() => {
    if (!verifyEmail) {
      setResendCooldown(0);
      return;
    }
    setCodeDigits(Array(OTP_LENGTH).fill(''));
    setFailedVerificationAttempts(0);
    setResendCooldown(RESEND_COOLDOWN_SECONDS);
    otpInputRefs.current[0]?.focus();
  }, [verifyEmail]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setTimeout(() => setResendCooldown((seconds) => seconds - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [resendCooldown]);

  // Map a thrown error to a translation spec by its typed code; never leak raw
  // upstream text. Translation happens at render time so it follows the UI language.
  function errorSpec(err: unknown): MsgSpec {
    if (isAuthError(err)) return { key: err.code, byCode: true };
    return { key: 'auth.somethingWentWrong' };
  }

  function renderMsg(spec: MsgSpec | null): string {
    if (!spec) return '';
    if (spec.byCode) {
      const key = `auth.errors.${spec.key}`;
      const translated = t(key);
      return translated !== key ? translated : t('auth.somethingWentWrong');
    }
    return t(spec.key);
  }

  function renderNotice(): string {
    if (!notice) return '';
    const base = t(notice.key);
    return notice.email ? `${base} ${notice.email}.` : base;
  }

  function resetMessages() {
    setError(null);
    setNotice(null);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    resetMessages();
    setBusy(true);
    try {
      if (passwordRecovery) {
        if (password !== confirmPassword) {
          setError({ key: 'auth.passwordsDoNotMatch' });
          return;
        }
        await updatePassword(password);
        return; // provider clears recovery + signs the user in on success
      }
      if (mode === 'signup') {
        await signUp(email, password, fullName);
        setEmail('');
        setPassword('');
      } else if (mode === 'login') {
        await signIn(email, password);
      } else if (mode === 'forgot') {
        await requestPasswordReset(email);
        setNotice({ key: 'auth.errors.resetSent' });
        setMode('sent');
      }
      // On successful login/signup the app re-renders past the auth gate.
    } catch (err) {
      if (mode === 'login' && isAuthError(err) && err.code === 'email_not_confirmed') {
        setLocalVerifyEmail(email.trim().toLowerCase());
        setPassword('');
        setCodeDigits(Array(OTP_LENGTH).fill(''));
        setError(null);
        return;
      }
      setError(errorSpec(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleResend() {
    if (!verifyEmail || resendCooldown > 0) return;
    resetMessages();
    setBusy(true);
    try {
      await resendVerification(verifyEmail);
      setResendCooldown(RESEND_COOLDOWN_SECONDS);
      setFailedVerificationAttempts(0);
      setCodeDigits(Array(OTP_LENGTH).fill(''));
      setNotice({ key: 'auth.errors.codeResent', email: verifyEmail });
    } catch (err) {
      setError(isAuthError(err) ? errorSpec(err) : { key: 'auth.couldNotResend' });
    } finally {
      setBusy(false);
    }
  }

  function fillCode(rawCode: string) {
    const digits = rawCode.replace(/\D/g, '').slice(0, OTP_LENGTH);
    const next = Array(OTP_LENGTH).fill('');
    for (let index = 0; index < digits.length; index += 1) next[index] = digits[index];
    setCodeDigits(next);
    otpInputRefs.current[Math.min(digits.length, OTP_LENGTH - 1)]?.focus();
  }

  function handleCodeChange(index: number, value: string) {
    const digits = value.replace(/\D/g, '');
    if (digits.length > 1) {
      fillCode(digits);
      return;
    }
    const digit = digits.slice(-1);
    setCodeDigits((current) => current.map((item, position) => (position === index ? digit : item)));
    if (digit && index < OTP_LENGTH - 1) otpInputRefs.current[index + 1]?.focus();
  }

  function handleCodeKeyDown(index: number, key: string, currentValue: string) {
    if (key === 'Backspace' && !currentValue && index > 0) {
      otpInputRefs.current[index - 1]?.focus();
    } else if (key === 'ArrowLeft' && index > 0) {
      otpInputRefs.current[index - 1]?.focus();
    } else if (key === 'ArrowRight' && index < OTP_LENGTH - 1) {
      otpInputRefs.current[index + 1]?.focus();
    }
  }

  async function handleVerifyCode(e: FormEvent) {
    e.preventDefault();
    resetMessages();
    if (!verifyEmail || failedVerificationAttempts >= MAX_VERIFICATION_ATTEMPTS) return;
    setBusy(true);
    try {
      await verifyEmailCode(verifyEmail, codeDigits.join(''));
      setLocalVerifyEmail(null);
      setCodeDigits(Array(OTP_LENGTH).fill(''));
    } catch (err) {
      setError(errorSpec(err));
      if (isAuthError(err) && err.code === 'invalid_code') {
        setFailedVerificationAttempts((attempts) => attempts + 1);
        setCodeDigits(Array(OTP_LENGTH).fill(''));
        otpInputRefs.current[0]?.focus();
      }
    } finally {
      setBusy(false);
    }
  }

  function returnToEmailEntry() {
    if (verifyEmail) setEmail(verifyEmail);
    setPassword('');
    setCodeDigits(Array(OTP_LENGTH).fill(''));
    setLocalVerifyEmail(null);
    clearPendingVerification();
    setMode('login');
    resetMessages();
  }

  function switchMode(next: Mode) {
    setMode(next);
    resetMessages();
    setPassword('');
    setConfirmPassword('');
  }

  // ---- enter the code sent to the user's email ----
  if (configured && verifyEmail) {
    return (
      <Shell>
        <div className="text-center">
          <h1 className="font-serif text-3xl font-bold text-brand-navy">{t('auth.titleVerifyCode')}</h1>
          <p className="mt-2 text-slate-500">{t('auth.codeSentBody')}</p>
          <p className="mt-2 text-sm text-brand-navy">
            {t('auth.codeSentTo')} <span className="font-semibold">{verifyEmail}</span>
          </p>
        </div>

        {notice && <Banner tone="success">{renderNotice()}</Banner>}
        {error && <Banner tone="error">{renderMsg(error)}</Banner>}

        <form onSubmit={(event) => void handleVerifyCode(event)} className="mt-6 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <fieldset>
            <legend className="mb-3 block text-sm font-medium text-brand-navy">{t('auth.verificationCode')}</legend>
            <div className="flex justify-center gap-2 sm:gap-3" dir="ltr">
              {codeDigits.map((digit, index) => (
                <input
                  key={index}
                  ref={(element) => {
                    otpInputRefs.current[index] = element;
                  }}
                  type="text"
                  value={digit}
                  onChange={(event) => handleCodeChange(index, event.currentTarget.value)}
                  onPaste={(event) => {
                    const pasted = event.clipboardData.getData('text').replace(/\D/g, '').slice(0, OTP_LENGTH);
                    if (!pasted) return;
                    event.preventDefault();
                    fillCode(pasted);
                  }}
                  onKeyDown={(event) => handleCodeKeyDown(index, event.key, digit)}
                  onFocus={(event) => event.currentTarget.select()}
                  inputMode="numeric"
                  autoComplete={index === 0 ? 'one-time-code' : 'off'}
                  pattern="[0-9]*"
                  maxLength={1}
                  required
                  aria-label={`${t('auth.codeDigit')} ${index + 1}`}
                  className="h-12 w-10 rounded-lg border border-slate-300 text-center text-xl font-semibold text-brand-navy focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500 sm:h-14 sm:w-12"
                />
              ))}
            </div>
          </fieldset>
          {failedVerificationAttempts >= MAX_VERIFICATION_ATTEMPTS && (
            <p className="mt-3 text-center text-sm text-red-700">{t('auth.errors.codeAttemptLimit')}</p>
          )}
          <button
            type="submit"
            disabled={busy || codeDigits.some((digit) => !digit) || failedVerificationAttempts >= MAX_VERIFICATION_ATTEMPTS}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-teal-500 px-4 py-2.5 font-semibold text-white shadow-sm transition hover:bg-teal-600 disabled:opacity-60"
          >
            {busy ? (
              <>
                <span aria-hidden="true" className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                {t('auth.checking')}
              </>
            ) : t('auth.verifyCode')}
            {!busy && <ArrowRightIcon width={18} height={18} />}
          </button>
          <button
            type="button"
            onClick={() => void handleResend()}
            disabled={busy || resendCooldown > 0}
            className="mt-3 w-full rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-semibold text-brand-navy transition hover:bg-slate-50 disabled:opacity-60"
          >
            {busy
              ? t('auth.sending')
              : resendCooldown > 0
                ? `${t('auth.resendAvailableIn')} ${resendCooldown}s`
                : t('auth.resendCode')}
          </button>
          <button
            type="button"
            onClick={returnToEmailEntry}
            disabled={busy}
            className="mt-3 w-full text-sm font-semibold text-teal-700 hover:text-teal-800 disabled:opacity-60"
          >
            {t('auth.useDifferentEmail')}
          </button>
        </form>
      </Shell>
    );
  }

  // ---- not configured: honest setup steps, never a fake login ----
  if (!configured) {
    return (
      <Shell>
        <AuthSetupNotice />
      </Shell>
    );
  }

  const isRecovery = passwordRecovery;
  const title = isRecovery
    ? t('auth.titleRecovery')
    : mode === 'signup'
      ? t('auth.titleSignup')
      : mode === 'login'
        ? t('auth.titleLogin')
        : mode === 'forgot'
          ? t('auth.titleForgot')
          : t('auth.titleSent');

  const subtitle = isRecovery
    ? t('auth.subRecovery')
    : mode === 'signup'
      ? t('auth.subSignup')
      : mode === 'login'
        ? t('auth.subLogin')
        : mode === 'forgot'
          ? t('auth.subForgot')
          : t('auth.subSent');

  return (
    <Shell>
      <div className="text-center">
        <h1 className="font-serif text-3xl font-bold text-brand-navy sm:text-4xl">{title}</h1>
        <p className="mt-2 text-slate-500">{subtitle}</p>
      </div>

      {/* Sign Up / Log In toggle — hidden during forgot/reset flows */}
      {!isRecovery && mode !== 'forgot' && mode !== 'sent' && (
        <div className="mt-6 grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
          <button
            type="button"
            onClick={() => switchMode('signup')}
            className={`rounded-lg py-2 text-sm font-semibold transition ${
              mode === 'signup' ? 'bg-white text-brand-navy shadow-sm' : 'text-slate-500 hover:text-brand-navy'
            }`}
          >
            {t('auth.signUp')}
          </button>
          <button
            type="button"
            onClick={() => switchMode('login')}
            className={`rounded-lg py-2 text-sm font-semibold transition ${
              mode === 'login' ? 'bg-white text-brand-navy shadow-sm' : 'text-slate-500 hover:text-brand-navy'
            }`}
          >
            {t('auth.logIn')}
          </button>
        </div>
      )}

      <form onSubmit={handleSubmit} className="mt-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6">
        {mode === 'signup' && !isRecovery && (
          <label className="block text-sm font-medium text-brand-navy">
            {t('auth.fullName')}
            <input
              type="text"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              autoComplete="name"
              placeholder={t('auth.fullNamePlaceholder')}
              required
              className={inputCls}
            />
          </label>
        )}

        {mode !== 'sent' && !isRecovery && (
          <label className={`block text-sm font-medium text-brand-navy ${mode === 'signup' ? 'mt-4' : ''}`}>
            {t('auth.email')}
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              placeholder={t('auth.emailPlaceholder')}
              required
              className={inputCls}
            />
          </label>
        )}

        {/* Password fields: full flows for signup/login/recovery only */}
        {(mode === 'signup' || mode === 'login') && !isRecovery && (
          <PasswordField
            label={t('auth.password')}
            value={password}
            onChange={setPassword}
            autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
            placeholder={mode === 'signup' ? t('auth.passwordPlaceholderSignup') : t('auth.passwordPlaceholderLogin')}
            className="mt-4"
          />
        )}

        {isRecovery && (
          <>
            <PasswordField
              label={t('auth.newPassword')}
              value={password}
              onChange={setPassword}
              autoComplete="new-password"
              placeholder={t('auth.passwordPlaceholderSignup')}
            />
            <PasswordField
              label={t('auth.confirmNewPassword')}
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
              className="mt-4"
            />
          </>
        )}

        {notice && (
          <div className="mt-4">
            <Banner tone="success">{renderNotice()}</Banner>
          </div>
        )}
        {error && (
          <p className="mt-4 rounded-lg bg-red-50 p-2.5 text-sm text-red-700 ring-1 ring-inset ring-red-200">
            {renderMsg(error)}
          </p>
        )}

        {mode === 'sent' ? (
          <button
            type="button"
            onClick={() => switchMode('login')}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 px-4 py-2.5 font-semibold text-brand-navy transition hover:bg-slate-50"
          >
            {t('auth.backToLogIn')}
          </button>
        ) : (
          <button
            type="submit"
            disabled={busy}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-teal-500 px-4 py-2.5 font-semibold text-white shadow-sm transition hover:bg-teal-600 disabled:opacity-60"
          >
            {busy
              ? t('auth.pleaseWait')
              : isRecovery
                ? t('auth.saveNewPassword')
                : mode === 'signup'
                  ? t('auth.createAccount')
                  : mode === 'login'
                    ? t('auth.sendLoginCode')
                    : t('auth.sendResetLink')}
            {!busy && mode !== 'forgot' && !isRecovery && <ArrowRightIcon width={18} height={18} />}
          </button>
        )}

        {/* Cross links */}
        {isRecovery ? (
          <p className="mt-3 text-center text-sm text-slate-500">
            <button
              type="button"
              onClick={() => void cancelPasswordReset()}
              className="font-semibold text-teal-600 hover:text-teal-700"
            >
              {t('auth.cancelReset')}
            </button>
          </p>
        ) : mode === 'login' ? (
          <p className="mt-3 text-center text-sm text-slate-500">
            <button
              type="button"
              onClick={() => switchMode('forgot')}
              className="font-semibold text-teal-600 hover:text-teal-700"
            >
              {t('auth.forgotPassword')}
            </button>
          </p>
        ) : mode === 'signup' ? (
          <p className="mt-3 text-center text-sm text-slate-500">
            {t('auth.haveAccount')}{' '}
            <button type="button" onClick={() => switchMode('login')} className="font-semibold text-teal-600 hover:text-teal-700">
              {t('auth.logInBtn')}
            </button>
          </p>
        ) : (
          <p className="mt-3 text-center text-sm text-slate-500">
            {t('auth.rememberedIt')}{' '}
            <button type="button" onClick={() => switchMode('login')} className="font-semibold text-teal-600 hover:text-teal-700">
              {t('auth.backToLogIn')}
            </button>
          </p>
        )}
      </form>
    </Shell>
  );
}

// ---- presentational helpers ---------------------------------------------

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-gradient-to-b from-teal-50/60 via-white to-white font-sans">
      <header className="mx-auto flex w-full max-w-6xl items-center justify-between gap-2 px-4 py-5 sm:px-6">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-teal-500 text-white">
            <LogoIcon width={18} height={18} />
          </span>
          <span className="font-serif text-lg font-bold text-brand-navy">StudySmart</span>
        </div>
        <LanguageSwitcher />
      </header>
      <main className="flex flex-1 items-center justify-center px-4 pb-16 sm:px-6">
        <div className="w-full max-w-md">{children}</div>
      </main>
    </div>
  );
}

function Banner({ tone, children }: { tone: 'success' | 'error'; children: ReactNode }) {
  const cls =
    tone === 'success'
      ? 'bg-emerald-50 text-emerald-700 ring-emerald-200'
      : 'bg-red-50 text-red-700 ring-red-200';
  return <p className={`mt-4 rounded-lg p-2.5 text-sm ring-1 ring-inset ${cls}`}>{children}</p>;
}
