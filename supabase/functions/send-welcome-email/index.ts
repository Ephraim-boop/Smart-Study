import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ ok: false, message: "Method not allowed." }, 405);

  const authorization = req.headers.get("Authorization");
  if (!authorization) return json({ ok: false, message: "Authentication required." }, 401);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const resendApiKey = Deno.env.get("RESEND_API_KEY");
  const sender = Deno.env.get("WELCOME_EMAIL_FROM");
  const appUrl = Deno.env.get("WELCOME_APP_URL");
  if (!supabaseUrl || !supabaseAnonKey || !resendApiKey || !sender || !appUrl) {
    return json({ ok: false, message: "Welcome email delivery is not configured." }, 503);
  }

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authorization } },
  });
  const { data: userData, error: userError } = await supabase.auth.getUser();
  const user = userData.user;
  if (userError || !user) return json({ ok: false, message: "Authentication required." }, 401);
  if (!user.email_confirmed_at || !user.email) {
    return json({ ok: false, message: "Confirm your email before requesting a welcome message." }, 403);
  }

  const { data: claim, error: claimError } = await supabase.rpc("claim_welcome_email_delivery");
  if (claimError) {
    console.error("Could not claim welcome email delivery:", claimError.message);
    return json({ ok: false, message: "Could not prepare the welcome email." }, 500);
  }
  if (claim !== "claimed") {
    return json({ ok: true, status: claim });
  }

  const suppliedName = user.user_metadata?.full_name;
  const name = typeof suppliedName === "string" ? suppliedName.trim().slice(0, 100) : "";
  const greeting = name ? `Hello ${name},` : "Hello,";
  const htmlGreeting = escapeHtml(greeting);
  const safeAppUrl = escapeHtml(appUrl);
  const emailPayload = {
    from: sender,
    to: [user.email],
    subject: "Welcome to StudySmart — your account is ready",
    text: `${greeting}\n\nYour email is confirmed and your StudySmart account has been created. You can now sign in and start learning.\n\nOpen StudySmart: ${appUrl}\n\nThe StudySmart team`,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172554"><h1>Welcome to StudySmart</h1><p>${htmlGreeting}</p><p>Your email is confirmed and your StudySmart account has been created. You can now sign in and start learning.</p><p><a href="${safeAppUrl}">Open StudySmart</a></p><p>The StudySmart team</p></div>`,
  };

  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `studysmart-welcome-${user.id}`,
      },
      body: JSON.stringify(emailPayload),
    });
  } catch (error) {
    const { error: finishError } = await supabase.rpc("finish_welcome_email_delivery", { was_sent: false });
    if (finishError) console.error("Could not record failed welcome email:", finishError.message);
    console.error("Welcome email provider request failed:", error);
    return json({ ok: false, message: "The welcome email could not be sent. Please retry." }, 502);
  }

  if (!response.ok) {
    const { error: finishError } = await supabase.rpc("finish_welcome_email_delivery", { was_sent: false });
    if (finishError) console.error("Could not record failed welcome email:", finishError.message);
    console.error("Welcome email provider returned status:", response.status);
    return json({ ok: false, message: "The welcome email could not be sent. Please retry." }, 502);
  }

  const { error: finishError } = await supabase.rpc("finish_welcome_email_delivery", { was_sent: true });
  if (finishError) {
    console.error("Welcome email sent but delivery status could not be recorded:", finishError.message);
    return json({ ok: false, message: "The welcome email was sent, but its delivery status could not be saved." }, 500);
  }

  return json({ ok: true, status: "sent" });
});
