/**
 * Tests for lib/messages (contact thread, reply, inbound poll, text
 * clean-up). node:test with a fake container (in-memory module service,
 * fake notification + user modules) and a fake Resend API (global fetch).
 * Run like lib/marketing/__tests__: esbuild-bundle with
 * `@medusajs/framework/utils` aliased to a stub exporting Modules and
 * ContainerRegistrationKeys, then `node --test` the bundle.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import { createContactThread } from "../threads"
import { sendReply, ReplyError } from "../reply"
import { pollInbound, inboundState } from "../inbound"
import { htmlToText, parseAddress, stripQuoted } from "../text"
import { cleanPersonal, personalFor, signatureText } from "../signature"

/* ---------- fakes ---------- */
let seq = 0
function makeStore() {
  const threads: any[] = []
  const messages: any[] = []
  const match = (row: any, f: any) => Object.entries(f).every(([k, v]) => Array.isArray(v) ? v.includes(row[k]) : row[k] === v)
  const order = (rows: any[], cfg: any) => {
    const o = cfg?.order ? Object.entries(cfg.order)[0] : null
    const out = [...rows]
    if (o) out.sort((a, b) => (a[o[0] as string] < b[o[0] as string] ? -1 : 1) * (o[1] === "DESC" ? -1 : 1))
    return out.slice(0, cfg?.take ?? out.length)
  }
  const svc = {
    threads, messages,
    async createMessageThreads(d: any) { const r = { id: `mthr_${++seq}`, created_at: new Date(Date.now() + seq).toISOString(), ...d }; threads.push(r); return { ...r } },
    async listMessageThreads(f: any, c: any) { return order(threads.filter((r) => match(r, f)), c).map((r) => ({ ...r })) },
    async updateMessageThreads(d: any) { const r = threads.find((t) => t.id === d.id); Object.assign(r, d); return { ...r } },
    async createMessages(d: any) {
      if (d.provider_id && messages.some((m) => m.provider_id === d.provider_id)) throw new Error("duplicate key value violates unique constraint")
      const r = { id: `msg_${++seq}`, created_at: new Date(Date.now() + seq).toISOString(), body_full: null, error: null, provider_id: null, ...d }
      messages.push(r); return { ...r }
    },
    async listMessages(f: any, c: any) { return order(messages.filter((r) => match(r, f)), c).map((r) => ({ ...r })) },
    async updateMessages(d: any) { const r = messages.find((m) => m.id === d.id); Object.assign(r, d); return { ...r } },
  }
  return svc
}

let store: ReturnType<typeof makeStore>
let sent: any[]
let bell: any[]
let failNext = false
function container() {
  return {
    resolve(key: string) {
      if (key === "mbs_messages") return store
      if (key === "notification") return {
        async createNotifications(list: any[]) {
          for (const n of list) {
            if (n.channel === "feed") { bell.push(n); continue }
            if (failNext) { failNext = false; throw new Error("Resend rejected: validation_error") }
            sent.push(n)
          }
          return list.map((_, i) => ({ id: `noti_${i}`, external_id: `re_${++seq}`, status: "success" }))
        },
      }
      if (key === "user") return { async retrieveUser() { return { first_name: "Sam", last_name: "Momin", metadata: { mbs_signature: { title: "Wholesale Manager" } } } } }
      if (key === "mbsSettingsModuleService") return { async getSetting() { return { support_email: "wholesale@hempmbs.com", support_phone: "1-888-618-0533" } } }
      if (key === "logger") return { warn() {}, info() {} }
      throw new Error(`unexpected resolve ${key}`)
    },
  }
}
const log = { info() {}, warn() {} }

/* Fake Resend receiving API. */
let received: any[]
;(globalThis as any).fetch = async (url: string) => {
  const u = new URL(url)
  const ok = (j: unknown) => ({ ok: true, status: 200, json: async () => j })
  if (u.pathname === "/emails/receiving") return ok({ data: [...received].reverse().map(({ text, html, ...meta }) => meta) })
  const id = u.pathname.split("/").pop()
  const e = received.find((r) => r.id === id)
  return e ? ok(e) : { ok: false, status: 404, json: async () => ({ name: "not_found", message: "nope" }) }
}

beforeEach(() => {
  store = makeStore(); sent = []; bell = []; received = []; failNext = false
  process.env.RESEND_API_KEY = "re_test"
  process.env.RESEND_FROM_EMAIL = "Mind Body Spirit <orders@hempmbs.com>"
  delete process.env.MESSAGES_REPLY_DOMAIN
})

const contact = () => createContactThread(container(), {
  name: "Jordan Lee", email: "Jordan@Greenline.example", phone: null, company: "Greenline",
  subject: "Wholesale inquiry", message: "Can you send pricing sheets for our two stores?",
})

describe("contact thread", () => {
  it("stores the thread and its first message", async () => {
    const t = await contact()
    assert.equal(t.email, "jordan@greenline.example")
    assert.match(t.reply_token, /^[a-z0-9]{20}$/)
    assert.equal(store.messages.length, 1)
    assert.equal(store.messages[0].direction, "in")
    assert.equal(t.unread, true)
  })
})

describe("reply", () => {
  it("emails the reply with the thread's reply-to and marks the thread read", async () => {
    const t = await contact()
    const { message } = await sendReply(container(), { threadId: t.id, body: "  Hi Jordan,\r\n\r\nSending it now.  ", userId: "user_1" })
    assert.equal(message.status, "sent")
    assert.equal(message.body, "Hi Jordan,\n\nSending it now.")
    assert.equal(sent.length, 1)
    const n = sent[0]
    assert.equal(n.to, "jordan@greenline.example")
    assert.equal(n.template, "message-reply")
    assert.equal(n.from, "Mind Body Spirit <wholesale@hempmbs.com>")
    assert.equal(n.data.emailOptions.replyTo, `Mind Body Spirit <t-${t.reply_token}@reply.hempmbs.com>`)
    assert.equal(n.data.emailOptions.subject, "Re: Wholesale inquiry")
    assert.equal(n.data.signature.name, "Sam Momin")
    assert.equal(n.data.signature.title, "Wholesale Manager")
    assert.equal(n.data.signature.signoff, "Thanks,")
    assert.equal(n.data.signature.company.phone, "1-888-618-0533")
    assert.match(n.data.emailOptions.text, /Sending it now\.\n\nThanks,\n\nSam Momin\nWholesale Manager\n\nMind Body Spirit · Stafford, TX\n1-888-618-0533 · hempmbs\.com\nwholesale@hempmbs\.com\nApply for wholesale: https:\/\/www\.hempmbs\.com\/apply/)
    assert.match(n.data.emailOptions.text, /> Can you send pricing sheets/)
    const th = store.threads[0]
    assert.equal(th.unread, false)
    assert.equal(th.last_direction, "out")
    assert.equal(th.message_count, 2)
  })

  it("keeps a failed send as failed, and a retry sends it", async () => {
    const t = await contact()
    failNext = true
    const { message } = await sendReply(container(), { threadId: t.id, body: "Hello", userId: null })
    assert.equal(message.status, "failed")
    assert.match(message.error!, /validation_error/)
    assert.equal(store.threads[0].message_count, 1, "a failed reply doesn't move the thread on")
    const again = await sendReply(container(), { threadId: t.id, retryId: message.id, userId: null })
    assert.equal(again.message.status, "sent")
    assert.equal(store.messages.filter((m) => m.direction === "out").length, 1, "retry reuses the row")
    await assert.rejects(sendReply(container(), { threadId: t.id, retryId: message.id, userId: null }), ReplyError)
  })

  it("refuses an empty reply and an unknown thread", async () => {
    const t = await contact()
    await assert.rejects(sendReply(container(), { threadId: t.id, body: "  \n ", userId: null }), /Write a reply/)
    await assert.rejects(sendReply(container(), { threadId: "mthr_nope", body: "x", userId: null }), /not found/)
  })
})

describe("inbound", () => {
  it("stores an answer once, trims the quote, reopens and alerts", async () => {
    const t = await contact()
    await store.updateMessageThreads({ id: t.id, status: "closed", unread: false })
    received.push({
      id: "rcv_1", from: "Jordan Lee <jordan@greenline.example>", to: [`Mind Body Spirit <t-${t.reply_token}@reply.hempmbs.com>`],
      subject: "Re: Wholesale inquiry", created_at: "2026-12-12T15:00:00Z",
      text: "Thanks! We'd like 4 QPs.\n\nOn Fri, Dec 12, 2026 at 9:04 AM Mind Body Spirit <\nt-abc@reply.hempmbs.com> wrote:\n> Sending it now.",
      attachments: [{ filename: "permit.pdf", content_type: "application/pdf", size: 1200 }],
    })
    received.push({ id: "rcv_2", from: "spam@x.com", to: ["hello@reply.hempmbs.com"], text: "buy" })
    assert.equal(await pollInbound(container(), log), 1)
    assert.equal(await pollInbound(container(), log), 0, "second pass stores nothing")
    const m = store.messages.find((x) => x.provider_id === "rcv_1")!
    assert.equal(m.body, "Thanks! We'd like 4 QPs.")
    assert.match(m.body_full, /wrote:/)
    assert.equal(m.attachments[0].filename, "permit.pdf")
    const th = store.threads[0]
    assert.equal(th.status, "open")
    assert.equal(th.unread, true)
    assert.equal(th.preview, "Thanks! We'd like 4 QPs.")
    assert.equal(bell.length, 1)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].to, "wholesale@hempmbs.com")
    assert.equal(sent[0].data.kind, "reply")
    assert.match(sent[0].data.adminUrl, /\/app\/messages\?thread=mthr_/)
    assert.equal(inboundState.lastError, null)
  })

  it("ignores a made-up token", async () => {
    await contact()
    received.push({ id: "rcv_3", from: "x@y.com", to: ["t-aaaaaaaaaaaaaaaaaaaa@reply.hempmbs.com"], text: "hi" })
    assert.equal(await pollInbound(container(), log), 0)
    assert.equal(store.messages.length, 1)
  })

  it("uses the html part when there's no text", async () => {
    const t = await contact()
    received.push({ id: "rcv_4", from: "jordan@greenline.example", to: [`t-${t.reply_token}@reply.hempmbs.com`], html: "<div>Yes&nbsp;please<br>Jordan</div><script>alert(1)</script>" })
    await pollInbound(container(), log)
    assert.equal(store.messages.at(-1)!.body, "Yes please\nJordan")
  })
})

describe("text", () => {
  it("strips Outlook history and keeps a reply that is only a quote", () => {
    assert.equal(stripQuoted("Sounds good\n\nFrom: MBS <t-x@reply.hempmbs.com>\nSent: Friday\nSubject: Re"), "Sounds good")
    assert.equal(stripQuoted("Ok\n-----Original Message-----\nold"), "Ok")
    assert.equal(stripQuoted("> only quoted"), "> only quoted")
  })
  it("parses addresses", () => {
    assert.deepEqual(parseAddress(`"Lee, Jordan" <Jordan@X.com>`), { email: "jordan@x.com", name: "Lee, Jordan" })
    assert.deepEqual(parseAddress("a@b.co"), { email: "a@b.co", name: null })
  })
  it("html to text", () => {
    assert.equal(htmlToText("<p>a &amp; b</p><p>c</p>"), "a & b\nc")
  })
})

import { parseContactNotice } from "../import"
describe("bell import", () => {
  it("reads a notice with company and phone", () => {
    const p = parseContactNotice("New contact: Order help", "Jo Lee <Jo@X.com>\nGreenline\n+1 (832) 555-0123\n\nWhere is my order?")
    assert.deepEqual(p, { subject: "Order help", name: "Jo Lee", email: "jo@x.com", company: "Greenline", phone: "+1 (832) 555-0123", message: "Where is my order?", truncated: false })
  })
  it("reads a bare notice and flags a cut message", () => {
    const p = parseContactNotice("New contact: Other", `Jo <jo@x.com>\n\n${"a".repeat(300)}…`)!
    assert.equal(p.company, null); assert.equal(p.phone, null); assert.equal(p.truncated, true)
    assert.equal(parseContactNotice("New contact: Other", "garbage"), null)
  })
})

describe("signature", () => {
  it("keeps typed lines on one line and within limits", () => {
    const p = cleanPersonal({ name: "Sam\nMomin", title: "x".repeat(200), phone: 42, junk: "no" })
    assert.equal(p.name, "Sam Momin")
    assert.equal(p.title!.length, 80)
    assert.equal(p.phone, "42")
    assert.equal("junk" in p, false)
    assert.equal("signoff" in p, false)
  })
  it("falls back to the account name and the default sign-off", () => {
    const p = personalFor({ first_name: "Sam", last_name: "Momin", metadata: { mbs_signature: { name: "", signoff: "" } } })
    assert.equal(p.name, "Sam Momin")
    assert.equal(p.signoff, "")
    assert.equal(personalFor({ first_name: "Ana" }).signoff, "Thanks,")
  })
  it("text version skips blank personal lines and signs for the team without a name", () => {
    const company = { company: "Mind Body Spirit", location: "Stafford, TX", phone: null, email: "w@x.com", website: "hempmbs.com", websiteUrl: "https://www.hempmbs.com", applyUrl: "https://www.hempmbs.com/apply" }
    const t = signatureText({ signoff: "", name: "", title: "", phone: "", company })
    assert.equal(t, "The Mind Body Spirit team\n\nMind Body Spirit · Stafford, TX\nhempmbs.com\nw@x.com\nApply for wholesale: https://www.hempmbs.com/apply")
  })
})
