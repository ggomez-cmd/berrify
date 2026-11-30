import { bytesToBase64Url, restUrl, supabaseHeaders } from "./qbwc-auth";
import { requireManager, type QbwcManagerEnv } from "./qbwc-manager";

export type InviteStatus = "sent" | "resent";

type EmployeeRow = {
  id: string;
  email: string | null;
  user_id: string | null;
  active: boolean;
  invite_code: string | null;
};

type AuthUser = {
  email?: string | null;
  last_sign_in_at?: string | null;
  email_confirmed_at?: string | null;
};

const USER_PAGE_SIZE = 100;
const MAX_USER_PAGES = 20;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

export function parseInvitePath(pathname: string): string | null {
  return /^\/api\/employees\/([0-9a-f-]{36})\/invite$/i.exec(pathname)?.[1] ?? null;
}

export function acceptInviteUrl(request: Request): string {
  return `${new URL(request.url).origin}/accept-invite`;
}

// The permanent invite link. Supabase invite links expire, so the email points
// here instead and every click mints a fresh one. The token is an HMAC of the
// employee id and email, so each resend carries the same link, nothing is
// stored, and correcting the email revokes links sent to the old address.
const OPEN_PATH = /^\/api\/invite\/open\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})$/i;

export function parseInviteOpenPath(pathname: string): { employeeId: string; token: string } | null {
  const match = OPEN_PATH.exec(pathname);
  return match ? { employeeId: match[1].toLowerCase(), token: match[2] } : null;
}

export async function inviteLinkToken(serviceRole: string, employeeId: string, email: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(serviceRole),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`berrify-invite-link:v1:${employeeId.toLowerCase()}:${email.trim().toLowerCase()}`),
  );
  return bytesToBase64Url(new Uint8Array(mac));
}

export async function permanentInviteUrl(
  request: Request,
  serviceRole: string,
  employeeId: string,
  email: string,
): Promise<string> {
  const token = await inviteLinkToken(serviceRole, employeeId, email);
  return `${new URL(request.url).origin}/api/invite/open/${employeeId.toLowerCase()}/${token}`;
}

function sameToken(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Supabase only keeps a redirect that is on its allow list and otherwise falls
// back to the Site URL. Until the permanent link is allowed, invites keep the
// expiring /accept-invite link. generate_link sends no email.
async function permanentLinkAllowed(
  supabaseUrl: string,
  headers: HeadersInit,
  callerUserId: string,
  redirectTo: string,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  const callerRes = await fetchImpl(`${supabaseUrl}/auth/v1/admin/users/${callerUserId}`, { headers });
  if (!callerRes.ok) return false;
  const callerEmail = ((await callerRes.json()) as AuthUser).email;
  if (!callerEmail) return false;
  const res = await fetchImpl(`${supabaseUrl}/auth/v1/admin/generate_link`, {
    method: "POST",
    headers,
    body: JSON.stringify({ type: "magiclink", email: callerEmail, redirect_to: redirectTo }),
  });
  if (!res.ok) return false;
  const body = (await res.json()) as { redirect_to?: string; properties?: { redirect_to?: string } };
  return (body.redirect_to ?? body.properties?.redirect_to) === redirectTo;
}

async function readAuthError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error_code?: string; code?: string; msg?: string; message?: string };
    return body.error_code ?? body.code ?? body.msg ?? body.message ?? "";
  } catch {
    return "";
  }
}

async function authUserExists(
  supabaseUrl: string,
  headers: HeadersInit,
  email: string,
  fetchImpl: typeof fetch,
): Promise<boolean | null> {
  // GoTrue's filter is a substring match on email and name, so page through
  // every candidate and compare exactly. Fail closed if the scan cannot finish.
  for (let page = 1; page <= MAX_USER_PAGES; page += 1) {
    const url = new URL(`${supabaseUrl}/auth/v1/admin/users`);
    url.searchParams.set("filter", email);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", String(USER_PAGE_SIZE));
    const res = await fetchImpl(url.toString(), { headers });
    if (!res.ok) return null;
    const users = ((await res.json()) as { users?: AuthUser[] }).users ?? [];
    if (users.some((user) => user.email?.toLowerCase() === email)) return true;
    if (users.length < USER_PAGE_SIZE) return false;
  }
  return null;
}

export async function handleEmployeeInvite(
  request: Request,
  env: QbwcManagerEnv,
  pathname: string,
  fetchImpl: typeof fetch,
): Promise<Response | null> {
  const employeeId = parseInvitePath(pathname);
  if (!employeeId) return null;
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }

  const caller = await requireManager(request, env, fetchImpl);
  if (caller instanceof Response) return caller;
  if (caller.role !== "admin") return json({ error: "Only admins can send invites." }, 403);

  const supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL!.replace(/\/$/, "");
  const serviceRole = env.SUPABASE_SERVICE_ROLE_KEY!;
  const headers = { ...supabaseHeaders(serviceRole), Accept: "application/json" };

  const employeeRes = await fetchImpl(
    restUrl(
      supabaseUrl,
      `employees?id=eq.${employeeId}&org_id=eq.${encodeURIComponent(caller.orgId)}` +
        "&select=id,email,user_id,active,invite_code&limit=1",
    ),
    { headers },
  );
  if (!employeeRes.ok) return json({ error: "Could not load employee." }, 502);
  const employee = ((await employeeRes.json()) as EmployeeRow[])[0];
  if (!employee) return json({ error: "Employee not found." }, 404);
  if (!employee.active) return json({ error: "This employee is inactive." }, 400);
  const email = employee.email?.trim().toLowerCase();
  if (!email) return json({ error: "Add an email before sending an invite." }, 400);

  let status: InviteStatus = "sent";
  if (employee.user_id) {
    const userRes = await fetchImpl(`${supabaseUrl}/auth/v1/admin/users/${employee.user_id}`, { headers });
    if (!userRes.ok) return json({ error: "Could not load this login." }, 502);
    const user = (await userRes.json()) as AuthUser;
    if (user.last_sign_in_at || user.email_confirmed_at) {
      return json({ error: "This employee already has a login." }, 409);
    }
    if (user.email?.toLowerCase() !== email) {
      return json({ error: "The email changed after the invite was sent." }, 409);
    }
    status = "resent";
  } else if (!employee.invite_code) {
    return json({ error: "This employee has no invite code. Save their email again." }, 409);
  } else {
    const existing = await authUserExists(supabaseUrl, headers, email, fetchImpl);
    if (existing === null) return json({ error: "Could not check this email." }, 502);
    if (existing) {
      return json(
        { error: "This email already has a Berrify login from an earlier signup. Remove it in Supabase or use another email." },
        409,
      );
    }
  }

  const permanentUrl = await permanentInviteUrl(request, serviceRole, employeeId, email);
  const permanent = await permanentLinkAllowed(supabaseUrl, headers, caller.userId, permanentUrl, fetchImpl);
  const inviteUrl = new URL(`${supabaseUrl}/auth/v1/invite`);
  inviteUrl.searchParams.set("redirect_to", permanent ? permanentUrl : acceptInviteUrl(request));
  const inviteRes = await fetchImpl(inviteUrl.toString(), {
    method: "POST",
    headers,
    body: JSON.stringify({
      email,
      data: employee.invite_code ? { invite_code: employee.invite_code } : {},
    }),
  });
  if (!inviteRes.ok) {
    const code = await readAuthError(inviteRes);
    if (code === "email_exists" || code === "user_already_exists") {
      return json({ error: "This email already has a Berrify login." }, 409);
    }
    if (inviteRes.status === 422 || inviteRes.status === 400) {
      return json({ error: "Supabase rejected this email address." }, 400);
    }
    if (inviteRes.status === 429 || code === "over_email_send_rate_limit") {
      return json({ error: "Too many emails sent. Try again later." }, 429);
    }
    return json({ error: "Could not send the invite." }, 502);
  }

  if (status === "sent") {
    const linkedRes = await fetchImpl(
      restUrl(supabaseUrl, `employees?id=eq.${employeeId}&select=user_id&limit=1`),
      { headers },
    );
    const linked = linkedRes.ok ? ((await linkedRes.json()) as Array<{ user_id: string | null }>)[0] : undefined;
    if (!linked?.user_id) {
      return json({ error: "The invite was sent but did not link to this employee." }, 500);
    }
  }

  return json({ ok: true, status, permanent });
}

type OpenEmployeeRow = {
  email: string | null;
  user_id: string | null;
  active: boolean;
  clock_pin_hash: string | null;
};

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

// Opens a permanent invite link. Each click mints a fresh Supabase link and
// sends the employee to the accept page: an invite link until their email is
// verified, then a magic link until their kiosk PIN is set. After both, the
// link goes to sign-in (Forgot password covers a password never saved).
export async function handleInviteOpen(
  request: Request,
  env: QbwcManagerEnv,
  pathname: string,
  fetchImpl: typeof fetch,
): Promise<Response | null> {
  const parsed = parseInviteOpenPath(pathname);
  if (!parsed) return null;
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }

  const origin = new URL(request.url).origin;
  const invalid = redirect(`${origin}/accept-invite?link=invalid`);
  const supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, "");
  const serviceRole = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRole) return invalid;
  const headers = { ...supabaseHeaders(serviceRole), Accept: "application/json" };
  const employeeRes = await fetchImpl(
    restUrl(supabaseUrl, `employees?id=eq.${parsed.employeeId}&select=email,user_id,active,clock_pin_hash&limit=1`),
    { headers },
  );
  if (!employeeRes.ok) return invalid;
  const employee = ((await employeeRes.json()) as OpenEmployeeRow[])[0];
  const email = employee?.email?.trim().toLowerCase();
  if (!employee || !employee.active || !employee.user_id || !email) return invalid;
  if (!sameToken(parsed.token, await inviteLinkToken(serviceRole, parsed.employeeId, email))) return invalid;

  const userRes = await fetchImpl(`${supabaseUrl}/auth/v1/admin/users/${employee.user_id}`, { headers });
  if (!userRes.ok) return invalid;
  const user = (await userRes.json()) as AuthUser;
  if (user.email?.toLowerCase() !== email) return invalid;
  if (user.email_confirmed_at && employee.clock_pin_hash) return redirect(`${origin}/login`);

  const type = user.email_confirmed_at ? "magiclink" : "invite";
  const linkRes = await fetchImpl(`${supabaseUrl}/auth/v1/admin/generate_link`, {
    method: "POST",
    headers,
    body: JSON.stringify({ type, email }),
  });
  if (!linkRes.ok) return invalid;
  const link = (await linkRes.json()) as { hashed_token?: string; properties?: { hashed_token?: string } };
  const hashed = link.hashed_token ?? link.properties?.hashed_token;
  if (!hashed) return invalid;
  return redirect(`${origin}/accept-invite?token_hash=${encodeURIComponent(hashed)}&type=${type}`);
}
