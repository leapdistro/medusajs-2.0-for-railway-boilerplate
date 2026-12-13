import { defineRouteConfig } from "@medusajs/admin-sdk"
import { Badge, Button, Container, Drawer, Heading, Input, Label, Text, Textarea, toast } from "@medusajs/ui"
import { useCallback, useEffect, useRef, useState } from "react"

/**
 * Admin → Messages: contact-form conversations. Reply here and the person
 * gets an email from wholesale@hempmbs.com; their answer comes back into
 * the same conversation within about a minute (lib/messages/inbound.ts).
 * Received email is shown as plain text only.
 */

type Thread = {
  id: string
  source: string
  email: string
  name: string
  company: string | null
  phone: string | null
  subject: string
  status: "open" | "closed"
  unread: boolean
  last_message_at: string
  last_direction: "in" | "out"
  preview: string
  message_count: number
  created_at: string
}

type Message = {
  id: string
  direction: "in" | "out"
  body: string
  body_full: string | null
  from_email: string | null
  from_name: string | null
  sent_by: string | null
  status: "received" | "sending" | "sent" | "failed"
  error: string | null
  attachments: Array<{ filename: string; content_type?: string; size?: number }> | null
  created_at: string
}

type Setup = {
  canSend: boolean
  from: string
  replyDomain: string
  inbound: { lastRunAt: string | null; lastError: string | null; lastOkAt: string | null }
}

type Detail = {
  thread: Thread
  messages: Message[]
  customer: { id: string; name: string; company: string | null } | null
  admins: Record<string, string>
}

type Filter = "open" | "closed" | "all"

/* Two columns from 1024px; below that, the list or the open conversation. */
const LAYOUT_CSS = `
.mbs-msgs { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr); }
@media (min-width: 1024px) {
  .mbs-msgs { grid-template-columns: minmax(300px, 380px) minmax(0, 1fr); align-items: start; }
  .mbs-msgs-back { display: none; }
}
@media (max-width: 1023px) {
  .mbs-msgs[data-open="1"] .mbs-msgs-list { display: none; }
  .mbs-msgs[data-open="0"] .mbs-msgs-thread { display: none; }
}
`

async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body !== undefined ? "POST" : "GET",
    credentials: "include",
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(typeof json?.message === "string" ? json.message : `Request failed (${res.status})`)
  return json as T
}

const ChatIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z" />
    <path d="M8.5 10.5h7M8.5 13.5h4.5" />
  </svg>
)

const when = (iso: string) => {
  const d = new Date(iso)
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  if (sameDay) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  const sameYear = d.getFullYear() === now.getFullYear()
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) })
}
const fullWhen = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })

const threadFromUrl = () => new URLSearchParams(window.location.search).get("thread")
const setUrlThread = (id: string | null) => {
  const url = new URL(window.location.href)
  if (id) url.searchParams.set("thread", id)
  else url.searchParams.delete("thread")
  window.history.replaceState(null, "", url.toString())
}

const MessagesPage = () => {
  const [filter, setFilter] = useState<Filter>("open")
  const [q, setQ] = useState("")
  const [threads, setThreads] = useState<Thread[] | null>(null)
  const [counts, setCounts] = useState({ open: 0, unread: 0, closed: 0 })
  const [setup, setSetup] = useState<Setup | null>(null)
  const [selected, setSelected] = useState<string | null>(threadFromUrl)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)

  const loadList = useCallback(async () => {
    try {
      const params = new URLSearchParams({ status: filter })
      if (q.trim()) params.set("q", q.trim())
      const r = await api<{ threads: Thread[]; counts: typeof counts; setup: Setup }>(`/admin/mbs/messages?${params}`)
      setThreads(r.threads)
      setCounts(r.counts)
      setSetup(r.setup)
    } catch (e: any) {
      toast.error(e?.message ?? "Couldn't load messages")
      setThreads((t) => t ?? [])
    }
  }, [filter, q])

  const loadDetail = useCallback(async (id: string, quiet = false) => {
    if (!quiet) setLoadingDetail(true)
    try {
      const d = await api<Detail>(`/admin/mbs/messages/${id}`)
      setDetail(d)
      if (d.thread.unread) {
        await api(`/admin/mbs/messages/${id}`, { unread: false }).catch(() => null)
        setThreads((list) => list?.map((t) => (t.id === id ? { ...t, unread: false } : t)) ?? list)
        setCounts((c) => ({ ...c, unread: Math.max(0, c.unread - 1) }))
      }
    } catch (e: any) {
      if (!quiet) toast.error(e?.message ?? "Couldn't open the conversation")
    } finally {
      if (!quiet) setLoadingDetail(false)
    }
  }, [])

  /* List: on filter / search change (search waits for typing to pause). */
  useEffect(() => {
    const t = setTimeout(loadList, q ? 300 : 0)
    return () => clearTimeout(t)
  }, [loadList])

  useEffect(() => {
    setUrlThread(selected)
    if (selected) loadDetail(selected)
    else setDetail(null)
  }, [selected, loadDetail])

  /* New messages show up without a refresh. */
  useEffect(() => {
    const t = setInterval(() => {
      if (document.hidden) return
      loadList()
      if (selected) loadDetail(selected, true)
    }, 30_000)
    return () => clearInterval(t)
  }, [loadList, loadDetail, selected])

  const patchThread = async (id: string, body: { status?: "open" | "closed"; unread?: boolean }) => {
    try {
      const r = await api<{ thread: Thread }>(`/admin/mbs/messages/${id}`, body)
      setDetail((d) => (d && d.thread.id === id ? { ...d, thread: r.thread } : d))
      if (body.unread) setSelected(null)
      loadList()
      if (body.status) toast.success(body.status === "closed" ? "Conversation closed" : "Conversation reopened")
    } catch (e: any) {
      toast.error(e?.message ?? "Couldn't update the conversation")
    }
  }

  const inboundProblem = setup?.inbound.lastError ?? null

  return (
    <div className="flex flex-col gap-y-3">
      <Container className="px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <Heading level="h1">Messages</Heading>
            <Text size="small" className="text-ui-fg-subtle">
              Contact form conversations. Replies go out from {setup?.from.replace(/^.*<|>$/g, "") ?? "wholesale@hempmbs.com"}, and their answers come back here.
            </Text>
          </div>
          {counts.unread ? <Badge color="orange">{counts.unread} unread</Badge> : null}
        </div>
        {setup && !setup.canSend ? (
          <Text size="small" className="mt-3 text-ui-fg-error">
            Email sending isn't set up on this server, so replies can't be sent.
          </Text>
        ) : null}
        {inboundProblem ? (
          <Text size="small" className="mt-3 text-ui-fg-error">
            Answers can't be picked up right now ({inboundProblem}). Replies still send; answers arrive once this is fixed.
          </Text>
        ) : null}
      </Container>

      {/* Layout CSS lives here: the admin's stylesheet only has the
        * Tailwind classes Medusa's own screens use. */}
      <style>{LAYOUT_CSS}</style>
      <div className="mbs-msgs" data-open={selected ? "1" : "0"}>
        {/* List (hidden on small screens while a conversation is open). */}
        <Container className="mbs-msgs-list p-0 overflow-hidden">
          <div className="flex flex-col gap-2 border-b border-ui-border-base p-3">
            <div className="flex gap-1">
              {(["open", "closed", "all"] as Filter[]).map((f) => (
                <Button key={f} size="small" variant={filter === f ? "primary" : "transparent"} onClick={() => setFilter(f)}>
                  {f === "open" ? `Open${counts.open ? ` (${counts.open})` : ""}` : f === "closed" ? "Closed" : "All"}
                </Button>
              ))}
            </div>
            <Input size="small" type="search" placeholder="Search name, email, company, text" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          {threads === null ? (
            <Text size="small" className="p-4 text-ui-fg-subtle">Loading…</Text>
          ) : threads.length === 0 ? (
            <Text size="small" className="p-4 text-ui-fg-subtle">
              {q ? "Nothing matches that search." : filter === "open" ? "No open conversations. New contact form messages show up here." : "No conversations."}
            </Text>
          ) : (
            <ul className="overflow-y-auto" style={{ maxHeight: "70vh" }}>
              {threads.map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(t.id)}
                    className={`w-full border-b border-ui-border-base px-4 py-3 text-left transition-colors hover:bg-ui-bg-base-hover ${selected === t.id ? "bg-ui-bg-highlight" : ""}`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className={`truncate txt-compact-small ${t.unread ? "font-semibold text-ui-fg-base" : "text-ui-fg-base"}`}>
                        {t.unread ? <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-ui-fg-interactive align-middle" /> : null}
                        {t.name}{t.company ? <span className="text-ui-fg-subtle"> · {t.company}</span> : null}
                      </span>
                      <span className="shrink-0 txt-compact-xsmall text-ui-fg-muted">{when(t.last_message_at)}</span>
                    </div>
                    <div className="truncate txt-compact-small text-ui-fg-base">{t.subject}</div>
                    <div className="truncate txt-compact-xsmall text-ui-fg-subtle">
                      {t.last_direction === "out" ? "You: " : ""}{t.preview}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Container>

        {/* Conversation */}
        <Container className="mbs-msgs-thread p-0 overflow-hidden">
          {!selected ? (
            <Text size="small" className="p-6 text-ui-fg-subtle">Pick a conversation on the left.</Text>
          ) : loadingDetail && !detail ? (
            <Text size="small" className="p-6 text-ui-fg-subtle">Loading…</Text>
          ) : detail ? (
            <Conversation
              key={detail.thread.id}
              detail={detail}
              canSend={!!setup?.canSend}
              onBack={() => setSelected(null)}
              onPatch={(b) => patchThread(detail.thread.id, b)}
              onSent={() => { loadDetail(detail.thread.id, true); loadList() }}
            />
          ) : (
            <Text size="small" className="p-6 text-ui-fg-subtle">This conversation couldn't be loaded.</Text>
          )}
        </Container>
      </div>
    </div>
  )
}

const Conversation = ({ detail, canSend, onBack, onPatch, onSent }: {
  detail: Detail
  canSend: boolean
  onBack: () => void
  onPatch: (b: { status?: "open" | "closed"; unread?: boolean }) => void
  onSent: () => void
}) => {
  const { thread: t, messages, customer, admins } = detail
  const draftKey = `mbs_msg_draft_${t.id}`
  const [draft, setDraft] = useState(() => {
    try { return sessionStorage.getItem(draftKey) ?? "" } catch { return "" }
  })
  const [sending, setSending] = useState(false)
  const [full, setFull] = useState<Record<string, boolean>>({})
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    try { draft ? sessionStorage.setItem(draftKey, draft) : sessionStorage.removeItem(draftKey) } catch { /* ignore */ }
  }, [draft, draftKey])
  /* Newest at the bottom. Scrolls the list only (scrollIntoView would
   * scroll the whole admin page too). */
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length])

  const send = async (retry?: string) => {
    if (!retry && !draft.trim()) return
    setSending(true)
    try {
      const r = await api<{ reply: Message }>(`/admin/mbs/messages/${t.id}/reply`, retry ? { retry } : { body: draft })
      if (r.reply.status === "failed") {
        toast.error(`Not sent: ${r.reply.error ?? "the email provider refused it"}`)
      } else {
        toast.success(`Reply sent to ${t.email}`)
      }
      if (!retry) setDraft("")
      onSent()
    } catch (e: any) {
      toast.error(e?.message ?? "Couldn't send the reply")
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-ui-border-base px-6 py-4">
        <div className="min-w-0">
          <button type="button" onClick={onBack} className="mbs-msgs-back mb-1 txt-compact-small text-ui-fg-interactive">← All conversations</button>
          <Heading level="h2" className="break-words">{t.subject}</Heading>
          <Text size="small" className="text-ui-fg-subtle break-words">
            {t.name} · <a className="text-ui-fg-interactive" href={`mailto:${t.email}`}>{t.email}</a>
            {t.phone ? <> · <a className="text-ui-fg-interactive" href={`tel:${t.phone}`}>{t.phone}</a></> : null}
            {t.company ? <> · {t.company}</> : null}
          </Text>
          <Text size="xsmall" className="text-ui-fg-muted">
            {t.source === "import" ? "Contact form (copied from the bell)" : "Contact form"} · {fullWhen(t.created_at)}
            {customer ? (
              <> · Customer: <a className="text-ui-fg-interactive" href={`/app/customers/${customer.id}`}>{customer.name}{customer.company ? ` (${customer.company})` : ""}</a></>
            ) : null}
          </Text>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button size="small" variant="transparent" onClick={() => onPatch({ unread: true })}>Mark unread</Button>
          {t.status === "open" ? (
            <Button size="small" variant="secondary" onClick={() => onPatch({ status: "closed" })}>Close</Button>
          ) : (
            <Button size="small" variant="secondary" onClick={() => onPatch({ status: "open" })}>Reopen</Button>
          )}
        </div>
      </div>

      <div ref={listRef} className="flex flex-col gap-3 overflow-y-auto bg-ui-bg-subtle px-6 py-4" style={{ maxHeight: "58vh" }}>
        {messages.map((m) => {
          const mine = m.direction === "out"
          const author = mine
            ? (m.sent_by && admins[m.sent_by]) || m.from_name || "You"
            : m.from_name || t.name
          const otherAddress = !mine && m.from_email && m.from_email !== t.email ? m.from_email : null
          return (
            <div key={m.id} className={`flex flex-col ${mine ? "items-end" : "items-start"}`}>
              <div
                className={`rounded-lg border px-4 py-3 shadow-elevation-card-rest ${mine ? "border-ui-border-base bg-ui-bg-component" : "border-ui-border-base bg-ui-bg-base"}`}
                style={{ maxWidth: "85%" }}
              >
                <Text size="small" className="whitespace-pre-wrap break-words text-ui-fg-base">
                  {full[m.id] && m.body_full ? m.body_full : m.body}
                </Text>
                {m.body_full ? (
                  <button type="button" className="mt-2 txt-compact-xsmall text-ui-fg-interactive" onClick={() => setFull((f) => ({ ...f, [m.id]: !f[m.id] }))}>
                    {full[m.id] ? "Hide quoted text" : "Show the whole email"}
                  </button>
                ) : null}
                {m.attachments?.length ? (
                  <Text size="xsmall" className="mt-2 text-ui-fg-subtle">
                    Attachments (open them in Resend → Emails → Receiving): {m.attachments.map((a) => a.filename).join(", ")}
                  </Text>
                ) : null}
              </div>
              <Text size="xsmall" className="mt-1 text-ui-fg-muted">
                {author}{otherAddress ? ` (${otherAddress})` : ""} · {fullWhen(m.created_at)}
                {m.status === "sending" ? " · Sending…" : null}
                {m.status === "failed" ? <span className="text-ui-fg-error"> · Not sent{m.error ? `: ${m.error}` : ""}</span> : null}
              </Text>
              {m.status === "failed" ? (
                <Button size="small" variant="secondary" className="mt-1" isLoading={sending} disabled={!canSend} onClick={() => send(m.id)}>
                  Try again
                </Button>
              ) : null}
            </div>
          )
        })}
      </div>

      <div className="flex flex-col gap-2 border-t border-ui-border-base px-6 py-4">
        <Textarea
          rows={5}
          value={draft}
          placeholder={`Reply to ${t.name.split(" ")[0] || t.name}…`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); send() }
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Text size="xsmall" className="text-ui-fg-muted">
            Emailed to {t.email} with <SignatureLink />. Their answer shows up here. ⌘/Ctrl + Enter sends.
          </Text>
          <Button size="small" isLoading={sending} disabled={!canSend || !draft.trim()} onClick={() => send()}>
            Send reply
          </Button>
        </div>
      </div>
    </div>
  )
}

/* ─────────────── My signature (lib/messages/signature.ts) ─────────────── */
type Personal = { signoff: string; name: string; title: string; phone: string }
type SigState = {
  signature: Personal
  saved: boolean
  defaults: { signoff: string; name: string }
  company: { company: string; location: string; phone: string | null; email: string; website: string; applyUrl: string }
}

/** "your signature (Sam Momin, Wholesale Manager)" + the editor drawer. */
const SignatureLink = () => {
  const [state, setState] = useState<SigState | null>(null)
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<Personal>({ signoff: "", name: "", title: "", phone: "" })
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    api<SigState>("/admin/mbs/message-signature").then(setState).catch(() => setState(null))
  }, [])
  const edit = () => { if (state) setForm(state.signature); setOpen(true) }
  const save = async () => {
    setSaving(true)
    try {
      setState(await api<SigState>("/admin/mbs/message-signature", form))
      toast.success("Signature saved")
      setOpen(false)
    } catch (e: any) {
      toast.error(e?.message ?? "Couldn't save the signature")
    } finally {
      setSaving(false)
    }
  }
  const who = state ? [state.signature.name, state.signature.title].filter(Boolean).join(", ") : ""
  const set = (k: keyof Personal) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }))
  const c = state?.company

  return (
    <>
      your signature{who ? ` (${who})` : ""}{" "}
      <button type="button" className="text-ui-fg-interactive" onClick={edit} disabled={!state}>
        {state && !state.saved ? "Set up signature" : "Edit"}
      </button>
      <Drawer open={open} onOpenChange={setOpen}>
        <Drawer.Content>
          <Drawer.Header><Drawer.Title>My email signature</Drawer.Title></Drawer.Header>
          <Drawer.Body className="flex flex-col gap-4 overflow-y-auto">
            <Text size="small" className="text-ui-fg-subtle">
              Added under every reply you send from Messages. Only you use it.
            </Text>
            <div className="flex flex-col gap-1">
              <Label size="small">Sign-off</Label>
              <Input value={form.signoff} onChange={set("signoff")} placeholder={state?.defaults.signoff} />
            </div>
            <div className="flex flex-col gap-1">
              <Label size="small">Name</Label>
              <Input value={form.name} onChange={set("name")} placeholder={state?.defaults.name || "Your name"} />
            </div>
            <div className="flex flex-col gap-1">
              <Label size="small">Title (optional)</Label>
              <Input value={form.title} onChange={set("title")} placeholder="e.g. Wholesale Manager" />
            </div>
            <div className="flex flex-col gap-1">
              <Label size="small">Direct phone (optional)</Label>
              <Input value={form.phone} onChange={set("phone")} placeholder="Leave blank to show only the company number" />
            </div>

            <Text size="small" weight="plus" className="mt-2">Preview</Text>
            <div className="rounded-lg border border-ui-border-base bg-ui-bg-base px-4 py-3">
              {form.signoff ? <Text size="small" className="mb-3">{form.signoff}</Text> : null}
              <Text size="small" weight="plus">{form.name || state?.defaults.name || "The Mind Body Spirit team"}</Text>
              {form.title ? <Text size="small" className="text-ui-fg-subtle">{form.title}</Text> : null}
              {form.phone ? <Text size="small" className="text-ui-fg-subtle">Direct: {form.phone}</Text> : null}
              {c ? (
                <div className="mt-3 border-l-2 border-ui-border-base pl-3">
                  <Text size="xsmall" weight="plus" className="uppercase">{c.company}</Text>
                  <Text size="xsmall" className="text-ui-fg-subtle">{[c.phone, c.website, c.email].filter(Boolean).join(" · ")}</Text>
                  <Text size="xsmall" className="text-ui-fg-subtle">{c.location}</Text>
                  <Text size="xsmall" weight="plus" className="underline">Apply for wholesale →</Text>
                </div>
              ) : null}
            </div>
            <Text size="xsmall" className="text-ui-fg-muted">
              The company lines are shared by everyone. The phone and email come from{" "}
              <a className="text-ui-fg-interactive" href="/app/mbs-settings">MBS Settings → Contact Info</a>.
              {c && !c.phone ? " No company phone is set there yet." : ""}
            </Text>
          </Drawer.Body>
          <Drawer.Footer>
            <Drawer.Close asChild><Button size="small" variant="secondary">Cancel</Button></Drawer.Close>
            <Button size="small" isLoading={saving} onClick={save}>Save signature</Button>
          </Drawer.Footer>
        </Drawer.Content>
      </Drawer>
    </>
  )
}

export const config = defineRouteConfig({
  label: "Messages",
  icon: ChatIcon,
})

export default MessagesPage
