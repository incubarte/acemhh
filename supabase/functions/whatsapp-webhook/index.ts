// WhatsApp Cloud API webhook.
//
// Single-response bot: any inbound message gets one reply built from the
// sender's identity (resolved by phone) — players see their recent payment and
// attendance status, admins get a magic link into the dashboard, unknown
// numbers get a shrug. No menu, no flows, no conversation state.
//
// Required env vars (supabase/functions/.env):
//   WHATSAPP_APP_SECRET      - Meta app secret, used to verify X-Hub-Signature-256
//   WHATSAPP_VERIFY_TOKEN    - arbitrary string, echoed during the GET handshake
//   WHATSAPP_ACCESS_TOKEN    - System User permanent token (not the 24h dev token)
//   WHATSAPP_PHONE_NUMBER_ID - from the WhatsApp > API Setup panel
//   WHATSAPP_GRAPH_VERSION   - optional, defaults to GraphVersionDefault below

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import {
    activeMonths,
    buildPlayerSection,
    computeLedger,
    currentMonthBA,
    fetchMonthStatuses,
    fetchPrices,
    fetchTrainingSlots,
    periodActiveMonths,
    trainingsFor,
} from "./status.ts";
import {
    clubIsAnswering,
    conversationSeparator,
    inboundPost,
    type InboxSender,
    keepsOutOfInbox,
    receiptPost,
    reminderPost,
    startsNewConversation,
} from "./inbox.ts";
import { deliverToTopic, ensureTopic, findTopic, type InboxConfig, inboxConfig, postToTopic } from "./topics.ts";
import {
    type InboundMedia,
    type InboundReaction,
    mediaCaption,
    mediaOf,
    reactionOf,
    reactionPost,
    type ReactionTarget,
    sharedText,
    TelegramUploadLimit,
    uploadFor,
    uploadName,
} from "./media.ts";
import { telegramUpload } from "../_lib/telegram.ts";
import { applyStatus } from "./marks.ts";
import { renderReminder } from "../_shared/reminderTemplate.ts";
import { renderReceipt } from "../_shared/receiptTemplate.ts";
import { CustomerWindowMs, downloadWhatsappMedia } from "../_lib/whatsapp.ts";
import { canLogIn } from "./access.ts";

const GraphVersionDefault = "v23.0";

// WhatsApp rejects the whole message if the body exceeds this, so we truncate
// rather than risk a 400.
const LimitTextBody = 4096;

const supabaseAdmin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// ////////////////////////////////////
// TYPES
// ////////////////////////////////////

type Incoming = {
    waId: string;
    messageId: string;
    profileName: string | null;
    /** Body of a plain text message, trimmed. */
    text: string | null;
    /** id payload of an interactive button or list reply — WhatsApp's callback_data. */
    replyId: string | null;
    /** WhatsApp message type: "text", "audio", "image", "button", … */
    kind: string;
    /** The file of an image, audio, video, document or sticker. */
    media: InboundMedia | null;
    /** A reaction: which message, and the emoji. */
    reaction: InboundReaction | null;
    /** A shared location or contact card, as text. */
    shared: string | null;
};

/** A dashboard admin, resolved from the sender's phone. id is the users.id uuid. */
type Admin = {
    id: string;
    first_name: string;
    groups: string[] | null;
};

/** A player linked to the sender's phone, with how the phone relates to them. */
type PlayerLink = {
    id: string;
    name: string;
    last_name: string;
    categories: string[];
    invitee: boolean;
    goalkeeper: boolean;
    /** 0-100; at 100 the player pays nothing and only attendance is reported. */
    scholarship: number;
    /** 1 = first or only sibling; 2, 3, 4 get the prepaid sibling discount. */
    siblingRank: number;
    /** "self" when it is the player's own phone, "guardian" when it is their tutor's. */
    relation: "self" | "guardian";
};

// ////////////////////////////////////
// SERVER
// ////////////////////////////////////

Deno.serve(async (req: Request) => {
    const url = new URL(req.url);

    // Meta's subscription handshake.
    if (req.method === "GET") {
        const mode = url.searchParams.get("hub.mode");
        const token = url.searchParams.get("hub.verify_token");
        const challenge = url.searchParams.get("hub.challenge");
        const expected = Deno.env.get("WHATSAPP_VERIFY_TOKEN");

        if (!expected) {
            console.error("WHATSAPP_VERIFY_TOKEN not configured");
            return new Response("Server not configured", { status: 500 });
        }
        if (mode === "subscribe" && token === expected && challenge) {
            return new Response(challenge, { status: 200 });
        }
        return new Response("Forbidden", { status: 403 });
    }

    if (req.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405 });
    }

    const appSecret = Deno.env.get("WHATSAPP_APP_SECRET");
    if (!appSecret) {
        console.error("WHATSAPP_APP_SECRET not configured");
        return new Response("Server not configured", { status: 500 });
    }

    // The signature covers the raw bytes, so read the body as text before parsing.
    const raw = await req.text();
    const signature = req.headers.get("x-hub-signature-256");
    if (!await isValidSignature(raw, signature, appSecret)) {
        console.error("Rejected webhook with invalid signature");
        return new Response("Unauthorized", { status: 401 });
    }

    let payload: unknown;
    try {
        payload = JSON.parse(raw);
    } catch {
        return new Response("Bad Request", { status: 400 });
    }

    // Meta retries anything that isn't a prompt 2xx, so acknowledge first and do the
    // work after the response is sent.
    waitUntil(processPayload(payload).catch((e) => console.error("Processing failed:", e)));

    return new Response("OK", { status: 200 });
});

function waitUntil(promise: Promise<unknown>) {
    const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } })
        .EdgeRuntime;
    if (runtime?.waitUntil) {
        runtime.waitUntil(promise);
    } else {
        // Local `deno run` has no EdgeRuntime; the promise still resolves.
        promise.catch((e) => console.error(e));
    }
}

// ////////////////////////////////////
// SIGNATURE
// ////////////////////////////////////

async function isValidSignature(
    raw: string,
    header: string | null,
    secret: string,
): Promise<boolean> {
    if (!header?.startsWith("sha256=")) return false;
    const received = header.slice("sha256=".length);
    const expected = await hmacSha256Hex(secret, raw);
    return timingSafeEqualHex(received, expected);
}

async function sha256Hex(payload: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
    return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
    return Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
}

// ////////////////////////////////////
// WEBHOOK PARSING
// ////////////////////////////////////

// deno-lint-ignore no-explicit-any
async function processPayload(payload: any) {
    const entries = payload?.entry ?? [];
    for (const entry of entries) {
        for (const change of entry?.changes ?? []) {
            const value = change?.value;
            if (!value) continue;

            // Delivery/read receipts and errors arrive on the same webhook. We only
            // care about inbound messages here.
            if (value.statuses) {
                const cfg = inboxConfig();
                for (const status of value.statuses) {
                    if (status?.errors?.length) {
                        console.error("Message status error:", JSON.stringify(status.errors));
                    }
                    // What the club sent from a topic gets its tick there.
                    if (cfg) {
                        await applyStatus(supabaseAdmin, cfg.token, status)
                            .catch((e) => console.error("Status mark failed:", e));
                    }
                }
            }

            const contacts = value.contacts ?? [];
            for (const message of value.messages ?? []) {
                const incoming = toIncoming(message, contacts);
                if (!incoming) continue;

                if (!await claimMessage(incoming)) {
                    console.log(`Skipping already-processed message ${incoming.messageId}`);
                    continue;
                }

                try {
                    await handleIncoming(incoming);
                } catch (e) {
                    console.error(`Handler failed for ${incoming.messageId}:`, e);
                    await sendText(
                        incoming.waId,
                        "Ocurrió un error procesando tu mensaje. Escribí *menu* para volver a empezar.",
                    ).catch(() => {});
                }
            }
        }
    }
}

// deno-lint-ignore no-explicit-any
function toIncoming(message: any, contacts: any[]): Incoming | null {
    const waId = message?.from;
    const messageId = message?.id;
    if (!waId || !messageId) return null;

    const profileName = contacts.find((c) => c?.wa_id === waId)?.profile?.name ?? null;

    let text: string | null = null;
    let replyId: string | null = null;

    if (message.type === "text") {
        text = (message.text?.body ?? "").trim() || null;
    } else if (message.type === "interactive") {
        const interactive = message.interactive;
        replyId = interactive?.button_reply?.id ?? interactive?.list_reply?.id ?? null;
    } else if (message.type === "button") {
        // Reply from a template quick-reply button.
        replyId = message.button?.payload ?? null;
        text = message.button?.text ?? null;
    }

    return {
        waId,
        messageId,
        profileName,
        text,
        replyId,
        kind: String(message.type ?? "unknown"),
        media: mediaOf(message),
        reaction: reactionOf(message),
        shared: sharedText(message),
    };
}

/** Returns false if this message id was already handled. */
async function claimMessage(incoming: Incoming): Promise<boolean> {
    const { error } = await supabaseAdmin
        .from("whatsapp_processed_messages")
        .insert({ message_id: incoming.messageId, wa_id: incoming.waId });

    if (!error) return true;
    if (error.code === "23505") return false; // unique_violation — a redelivery

    // Don't drop the message because bookkeeping failed.
    console.error("Dedup insert failed, processing anyway:", error);
    return true;
}

// ////////////////////////////////////
// SENDER IDENTITY
// ////////////////////////////////////

// wa_id arrives in a Meta-signed webhook, so matching it against the curated
// users.phone column identifies the sender as strongly as their Telegram login.
async function lookupAdmin(waId: string): Promise<Admin | null> {
    const { data, error } = await supabaseAdmin
        .from("users")
        .select("id,first_name,groups")
        .eq("phone", waId)
        .maybeSingle();

    if (error) {
        console.error("Admin lookup failed:", error);
        return null;
    }
    return data;
}

async function lookupPlayers(waId: string): Promise<PlayerLink[]> {
    // waId is all digits (Meta strips the +), so it is safe inside the filter.
    const { data, error } = await supabaseAdmin
        .from("players")
        .select("id,name,last_name,categories,invitee,player_type,scholarship,sibling_rank,phone,guardian_phone")
        .or(`phone.eq.${waId},guardian_phone.eq.${waId}`);

    if (error) {
        console.error("Player lookup failed:", error);
        return [];
    }

    return (data ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        last_name: p.last_name,
        categories: p.categories,
        invitee: p.invitee,
        goalkeeper: p.player_type === "goalkeeper",
        scholarship: p.scholarship ?? 0,
        siblingRank: p.sibling_rank ?? 1,
        relation: p.phone === waId ? "self" as const : "guardian" as const,
    }));
}

const LoginTokenTtlMinutes = 15;

// Dashboard access for admins without Telegram: the wa_id in a Meta-signed
// webhook proves who is talking, so a short-lived single-use token can carry
// that identity to the dashboard, which exchanges it for a session cookie.
// Returns the login line for the reply, or null when minting failed (the rest
// of the reply is still useful on its own).
async function mintLoginSection(admin: Admin): Promise<string | null> {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const token = Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

    const { error } = await supabaseAdmin
        .from("whatsapp_login_tokens")
        .insert({
            token_hash: await sha256Hex(token),
            user_id: admin.id,
            expires_at: new Date(Date.now() + LoginTokenTtlMinutes * 60 * 1000).toISOString(),
        });

    if (error) {
        console.error("Login token insert failed:", error);
        return null;
    }

    const base = Deno.env.get("DASHBOARD_URL") ?? "https://acemhh-delta.vercel.app";
    return `🔑 Entrá al dashboard con este link (un solo uso, vale ${LoginTokenTtlMinutes} minutos):\n${base}/api/auth/whatsapp?token=${token}`;
}

// ////////////////////////////////////
// REPLY
// ////////////////////////////////////

// Whatever the message says, the reply is the same: a status tailored to who
// is talking. Players get their recent payment/attendance record, guardians
// get one section per player in their care, admins get a dashboard login
// link, unknown numbers get a shrug.
async function handleIncoming(incoming: Incoming) {
    const [admin, players] = await Promise.all([
        lookupAdmin(incoming.waId),
        lookupPlayers(incoming.waId),
    ]);
    const self = players.find((p) => p.relation === "self") ?? null;

    // A reaction is not a question: it goes to the topic, and gets no reply.
    if (incoming.reaction) {
        await forwardToInbox(incoming, players);
        return;
    }

    // "//" keeps the message out of the group — an admin asking for their
    // login link, say. It gets the usual reply, whatever the topic is doing.
    const { forwarded, clubAnswering } = keepsOutOfInbox(incoming.text)
        ? { forwarded: false, clubAnswering: false }
        : await forwardToInbox(incoming, players);
    const forwardedLine = "Le pasamos tu mensaje al club.";

    // Somebody from the club is talking to them in the topic: the automatic
    // status would interrupt the conversation, every single message.
    if (clubAnswering) return;

    if (!admin && players.length === 0) {
        await sendText(incoming.waId, forwarded ? `Hola! Te conozco?\n\n${forwardedLine}` : "Hola! Te conozco?");
        return;
    }

    // Names come from our own tables, never from the sender-controlled
    // WhatsApp profile name. A pure guardian has no name of their own here.
    const name = admin?.first_name ?? self?.name ?? null;
    const sections: string[] = [name ? `Hola ${name}!` : "Hola!"];

    // Agenda and tariffs live in the database (training_sessions, prices). The
    // ledger runs over the semester: debt accumulates, and last month's
    // bonified sessions apply to the current one; the reply displays the last
    // three months plus the balance lines.
    const slots = players.length > 0 ? await fetchTrainingSlots(supabaseAdmin) : [];
    const months = periodActiveMonths(currentMonthBA(), activeMonths(slots));
    if (months.length > 0) {
        const prices = await fetchPrices(supabaseAdmin);
        const reportFor = async (player: PlayerLink): Promise<string | null> => {
            // The ledger prices each month from the agenda itself: how many
            // sessions each slot held, what the player attended of them, and
            // what they paid at which slot.
            const billing = {
                goalkeeper: player.goalkeeper,
                invitee: player.invitee,
                categories: player.categories,
                scholarship: player.scholarship,
                siblingRank: player.siblingRank,
            };
            const statuses = await fetchMonthStatuses(
                supabaseAdmin,
                player.id,
                months,
                prices,
                slots,
                billing,
            );
            const ledger = computeLedger(statuses, prices, billing);
            const isSelf = player.relation === "self";
            return buildPlayerSection(
                ledger,
                isSelf
                    ? "Registro de tus pagos en los últimos meses:"
                    : `Registro de pagos de ${player.name}:`,
                { voice: isSelf ? "vos" : "el", fullScholarship: player.scholarship === 100 },
            );
        };

        const ordered = [
            ...(self ? [self] : []),
            ...players.filter((p) => p.relation === "guardian"),
        ];
        const reports = await Promise.all(ordered.map(reportFor));
        sections.push(...reports.filter((r): r is string => r !== null));
    }

    if (admin && canLogIn(admin.groups)) {
        const loginSection = await mintLoginSection(admin);
        if (loginSection) sections.push(loginSection);
    }

    if (forwarded) sections.push(forwardedLine);

    await sendText(incoming.waId, sections.join("\n\n"));
}

// ////////////////////////////////////
// INBOX
// ////////////////////////////////////

type InboxOutcome = {
    /** The message reached the group. */
    forwarded: boolean;
    /** The club wrote in the topic within the window. */
    clubAnswering: boolean;
};

/**
 * Hands the message to the number's topic in the club's Telegram group,
 * opening, reopening or reusing it. Reminders and receipts the person got and the topic has
 * not shown yet go first, so the reply reads in context. Never throws: the
 * sender still gets their reply when the group is unreachable.
 */
async function forwardToInbox(
    incoming: Incoming,
    players: PlayerLink[],
): Promise<InboxOutcome> {
    const cfg = inboxConfig();
    if (!cfg) {
        console.error("TELEGRAM_BOT_TOKEN or WHATSAPP_INBOX_TELEGRAM_CHAT_ID not configured: message not forwarded");
        return { forwarded: false, clubAnswering: false };
    }

    let clubAnswering = false;
    try {
        const now = new Date();
        const known = await findTopic(supabaseAdmin, incoming.waId);
        clubAnswering = clubIsAnswering(known?.last_club_at ?? null, now, CustomerWindowMs);

        // What the club sent this number and the topic has not shown yet —
        // reminders and payment receipts — oldest first.
        const unshown = (table: "whatsapp_reminders" | "whatsapp_receipts") =>
            supabaseAdmin.from(table)
                .select("id,created_at,params,wamid")
                .eq("wa_id", incoming.waId)
                .eq("status", "sent")
                .is("shown_in_topic_at", null);
        const [reminderRows, receiptRows] = await Promise.all([
            unshown("whatsapp_reminders"),
            unshown("whatsapp_receipts"),
        ]);
        if (reminderRows.error) console.error("Inbox reminder lookup failed:", reminderRows.error);
        if (receiptRows.error) console.error("Inbox receipt lookup failed:", receiptRows.error);
        const sentByClub = [
            ...(reminderRows.data ?? []).map((r) => ({ ...r, table: "whatsapp_reminders" as const })),
            ...(receiptRows.data ?? []).map((r) => ({ ...r, table: "whatsapp_receipts" as const })),
        ].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));

        const self = players.find((p) => p.relation === "self");
        const sender: InboxSender = self
            ? { kind: "player", name: self.name, lastName: self.last_name }
            : players.length > 0
            ? { kind: "guardian", of: players.map((p) => ({ name: p.name, lastName: p.last_name })) }
            : { kind: "unknown" };

        let thread = await ensureTopic(supabaseAdmin, cfg, incoming.waId, sender, known);
        const post = async (text: string, replyTo: number | null = null) => {
            const posted = await postToTopic(supabaseAdmin, cfg, incoming.waId, sender, thread, text, replyTo);
            thread = posted.thread;
            return posted.messageId;
        };

        if (known && startsNewConversation(known.last_inbound_at, known.last_club_at, now, CustomerWindowMs)) {
            await post(conversationSeparator(todayInBA(now)));
        }
        for (const r of sentByClub) {
            const params = Array.isArray(r.params) ? r.params.map(String) : [];
            const day = todayInBA(new Date(String(r.created_at)));
            const shownAs = await post(
                r.table === "whatsapp_reminders"
                    ? reminderPost(day, renderReminder(params))
                    : receiptPost(day, renderReceipt(params)),
            );
            // A reaction to it on the phone answers it here.
            if (r.wamid) await recordPost(cfg, String(r.wamid), thread, shownAs);
            const marked = await supabaseAdmin.from(r.table)
                .update({ shown_in_topic_at: now.toISOString() })
                .eq("id", r.id);
            if (marked.error) console.error("Inbox mark failed:", marked.error);
        }
        if (incoming.reaction) {
            const target = await reactionTarget(cfg, incoming.reaction.messageId, thread);
            await post(
                reactionPost(incoming.reaction, target.kind === "reply" ? { kind: "topic" } : target),
                target.kind === "reply" ? target.messageId : null,
            );
            // Not touching last_inbound_at: whether a reaction opens Meta's
            // 24h window is not documented, and a refused reply is worse.
            return { forwarded: true, clubAnswering };
        }

        let messageId: number | null;
        if (incoming.media) {
            const posted = await postMedia(cfg, incoming.waId, sender, thread, incoming.media);
            thread = posted.thread;
            messageId = posted.messageId;
        } else {
            messageId = await post(incoming.shared ? `📩 ${incoming.shared}` : inboundPost(incoming.kind, incoming.text));
        }
        await recordPost(cfg, incoming.messageId, thread, messageId);

        const touched = await supabaseAdmin.from("whatsapp_inbox_topics")
            .update({ last_inbound_at: now.toISOString() })
            .eq("wa_id", incoming.waId);
        if (touched.error) console.error("Topic touch failed:", touched.error);
        return { forwarded: true, clubAnswering };
    } catch (e) {
        console.error("Inbox forward failed:", e);
        return { forwarded: false, clubAnswering };
    }
}

/**
 * The file they sent, re-uploaded to the topic so it plays or shows there.
 * What Telegram refuses in its own kind goes again as a document; what cannot
 * be downloaded or is past Telegram's limit becomes a line saying so.
 */
async function postMedia(
    cfg: InboxConfig,
    waId: string,
    sender: InboxSender,
    thread: number,
    media: InboundMedia,
): Promise<{ thread: number; messageId: number | null }> {
    const file = await downloadWhatsappMedia(media.id, TelegramUploadLimit);
    if (!file.ok) {
        console.error(`Media ${media.id} not forwarded:`, file.error);
        const why = file.tooLarge ? "es demasiado grande para reenviar" : "no se pudo reenviar";
        const caption = media.caption ? `\n${media.caption}` : "";
        return postToTopic(supabaseAdmin, cfg, waId, sender, thread, `${inboundPost(media.kind, null, why)}${caption}`);
    }

    const name = uploadName(media);
    const upload = (method: string, field: string) => (t: number) =>
        telegramUpload<{ message_id: number }>(cfg.token, method, {
            chat_id: cfg.chatId,
            message_thread_id: t,
            caption: field === "sticker" ? null : mediaCaption(media),
        }, { field, blob: file.blob!, name });

    const { method, field } = uploadFor(media);
    try {
        return await deliverToTopic(supabaseAdmin, cfg, waId, sender, thread, upload(method, field));
    } catch (e) {
        if (method === "sendDocument") throw e;
        console.error(`${method} refused, sending as a document:`, e);
        return await deliverToTopic(supabaseAdmin, cfg, waId, sender, thread, upload("sendDocument", "document"));
    }
}

/** Remembers which topic message shows a WhatsApp message, for reactions. */
async function recordPost(cfg: InboxConfig, wamid: string, thread: number, messageId: number | null) {
    if (messageId === null) return;
    const recorded = await supabaseAdmin.from("whatsapp_inbox_posts").upsert({
        wamid,
        chat_id: cfg.chatId,
        thread_id: thread,
        message_id: messageId,
    });
    if (recorded.error) console.error("Inbox post record failed:", recorded.error);
}

/** Where a reaction goes: as a reply to its message when that is in the
 * topic, otherwise naming what it was on. */
async function reactionTarget(
    cfg: InboxConfig,
    wamid: string,
    thread: number,
): Promise<{ kind: "reply"; messageId: number } | Exclude<ReactionTarget, { kind: "topic" }>> {
    let shownBefore = false;
    for (const table of ["whatsapp_inbox_posts", "whatsapp_relay_marks"] as const) {
        const { data } = await supabaseAdmin.from(table)
            .select("chat_id,thread_id,message_id")
            .eq("wamid", wamid)
            .maybeSingle();
        if (data && data.chat_id === cfg.chatId && Number(data.thread_id) === thread) {
            return { kind: "reply", messageId: Number(data.message_id) };
        }
        // In a topic that is gone: somebody deleted it, or the inbox moved.
        if (data) shownBefore = true;
    }
    const [reminder, receipt] = await Promise.all([
        supabaseAdmin.from("whatsapp_reminders").select("sent_on").eq("wamid", wamid).maybeSingle(),
        supabaseAdmin.from("whatsapp_receipts").select("created_at").eq("wamid", wamid).maybeSingle(),
    ]);
    if (reminder.data) return { kind: "reminder", sentOn: String(reminder.data.sent_on) };
    if (receipt.data) return { kind: "receipt", sentOn: todayInBA(new Date(String(receipt.data.created_at))) };
    return { kind: shownBefore ? "earlier" : "other" };
}

function todayInBA(now: Date): string {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Argentina/Buenos_Aires",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(now);
}

// ////////////////////////////////////
// SENDING
// ////////////////////////////////////

// deno-lint-ignore no-explicit-any
async function sendMessage(payload: Record<string, any>) {
    const token = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
    const phoneNumberId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
    const version = (Deno.env.get("WHATSAPP_GRAPH_VERSION") ?? GraphVersionDefault).trim();

    if (!token || !phoneNumberId) {
        console.error("WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID not configured");
        return;
    }

    const res = await fetch(
        `https://graph.facebook.com/${version}/${phoneNumberId}/messages`,
        {
            method: "POST",
            headers: {
                "authorization": `Bearer ${token}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ messaging_product: "whatsapp", ...payload }),
        },
    );

    if (!res.ok) {
        console.error(`Send failed (${res.status}):`, await res.text().catch(() => ""));
    }
}

function truncate(value: string, max: number): string {
    return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function sendText(to: string, body: string) {
    return sendMessage({
        to,
        type: "text",
        text: { body: truncate(body, LimitTextBody), preview_url: false },
    });
}

/* To invoke locally:

  1. Run `supabase start`
  2. Simulate an inbound text message (signature check runs against WHATSAPP_APP_SECRET):

  BODY='{"entry":[{"changes":[{"value":{"contacts":[{"wa_id":"5491100000000","profile":{"name":"Test"}}],"messages":[{"from":"5491100000000","id":"wamid.test1","type":"text","text":{"body":"hola"}}]}}]}]}'
  SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WHATSAPP_APP_SECRET" | sed 's/^.* //')

  curl -i --location --request POST 'http://127.0.0.1:54321/functions/v1/whatsapp-webhook' \
    --header "x-hub-signature-256: sha256=$SIG" \
    --header 'Content-Type: application/json' \
    --data "$BODY"

*/
