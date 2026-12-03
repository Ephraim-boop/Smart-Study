import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const DEFAULT_FROM = "StudySmart <onboarding@resend.dev>";
const DEFAULT_ALLOWED_ORIGINS = [
  "https://smartstudy224.github.io",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];
const OTP_LIFETIME_MS = 10 * 60 * 1000;

type Action = "send" | "verify";

function allowedOrigins(): string[] {
  const configured = Deno.env.get("OTP_ALLOWED_ORIGINS");
  return configured
    ? configured.split(",").map((origin) => origin.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS;
}

function corsHeaders(origin: string) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(origin: string, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function randomCode(): string {
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= limit);
  return String(value[0] % 1_000_000).padStart(6, "0");
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function clientIp(request: Request): string | null {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return request.headers.get("cf-connecting-ip")?.trim()
    || request.headers.get("x-real-ip")?.trim()
    || forwarded
    || null;
}

function emailMarkup(code: string): string {
  return `<!doctype html>
<html><body style="font-family:Arial,sans-serif;color:#14243a">
  <h1>Your StudySmart verification code</h1>
  <p>Enter this one-time code to verify your email and finish creating your account:</p>
  <p style="font-size:32px;font-weight:700;letter-spacing:8px">${code}</p>
  <p>This code expires in 10 minutes. If you did not request it, you can ignore this email.</p>
</body></html>`;
}

serve(async (request) => {
  const origin = request.headers.get("Origin") ?? "";
  if (!origin || !allowedOrigins().includes(origin)) {
    return new Response(JSON.stringify({ ok: false, code: "origin_not_allowed" }), {
      status: 403,
      headers: { "Content-Type": "application/json", Vary: "Origin" },
    });
  }
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") {
    return json(origin, { ok: false, code: "method_not_allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const resendApiKey = Deno.env.get("RESEND_API_KEY");
  const otpSecret = Deno.env.get("SIGNUP_OTP_HMAC_SECRET");
  if (!supabaseUrl || !serviceRoleKey || !resendApiKey || !otpSecret || otpSecret.length < 32) {
    return json(origin, { ok: false, code: "not_configured" }, 503);
  }

  let payload: Record<string, unknown>;
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(origin, { ok: false, code: "invalid_request" }, 400);
    }
    payload = body as Record<string, unknown>;
  } catch {
    return json(origin, { ok: false, code: "invalid_request" }, 400);
  }

  const action = payload.action as Action;
  const email = normalizeEmail(payload.email);
  if (!email || (action !== "send" && action !== "verify")) {
    return json(origin, { ok: false, code: "invalid_request" }, 400);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  if (action === "send") {
    const code = randomCode();
    const codeHash = await hmac(otpSecret, `signup:${email}:${code}`);
    const ip = clientIp(request);
    const ipHash = ip ? await hmac(otpSecret, `ip:${ip}`) : null;
    const { data: result, error: issueError } = await admin.rpc("issue_signup_email_otp", {
      p_email: email,
      p_code_hash: codeHash,
      p_expires_at: new Date(Date.now() + OTP_LIFETIME_MS).toISOString(),
      p_ip_hash: ipHash,
    });
    if (issueError) {
      console.error("signup OTP issue failed", issueError.code ?? "database_error");
      return json(origin, { ok: false, code: "server_error" }, 500);
    }
    if (result === "cooldown") {
      return json(origin, { ok: false, code: "otp_cooldown" }, 429);
    }
    if (result === "rate_limited") {
      return json(origin, { ok: false, code: "otp_rate_limited" }, 429);
    }
    if (result !== "sent") {
      return json(origin, { ok: false, code: "server_error" }, 500);
    }

    const from = Deno.env.get("RESEND_FROM_EMAIL")?.trim() || DEFAULT_FROM;
    let response: Response;
    try {
      response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          from,
          to: [email],
          subject: "Your StudySmart verification code",
          html: emailMarkup(code),
          text: `Your StudySmart verification code is ${code}. It expires in 10 minutes. If you did not request it, you can ignore this email.`,
        }),
      });
    } catch {
      await admin.from("signup_email_otp_challenges").delete().eq("email", email).eq("code_hash", codeHash);
      console.error("signup OTP email request failed");
      return json(origin, { ok: false, code: "email_delivery" }, 502);
    }

    if (!response.ok) {
      await admin.from("signup_email_otp_challenges").delete().eq("email", email).eq("code_hash", codeHash);
      console.error("Resend rejected signup OTP", response.status);
      return json(origin, { ok: false, code: "email_delivery" }, 502);
    }

    return json(origin, {
      ok: true,
      testMode: from.includes("onboarding@resend.dev"),
    });
  }

  const code = typeof payload.code === "string" ? payload.code.trim() : "";
  const password = typeof payload.password === "string" ? payload.password : "";
  const fullName = typeof payload.fullName === "string" ? payload.fullName.trim() : "";
  if (
    !/^\d{6}$/.test(code) ||
    password.length < 6 ||
    password.length > 256 ||
    !fullName ||
    fullName.length > 120
  ) {
    return json(origin, { ok: false, code: "invalid_request" }, 400);
  }

  const codeHash = await hmac(otpSecret, `signup:${email}:${code}`);
  const { data: verified, error: verifyError } = await admin.rpc("consume_signup_email_otp", {
    p_email: email,
    p_code_hash: codeHash,
  });
  if (verifyError) {
    console.error("signup OTP verification failed", verifyError.code ?? "database_error");
    return json(origin, { ok: false, code: "server_error" }, 500);
  }
  if (verified !== true) {
    return json(origin, { ok: false, code: "otp_invalid_or_expired" }, 400);
  }

  const { data: existingUsers, error: lookupError } = await admin.rpc("lookup_signup_auth_user", {
    p_email: email,
  });
  if (lookupError) {
    console.error("signup account lookup failed", lookupError.code ?? "database_error");
    return json(origin, { ok: false, code: "server_error" }, 500);
  }
  const existingUser = Array.isArray(existingUsers) ? existingUsers[0] : null;
  if (existingUser?.email_confirmed) {
    return json(origin, { ok: false, code: "email_taken" }, 409);
  }

  const attributes = {
    password,
    email_confirm: true,
    user_metadata: fullName ? { full_name: fullName } : undefined,
  };
  const result = existingUser?.user_id
    ? await admin.auth.admin.updateUserById(existingUser.user_id, attributes)
    : await admin.auth.admin.createUser({ email, ...attributes });
  if (result.error) {
    const message = result.error.message.toLowerCase();
    if (message.includes("already") || message.includes("registered")) {
      return json(origin, { ok: false, code: "email_taken" }, 409);
    }
    console.error("verified signup account creation failed", result.error.code ?? "auth_error");
    return json(origin, { ok: false, code: "account_creation_failed" }, 500);
  }

  return json(origin, { ok: true });
});
