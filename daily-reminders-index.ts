// إشعارات يومية تلقائية: 4 مساءً و 11 مساءً بتوقيت القاهرة.
// تُستدعى من pg_cron فقط، بتوكن يُستخدم مرة واحدة (نفس نمط tables-reminder).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const TITLE = "الدوحة المحمدية";
const SLOTS: Record<string, { hour: number; key: string; body: string }> = {
  afternoon: {
    hour: 16,
    key: "daily-4pm",
    body: "نصف يوم مضى وما زال في بقية اليوم متسع لجبر ما فات، اذهب وطبّق المنهج الموجود في الجدول",
  },
  night: {
    hour: 23,
    key: "daily-11pm",
    body: "سيغلق اليوم بعد لحظات، حاسبوا أنفسكم قبل أن تحاسبوا",
  },
};

const reply = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

// الساعة والتاريخ الحاليان في القاهرة (يراعي التوقيت الصيفي تلقائياً)
function cairoNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

Deno.serve(async (req: Request) => {
  const token = req.headers.get("x-reminder-token") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(token)) return reply({ error: "unauthorized" }, 401);
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { data: used, error: tokenError } = await db.from("tables_reminder_tokens")
    .delete().eq("token", token).gt("created_at", since).select("token");
  if (tokenError) return reply({ error: tokenError.message }, 500);
  if (!used?.length) return reply({ error: "unauthorized" }, 401);

  let slotName = "", dry = false, force = false;
  try { const b = await req.json(); slotName = String(b?.slot ?? ""); dry = b?.dry === true; force = b?.force === true; } catch { /* no body */ }
  const slot = SLOTS[slotName];
  if (!slot) return reply({ error: "unknown slot" }, 400);

  const now = cairoNow();
  if (!dry && !force) {
    // cron يُشغَّل في ساعتين UTC محتملتين؛ نرسل فقط عندما تكون ساعة القاهرة هي المطلوبة
    if (now.hour !== slot.hour) return reply({ skipped: "not the scheduled hour in Cairo", cairoHour: now.hour });
    // منع التكرار في نفس اليوم
    const { data: ran, error: ranError } = await db.from("push_reminder_runs")
      .select("id").eq("reminder_key", slot.key).eq("local_date", now.date).limit(1);
    if (ranError) return reply({ error: ranError.message }, 500);
    if (ran?.length) return reply({ skipped: "already sent today" });
    const { error: insError } = await db.from("push_reminder_runs").insert({ reminder_key: slot.key, local_date: now.date });
    if (insError) return reply({ error: insError.message }, 500);
  }

  const pub = Deno.env.get("VAPID_PUBLIC_KEY"), priv = Deno.env.get("VAPID_PRIVATE_KEY");
  if (!pub || !priv) return reply({ error: "VAPID secrets missing" }, 500);
  let subject = Deno.env.get("VAPID_SUBJECT") || "mailto:admin@example.com";
  if (!/^(mailto:|https:)/.test(subject)) subject = "mailto:" + subject;
  webpush.setVapidDetails(subject, pub, priv);

  const subs: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("push_subscriptions")
      .select("user_id, endpoint, p256dh, auth").order("endpoint").range(from, from + 999);
    if (error) return reply({ error: error.message }, 500);
    subs.push(...data);
    if (data.length < 1000) break;
  }
  const { data: bans, error: banError } = await db.from("banned_users").select("user_id");
  if (banError) return reply({ error: banError.message }, 500);
  const banned = new Set((bans ?? []).map((b: any) => b.user_id));
  const targets = subs.filter((s) => !banned.has(s.user_id));
  if (dry) return reply({ dry: true, ok: true, slot: slotName, cairo: now, targets: targets.length });

  const payload = JSON.stringify({ title: TITLE, body: slot.body, url: "./", tag: slot.key, ts: Date.now() });
  let sent = 0, failed = 0, removed = 0;
  for (let i = 0; i < targets.length; i += 50) {
    await Promise.all(targets.slice(i, i + 50).map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload,
          { TTL: 3600, urgency: "high", topic: slot.key, timeout: 15000 },
        );
        sent++;
      } catch (e: any) {
        if (e?.statusCode === 404 || e?.statusCode === 410) {
          await db.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
          removed++;
        } else {
          failed++;
          console.error("push failed", e?.statusCode, e?.body || e?.message);
        }
      }
    }));
  }
  return reply({ slot: slotName, total: targets.length, sent, failed, removed });
});
