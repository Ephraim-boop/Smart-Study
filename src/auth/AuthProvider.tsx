import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AuthError,
  AuthNotConfiguredError,
  fetchProfile,
  getCurrentSession,
  isAuthConfigured,
  onAuthChange,
  resendSignupOtp as apiResendSignupOtp,
  requestSignupOtp as apiRequestSignupOtp,
  requestPasswordReset as apiRequestPasswordReset,
  signIn as apiSignIn,
  signOut as apiSignOut,
  updatePassword as apiUpdatePassword,
  verifySignupOtp as apiVerifySignupOtp,
  type AuthUser,
  type Profile,
} from './authService';

interface AuthContextValue {
  /** False when Supabase env vars are missing — the UI must show setup steps. */
  configured: boolean;
  user: AuthUser | null;
  profile: Profile | null;
  loading: boolean;

  pendingConfirmationEmail: string | null;
  /** True when the user arrived via a password-reset link (recovery session). */
  passwordRecovery: boolean;

  requestSignupOtp: (email: string, password: string, fullName: string) => Promise<void>;
  completeSignupOtp: (email: string, code: string) => Promise<void>;
  signIn: (email: string, password: string) => Promise<void>;
  resendSignupOtp: (email: string) => Promise<void>;
  signOut: () => Promise<void>;
  requestPasswordReset: (email: string) => Promise<string>;
  updatePassword: (newPassword: string) => Promise<void>;
  /** Leave the recovery flow without changing the password. */
  cancelPasswordReset: () => Promise<void>;
  clearPendingConfirmation: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);
const PENDING_CONFIRMATION_KEY = 'studysmart.pendingConfirmationEmail';
const PENDING_CONFIRMATION_MAX_AGE = 24 * 60 * 60 * 1000;

function getPendingConfirmationEmail(): string | null {
  try {
    const stored = window.localStorage.getItem(PENDING_CONFIRMATION_KEY);
    if (!stored) return null;
    const pending = JSON.parse(stored) as { email?: unknown; savedAt?: unknown };
    if (
      typeof pending.email === 'string' &&
      typeof pending.savedAt === 'number' &&
      Date.now() >= pending.savedAt &&
      Date.now() - pending.savedAt < PENDING_CONFIRMATION_MAX_AGE
    ) {
      return pending.email;
    }
    clearStoredPendingConfirmation();
    return null;
  } catch {
    return null;
  }
}

function clearStoredPendingConfirmation(): void {
  try {
    window.localStorage.removeItem(PENDING_CONFIRMATION_KEY);
  } catch {
    // Storage may be unavailable in private browsing; in-memory state still works.
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const configured = useMemo(() => isAuthConfigured(), []);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingConfirmationEmail, setPendingConfirmationEmail] = useState<string | null>(
    getPendingConfirmationEmail,
  );
  const [passwordRecovery, setPasswordRecovery] = useState(false);
  const holdSignedInEvent = useRef(false);

  // Bootstrap the session + keep it in sync, only when Supabase is configured.
  useEffect(() => {
    if (!configured) {
      setLoading(false);
      return;
    }
    let active = true;

    void getCurrentSession()
      .then(({ user: u }) => {
        if (!active) return;
        setUser(u);
        // A missing profile row (or a project whose SQL has not been applied
        // yet) must never break sign-in — the student can still use the app.
        if (u) {
          void fetchProfile(u.id).then((p) => active && setProfile(p)).catch(() => undefined);
        }
      })
      .catch((err) => {
        if (err instanceof AuthNotConfiguredError) return;
        if (active) setUser(null);
      })
      .finally(() => active && setLoading(false));

    const unsubscribe = onAuthChange((u, event) => {
      if (!active) return;
      if (event === 'SIGNED_IN' && holdSignedInEvent.current) return;
      if (event === 'PASSWORD_RECOVERY') setPasswordRecovery(true);
      if (event === 'SIGNED_OUT') {
        setPasswordRecovery(false);
        setPendingConfirmationEmail(null);
        clearStoredPendingConfirmation();
      }
      if (event === 'SIGNED_IN') {
        setPendingConfirmationEmail(null);
        clearStoredPendingConfirmation();
      }
      setUser(u);
      if (u) void fetchProfile(u.id).then((p) => active && setProfile(p)).catch(() => undefined);
      else setProfile(null);
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [configured]);

  const requestSignupOtp = useCallback(async (email: string, password: string, fullName: string) => {
    holdSignedInEvent.current = true;
    try {
      await apiRequestSignupOtp(email, password, fullName);
    } finally {
      holdSignedInEvent.current = false;
    }
    const cleanEmail = email.trim().toLowerCase();
    setPendingConfirmationEmail(cleanEmail);
    try {
      window.localStorage.setItem(
        PENDING_CONFIRMATION_KEY,
        JSON.stringify({ email: cleanEmail, savedAt: Date.now() }),
      );
    } catch {
      // Storage may be unavailable; the current verification screen still works.
    }
  }, []);

  const completeSignupOtp = useCallback(async (email: string, code: string) => {
    holdSignedInEvent.current = true;
    try {
      const u = await apiVerifySignupOtp(email, code);
      const p = await fetchProfile(u.id);
      if (!p) {
        await apiSignOut();
        throw new AuthError(
          'Supabase verified the account but did not create its profile. Check the profiles table trigger and migration.',
          'signup_database',
        );
      }
      setUser(u);
      setPendingConfirmationEmail(null);
      clearStoredPendingConfirmation();
      setProfile(p);
    } finally {
      holdSignedInEvent.current = false;
    }
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    const u = await apiSignIn(email, password);
    setUser(u);
    setPendingConfirmationEmail(null);
    clearStoredPendingConfirmation();
    const p = await fetchProfile(u.id).catch(() => null);
    setProfile(p);
  }, []);

  const resendSignupOtp = useCallback(async (email: string) => {
    await apiResendSignupOtp(email);
  }, []);

  const signOut = useCallback(async () => {
    await apiSignOut();
    setUser(null);
    setProfile(null);
    setPasswordRecovery(false);
    setPendingConfirmationEmail(null);
  }, []);

  const requestPasswordReset = useCallback(async (email: string) => {
    return apiRequestPasswordReset(email);
  }, []);

  const updatePassword = useCallback(async (newPassword: string) => {
    await apiUpdatePassword(newPassword);
    // After a successful update the recovery session becomes a normal session.
    setPasswordRecovery(false);
    const u = await getCurrentSession().then((s) => s.user);
    setUser(u);
  }, []);

  const cancelPasswordReset = useCallback(async () => {
    setPasswordRecovery(false);
    // Drop the one-time recovery session so the next visit asks for credentials.
    try {
      await apiSignOut();
    } catch {
      /* ignore — nothing to sign out of */
    }
    setUser(null);
    setProfile(null);
  }, []);

  const clearPendingConfirmation = useCallback(() => {
    setPendingConfirmationEmail(null);
    clearStoredPendingConfirmation();
  }, []);

  return (
    <AuthContext.Provider
      value={{
        configured,
        user,
        profile,
        loading,
        pendingConfirmationEmail,
        passwordRecovery,
        requestSignupOtp,
        completeSignupOtp,
        signIn,
        resendSignupOtp,
        signOut,
        requestPasswordReset,
        updatePassword,
        cancelPasswordReset,
        clearPendingConfirmation,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider.');
  return ctx;
}
