const { createClient } = require("@supabase/supabase-js");
const nodemailer = require("nodemailer");
const crypto = require("crypto");

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Rate limiting in-memory map (per-instance).
// 30/10min per IP: high enough that a campus NAT or hostel hotspot full of
// real applicants never gets 429'd during a registration burst, while still
// capping any single IP hammering one instance. The real bot gate is
// Turnstile; unique-email + the daily email cap bound whatever a bypass
// could do.
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const MAX_REQUESTS = 30;

// Cloudflare Turnstile Secret Key (Fallback to dummy testing key if not set)
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || "1x0000000000000000000000000000000AA";

// Daily Instant Email Safety Threshold
const DAILY_INSTANT_LIMIT = 450;

// Helper to check rate limit
function checkRateLimit(ip) {
  const now = Date.now();
  if (!rateLimitMap.has(ip)) {
    rateLimitMap.set(ip, { count: 1, firstRequest: now });
    return true;
  }

  const record = rateLimitMap.get(ip);
  if (now - record.firstRequest > RATE_LIMIT_WINDOW_MS) {
    // Reset window
    rateLimitMap.set(ip, { count: 1, firstRequest: now });
    return true;
  }

  if (record.count >= MAX_REQUESTS) {
    return false; // Rate limit exceeded
  }

  record.count += 1;
  return true;
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // 1. IP Rate Limiting
  // Rightmost XFF hop is appended by our own proxy — a client can spoof the
  // left side of the header but never the right, so rate limiting stays keyed
  // to the real IP.
  const xff = req.headers["x-forwarded-for"];
  const ip = (xff ? String(xff).split(",").pop().trim() : "") || req.socket.remoteAddress || "unknown";
  if (!checkRateLimit(ip)) {
    return res.status(429).json({ error: "Too many requests. Please try again later." });
  }

  const { rowData, row, turnstileResponse } = req.body || {};
  const rowPayload = rowData || row;
  const email = rowPayload?.email;
  const full_name = rowPayload?.full_name;

  // Strict single-recipient email check: blocks malformed addresses and
  // recipient/header injection (commas, newlines, spaces) before the address
  // ever reaches nodemailer's `to` field.
  const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
  if (!rowPayload || typeof email !== "string" || email.length > 254 || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "Missing required registration data." });
  }

  if (!turnstileResponse) {
    return res.status(400).json({ error: "CAPTCHA validation failed. Please refresh and try again." });
  }

  // 2. CAPTCHA Verification
  try {
    const cfVerify = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(Object.assign({
        secret: TURNSTILE_SECRET_KEY,
        response: turnstileResponse,
      }, /^[\d.:a-fA-F]+$/.test(ip) ? { remoteip: ip } : {})),
    });
    
    const cfResult = await cfVerify.json();
    if (!cfResult.success) {
      console.warn("Turnstile failed:", cfResult);
      return res.status(400).json({ error: "CAPTCHA verification failed. Are you a bot?" });
    }
  } catch (err) {
    console.error("Turnstile error:", err);
    return res.status(500).json({ error: "Error verifying CAPTCHA." });
  }

  // 3. Supabase Insertion
  if (!supabaseUrl || !supabaseServiceKey) {
    return res.status(500).json({ error: "Supabase credentials not configured." });
  }
  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  // 3.5 Invite Gate — OPTIONAL (site reopened for everyone, Dec 2026).
  // A valid, unused single-use code is still claimed atomically when provided
  // (conditional UPDATE WHERE used_at IS NULL, so concurrent submissions can
  // never both claim it) — but a missing / invalid / expired / already-used
  // code no longer blocks registration. Old exclusive links keep working;
  // everyone else can simply apply.
  const inviteCode = String((req.body && req.body.inviteCode) || "").trim().toUpperCase();
  let claimedInvite = null;
  if (inviteCode) {
    try {
      const { data: found, error: findErr } = await supabase
        .from("invites")
        .select("id, expires_at")
        .eq("code", inviteCode)
        .maybeSingle();
      if (findErr) throw findErr;

      const notExpired = found && (!found.expires_at || new Date(found.expires_at).getTime() >= Date.now());
      if (notExpired) {
        const { data: claimed, error: claimErr } = await supabase
          .from("invites")
          .update({ used_at: new Date().toISOString() })
          .eq("code", inviteCode)
          .is("used_at", null)
          .select("id");
        if (claimErr) throw claimErr;
        claimedInvite = (claimed && claimed[0]) || null;
      }
    } catch (inviteErr) {
      // Gate is open — never block a registration on an invite lookup failure.
      console.error("Invite claim error (non-blocking):", inviteErr);
      claimedInvite = null;
    }
  }

  // Ensure all NOT NULL columns have values and never trigger constraint errors
  const requiredDefaults = {
    full_name: full_name || "Applicant",
    contact_number: "N/A",
    faculty_institute: "Other",
    programme_course: "N/A",
    current_semester_year: "1",
    enrollment_number: `TEMP-${Date.now()}`,
    mac_access: "None",
    needs_mac_lab: "No",
    hours_per_week_prep: "0",
    app_experience: "None",
    apple_experience: "None",
    independence_confidence: "Intermediate",
    commitment_level: "Moderate",
    hours_per_week_program: "2-5",
    willing_to_attend: "Yes",
    why_interested: "Interested in Swift Student Challenge",
    has_idea: "Not yet",
    idea_description: "N/A",
    work_schedule: [],
    interests_improving: [],
    excitement_level: [],
    build_interest: [],
    has_uni_email: false,
    previous_competitions: false,
    confirm_accurate: false,
    understand_no_guarantee: false,
    agree_contact: false,
    email_sent: false,
    division_batch: "",
    hostel: "No",
    github_profile: "",
    linkedin_profile: "",
    portfolio_website: "",
    uni_email: "",
    uni_enrollment_id: "",
    personal_email: "",
    student_status: "",
    device_frequency: "",
    competition_details: "",
    anything_else: ""
  };
  for (const [key, val] of Object.entries(requiredDefaults)) {
    if (rowPayload[key] === undefined || rowPayload[key] === null || (typeof rowPayload[key] === "string" && !rowPayload[key].trim() && (key === "faculty_institute" || key === "full_name" || key === "why_interested" || key === "has_idea"))) {
      rowPayload[key] = val;
    }
  }

  let insertedId = null;
  try {
    let insertResult = await supabase
      .from("registrations")
      .insert([rowPayload])
      .select("id");

    // Safety net: if the `hostel` column migration (supabase/hostel.sql) has
    // not been run yet, PostgREST rejects the unknown column — retry once
    // without it so registrations never break while the migration is pending.
    if (insertResult.error && rowPayload.hostel !== undefined &&
        (insertResult.error.code === "PGRST204" || /hostel/i.test(insertResult.error.message || ""))) {
      console.warn("hostel column missing — run supabase/hostel.sql. Retrying insert without it.");
      delete rowPayload.hostel;
      insertResult = await supabase
        .from("registrations")
        .insert([rowPayload])
        .select("id");
    }

    const { data, error } = insertResult;
    if (error) {
      if (error.code === "23505") { // Unique constraint violation
        // Release the claimed invite — this attempt consumed nothing.
        if (claimedInvite) {
          try {
            await supabase.from("invites").update({ used_at: null, registration_id: null }).eq("id", claimedInvite.id);
          } catch (releaseErr) { console.error("Invite release error:", releaseErr); }
        }
        return res.status(409).json({ error: "You have already registered with this email." });
      }
      console.error("Supabase error details:", JSON.stringify({ code: error.code, message: error.message, details: error.details, hint: error.hint }));
      throw error;
    }
    insertedId = data[0].id;

    // Bind the invite to this registration for the audit trail (only when a
    // code was actually claimed — open registrations have no invite to bind).
    if (claimedInvite) {
      try {
        await supabase.from("invites").update({ registration_id: insertedId }).eq("id", claimedInvite.id);
      } catch (bindErr) { console.error("Invite bind error:", bindErr); }
    }
  } catch (err) {
    console.error("Supabase insert error:", err);
    // Release the claimed invite so it isn't burned by a failed attempt.
    if (claimedInvite) {
      try {
        await supabase.from("invites").update({ used_at: null, registration_id: null }).eq("id", claimedInvite.id);
      } catch (releaseErr) { console.error("Invite release error:", releaseErr); }
    }
    return res.status(500).json({ error: "Database error during registration." });
  }

  // 4. Google Sheets relay — runs ONLY after a successful insert, so a
  // rejected or retried submission can never append a duplicate sheet row.
  const SHEET_WEBHOOK_URL =
    process.env.SHEET_WEBHOOK_URL ||
    "https://script.google.com/macros/s/AKfycbyiocTwcWP6Fc2obdIuWnX7M8X62DtkEDKpY1q0iH3l8UOk4uokopCyKi-z5wM9bqrOvg/exec";

  const arr = function (v) {
    return Array.isArray(v) ? v.join(", ") : v || "";
  };
  const sheetPayload = {
    original_id: insertedId,
    submittedAt: new Date().toISOString(),
    fullName: rowPayload.full_name || "",
    email: rowPayload.email || "",
    contact: rowPayload.contact_number || "",
    faculty: rowPayload.faculty_institute || "",
    programme: rowPayload.programme_course || "",
    semester: rowPayload.current_semester_year || "",
    division: rowPayload.division_batch || "",
    hostel: rowPayload.hostel || "",
    enrollmentNumber: rowPayload.enrollment_number || rowPayload.uni_enrollment_id || "",
    hasUniEmail: rowPayload.has_uni_email ? "Yes" : "No",
    uniEmail: rowPayload.uni_email || "",
    personalEmail: rowPayload.personal_email || "",
    studentStatus: rowPayload.student_status || "",
    whyInterested: rowPayload.why_interested || "",
    hasIdea: rowPayload.has_idea || "",
    ideaPitch: rowPayload.idea_description || "",
    excitement: arr(rowPayload.excitement_level),
    buildInterest: arr(rowPayload.build_interest),
    macAccess: rowPayload.mac_access || "",
    deviceFrequency: rowPayload.device_frequency || "",
    needsMacLab: rowPayload.needs_mac_lab || "",
    prepHours: rowPayload.hours_per_week_prep || "",
    appExperience: rowPayload.app_experience || "",
    appleExperience: rowPayload.apple_experience || "",
    interests: arr(rowPayload.interests_improving),
    prevCompetitions: rowPayload.previous_competitions ? "Yes" : "No",
    competitionDetails: rowPayload.competition_details || "",
    commitmentLevel: rowPayload.commitment_level || "",
    programHours: rowPayload.hours_per_week_program || "",
    workSchedule: arr(rowPayload.work_schedule),
    attendSessions: rowPayload.willing_to_attend || "",
    github: rowPayload.github_profile || "",
    linkedin: rowPayload.linkedin_profile || "",
    portfolio: rowPayload.portfolio_website || "",
    additionalComments: rowPayload.anything_else || "",
  };

  // The row is safely in the database — respond immediately, then run the
  // side effects. During a high-volume registration burst, Google Sheets and
  // SMTP latency or failure must never stall or fail a submission.
  res.status(200).json({ status: "queued", message: "Registration successful." });

  try {
    const ctrl = new AbortController();
    const sheetTimer = setTimeout(function () { ctrl.abort(); }, 5000);
    try {
      const sheetRes = await fetch(SHEET_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(sheetPayload),
        signal: ctrl.signal,
      });
      if (!sheetRes.ok) {
        console.error("Google Sheets relay HTTP status:", sheetRes.status);
      }
    } finally {
      clearTimeout(sheetTimer);
    }
  } catch (err) {
    // Backup sync must never fail the registration itself.
    console.error("Google Sheets relay error:", err && err.message ? err.message : err);
  }

  // 5. Send Email
  try {
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);

    const { count: sentTodayCount } = await supabase
      .from("registrations")
      .select("id", { count: "exact", head: true })
      .eq("email_sent", true)
      .gte("created_at", todayStart.toISOString());

    if (typeof sentTodayCount === "number" && sentTodayCount >= DAILY_INSTANT_LIMIT) {
      console.log("Daily instant-email limit reached — confirmation email skipped (backfill will cover it).");
      return;
    }

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port: parseInt(process.env.SMTP_PORT || "465"),
      secure: true,
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 15000,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    const first = (full_name || "Student").trim().split(" ")[0].replace(/[&<>"']/g, "");
    const uniqueHash = crypto.randomBytes(4).toString("hex").toUpperCase();
    
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Swift Student Challenge 2027</title>
</head>
<body style="margin:0; padding:0; background-color:#f4f4f5; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f5; padding:40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px; width:100%; background-color:#ffffff; border-radius:16px; overflow:hidden;">

          <!-- Header -->
          <tr>
            <td style="padding:36px 32px 0 32px;">
              <p style="margin:0; font-size:12px; font-weight:600; letter-spacing:0.06em; text-transform:uppercase; color:#8b8b93;">
                Swift Coding Club &middot; Parul University
              </p>
              <h1 style="margin:8px 0 0 0; font-size:22px; line-height:1.3; font-weight:700; color:#111114;">
                You're registered for SSC 2027 🎉
              </h1>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:20px 32px 0 32px;">
              <p style="margin:0 0 14px 0; font-size:15px; line-height:1.6; color:#3a3a3e;">
                Hi <strong style="color:#111114;">${first}</strong>,
              </p>
              <p style="margin:0 0 14px 0; font-size:15px; line-height:1.6; color:#3a3a3e;">
                We've received your registration for the <strong>Swift Student Challenge 2027</strong>. Our team is now reviewing your application.
              </p>
              <p style="margin:0; font-size:15px; line-height:1.6; color:#3a3a3e;">
                You'll hear from us soon with workshop schedules and challenge guidance.
              </p>
            </td>
          </tr>

          <!-- Status pill -->
          <tr>
            <td style="padding:24px 32px 0 32px;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="background-color:#f0f9f1; border-radius:10px; width:100%;">
                <tr>
                  <td style="padding:14px 16px; font-size:14px; color:#1e7a34; font-weight:600;">
                    ✓ Registration verified &amp; received
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Divider -->
          <tr>
            <td style="padding:28px 32px 0 32px;">
              <hr style="border:none; border-top:1px solid #ececef; margin:0;" />
            </td>
          </tr>

          <!-- Social links -->
          <tr>
            <td style="padding:24px 32px 0 32px;">
              <p style="margin:0 0 12px 0; font-size:13px; font-weight:600; color:#111114;">
                Stay connected
              </p>
              <table role="presentation" cellpadding="0" cellspacing="6">
                <tr>
                  <td>
                    <a href="https://chat.whatsapp.com/FXLcmWvxJbP24jZIn4B3Il" style="display:inline-block; padding:9px 14px; background-color:#111114; color:#ffffff; font-size:13px; font-weight:600; text-decoration:none; border-radius:20px;">WhatsApp Community</a>
                  </td>
                  <td>
                    <a href="https://whatsapp.com/channel/0029VbDO8OGD8SE0NtyZbN3h" style="display:inline-block; padding:9px 14px; background-color:#111114; color:#ffffff; font-size:13px; font-weight:600; text-decoration:none; border-radius:20px;">WhatsApp Channel</a>
                  </td>
                </tr>
                <tr>
                  <td>
                    <a href="https://www.instagram.com/swiftcodingclub_pu/" style="display:inline-block; padding:9px 14px; background-color:#111114; color:#ffffff; font-size:13px; font-weight:600; text-decoration:none; border-radius:20px;">Instagram</a>
                  </td>
                  <td>
                    <a href="https://www.linkedin.com/company/scc-pu/" style="display:inline-block; padding:9px 14px; background-color:#111114; color:#ffffff; font-size:13px; font-weight:600; text-decoration:none; border-radius:20px;">LinkedIn</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:28px 32px 32px 32px;">
              <p style="margin:0; font-size:12px; color:#a9a9b0;">
                Ref ID: #${uniqueHash} &middot; Swift Coding Club, Parul University
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    await transporter.sendMail({
      from: process.env.SMTP_FROM || `"Swift Coding Club" <${process.env.SMTP_USER}>`,
      to: email,
      subject: "Registration Confirmed — Swift Student Challenge 2027",
      html: html,
    });

    await supabase.from("registrations").update({ email_sent: true }).eq("id", insertedId);
    console.log("Confirmation email sent to", email);
  } catch (err) {
    // The response was already sent — a failed email only leaves
    // email_sent=false for the scripts/send-confirmations.js backfill.
    console.error("Instant email error:", err);
  }
};
