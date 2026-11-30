import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  AuthNotConfiguredError,
  fetchProfile,
  getCurrentSession,
  isAuthConfigured,
  onAuthChange,
  resendSignupConfirmation as apiResendSignupConfirmation,
  requestPasswordReset as apiRequestPasswordReset,
  sendWelcomeEmail as apiSendWelcomeEmail,
  signIn as apiSignIn,
  signOut as apiSignOut,
  signUp as apiSignUp,
  updatePassword as apiUpdatePassword,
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
  welcomeEmailStatus: 'idle' | 'sending' | 'sent' | 'failed';

  signUp: (email: string, password: string, fullName?: string) => Promise<void>;
  signIn: (email: string, password: string) => Promise<void>;
  resendSignupConfirmation: (email: string) => Promise<void>;
  signOut: () => Promise<void>;
  requestPasswordReset: (email: string) => Promise<string>;
  updatePassword: (newPassword: string) => Promise<void>;
  retryWelcomeEmail: () => Promise<void>;
  /** Leave the recovery flow without changing the password. */
  cancelPasswordReset: () => Promise<void>;
  clearPendingConfirmation: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const configured = useMemo(() => isAuthConfigured(), []);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingConfirmationEmail, setPendingConfirmationEmail] = useState<string | null>(null);
  const [passwordRecovery, setPasswordRecovery] = useState(false);
  const [welcomeEmailStatus, setWelcomeEmailStatus] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');

  const deliverWelcomeEmail = useCallback(async (u: AuthUser) => {
    if (!u.emailConfirmed) return;
    setWelcomeEmailStatus('sending');
    try {
      await apiSendWelcomeEmail();
      setWelcomeEmailStatus('sent');
    } catch {
      setWelcomeEmailStatus('failed');
    }
  }, []);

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
          void deliverWelcomeEmail(u);
        }
      })
      .catch((err) => {
        if (err instanceof AuthNotConfiguredError) return;
        if (active) setUser(null);
      })
      .finally(() => active && setLoading(false));

    const unsubscribe = onAuthChange((u, event) => {
      if (!active) return;
      if (event === 'PASSWORD_RECOVERY') setPasswordRecovery(true);
      if (event === 'SIGNED_OUT') {
        setPasswordRecovery(false);
        setWelcomeEmailStatus('idle');
        setPendingConfirmationEmail(null);
      }
      if (event === 'SIGNED_IN') setPendingConfirmationEmail(null);
      setUser(u);
      if (u) void fetchProfile(u.id).then((p) => active && setProfile(p)).catch(() => undefined);
      else setProfile(null);
      if (event === 'SIGNED_IN' && u) void deliverWelcomeEmail(u);
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [configured, deliverWelcomeEmail]);

  const signUp = useCallback(async (email: string, password: string, fullName?: string) => {
    const result = await apiSignUp(email, password, fullName);
    if (result.requiresEmailConfirmation) {
      setPendingConfirmationEmail(email.trim().toLowerCase());
      return;
    }
    setUser(result.user);
    setPendingConfirmationEmail(null);
    const p = await fetchProfile(result.user.id).catch(() => null);
    setProfile(p);
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    const u = await apiSignIn(email, password);
    setUser(u);
    setPendingConfirmationEmail(null);
    const p = await fetchProfile(u.id).catch(() => null);
    setProfile(p);
  }, []);

  const resendSignupConfirmation = useCallback(async (email: string) => {
    await apiResendSignupConfirmation(email);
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

  const retryWelcomeEmail = useCallback(async () => {
    const { user: currentUser } = await getCurrentSession();
    if (currentUser) await deliverWelcomeEmail(currentUser);
  }, [deliverWelcomeEmail]);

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
        welcomeEmailStatus,
        signUp,
        signIn,
        resendSignupConfirmation,
        signOut,
        requestPasswordReset,
        updatePassword,
        retryWelcomeEmail,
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
